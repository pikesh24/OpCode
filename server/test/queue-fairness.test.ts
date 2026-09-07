import { beforeEach, describe, expect, test } from 'vitest'

import {
  createQueue,
  type ExecutionQueue,
  type Job,
  type QueueEvent,
} from '../src/execution/queue.js'
import type { ExecuteResponse } from '../src/execution/schema.js'

/**
 * FAIRNESS, tested against the scheduler itself rather than through a socket.
 *
 * The queue is pure — no store, no transport, an injected runner and an
 * injected clock — so these tests can force the interleavings that matter
 * instead of hoping for them. That is the whole reason it was written as a
 * separate module: "one student's fifty jobs do not starve the class" is a
 * statement about dispatch order, and dispatch order is not something you can
 * assert reliably by racing real HTTP requests at a real Piston.
 *
 * The socket-level properties (who receives what, what a payload contains) are
 * in `job-routing.test.ts`, against real connections.
 */

let queue: ExecutionQueue
let events: QueueEvent[]
/** jobId -> the resolver for its in-flight run. */
let inFlight: Map<string, (result: ExecuteResponse) => void>
let clock: number
let minted: number

const RESULT = { stdout: 'ok', stderr: '' } as unknown as ExecuteResponse

function build(options?: {
  maxConcurrent?: number
  maxQueuedPerParticipant?: number
  maxQueueWaitMs?: number
}): void {
  events = []
  inFlight = new Map()
  clock = 1_000
  minted = 0

  queue = createQueue({
    maxConcurrent: options?.maxConcurrent ?? 2,
    maxQueuedPerParticipant: options?.maxQueuedPerParticipant ?? 3,
    maxQueueWaitMs: options?.maxQueueWaitMs ?? 30_000,
    newJobId: () => `job-${(minted += 1)}`,
    now: () => clock,
    emit: (event) => events.push(event),
    // Never settles on its own. Every completion in this file is deliberate,
    // so nothing finishes because a timer happened to fire.
    run: (job: Job) =>
      new Promise<ExecuteResponse>((resolve) => {
        inFlight.set(job.jobId, resolve)
      }),
  })
}

beforeEach(() => {
  build()
})

function submit(participantId: string, cellId: string, runId = `${participantId}:${cellId}`) {
  return queue.submit({
    sessionId: 's1',
    participantId,
    cellId,
    code: 'print(1)',
    runId,
    language: 'python',
  })
}

/** Completes a running job and lets the queue's continuations settle. */
async function finish(jobId: string): Promise<void> {
  inFlight.get(jobId)?.(RESULT)
  inFlight.delete(jobId)
  // Two turns: one for the runner's `.then`, one for `.finally` -> pump().
  await Promise.resolve()
  await Promise.resolve()
}

/** Who is running right now, in dispatch order. */
function startedParticipants(): string[] {
  return events
    .filter((event) => event.type === 'started')
    .map((event) => event.job.participantId)
}

describe('one participant cannot starve the class', () => {
  /**
   * THE ATTACK THIS FILE EXISTS FOR, and it needs no attacker.
   *
   * A student is entitled to twenty runs a minute. Spending them in a burst is
   * within every rate limit in the system — so under a global FIFO the rest of
   * the class waits behind twenty jobs with no check having failed anywhere.
   * That is the T9 shape: honest traffic, no authorization error, bad outcome.
   *
   * Round-robin makes the wait a function of how many PEOPLE are ahead of you.
   */
  test('a flood of fifty jobs does not push a later submitter to the back', async () => {
    build({ maxConcurrent: 2, maxQueuedPerParticipant: 100 })

    for (let i = 0; i < 50; i += 1) submit('flooder', `cell-${i}`)
    submit('victim', 'cell-v')

    // Two slots, and the flooder may only occupy one of them.
    expect(startedParticipants()).toEqual(['flooder', 'victim'])
  })

  /**
   * The per-participant running cap, which is what makes round-robin mean
   * anything when there is spare capacity. Without it the flooder's jobs fill
   * every free slot the instant one opens.
   */
  test('a participant never holds two slots at once', async () => {
    build({ maxConcurrent: 4, maxQueuedPerParticipant: 100 })

    for (let i = 0; i < 10; i += 1) submit('flooder', `cell-${i}`)

    expect(startedParticipants()).toEqual(['flooder'])
    expect(queue.stats().running).toBe(1)
  })

  /**
   * And the rotation actually rotates: finishing a job hands the next slot to
   * somebody else who is waiting, not back to whoever just had it.
   */
  test('the freed slot goes to the next participant, not the same one', async () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 100 })

    submit('alice', 'a1')
    submit('alice', 'a2')
    submit('bob', 'b1')
    submit('carol', 'c1')

    expect(startedParticipants()).toEqual(['alice'])

    await finish('job-1')
    expect(startedParticipants()).toEqual(['alice', 'bob'])

    await finish('job-3')
    expect(startedParticipants()).toEqual(['alice', 'bob', 'carol'])

    // Only now does Alice's second job come round again.
    await finish('job-4')
    expect(startedParticipants()).toEqual(['alice', 'bob', 'carol', 'alice'])
  })

  /**
   * Thirty students, eight slots — the classroom shape from the config note.
   * Everybody gets a slot within one rotation; nobody is served twice while
   * somebody else is still waiting.
   */
  test('thirty students each get a slot before anyone gets a second', async () => {
    build({ maxConcurrent: 8, maxQueuedPerParticipant: 100 })

    for (let i = 0; i < 30; i += 1) submit(`student-${i}`, 'cell-1')

    const first = startedParticipants()
    expect(first).toHaveLength(8)
    expect(new Set(first).size).toBe(8)

    // Drain the whole class and confirm each was served exactly once.
    for (let i = 1; i <= 30; i += 1) await finish(`job-${i}`)

    const served = startedParticipants()
    expect(served).toHaveLength(30)
    expect(new Set(served).size).toBe(30)
  })
})

describe('the concurrency ceiling', () => {
  test('never dispatches more than the cap, however many are waiting', async () => {
    build({ maxConcurrent: 3, maxQueuedPerParticipant: 100 })

    for (let i = 0; i < 20; i += 1) submit(`student-${i}`, 'cell-1')

    expect(queue.stats().running).toBe(3)

    await finish('job-1')
    expect(queue.stats().running).toBe(3)
  })
})

describe('per-cell replace', () => {
  /**
   * THE CONTROL THAT KEEPS THE DEPTH CAP OFF THE HONEST STUDENT'S PATH.
   *
   * The stranding case is "I mistyped and want to run it again". Under replace,
   * that re-run reuses the queued job rather than consuming another slot — so
   * the student cannot be refused for correcting a mistake, however tight the
   * cap is. That is a stronger property than picking a generous number, because
   * it does not depend on the number.
   */
  test('re-running a queued cell replaces it rather than queueing a second', () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 3 })

    submit('alice', 'a1', 'run-1')
    submit('alice', 'a2', 'run-2') // queued behind a1
    const before = queue.stats().waiting

    submit('alice', 'a2', 'run-3') // same cell again
    expect(queue.stats().waiting).toBe(before)
  })

  test('a student can re-run the same cell far past the queue depth cap', () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 3 })

    submit('alice', 'busy', 'run-0') // occupies the running slot

    // Twenty corrections of one cell. Not one of them is refused.
    for (let i = 0; i < 20; i += 1) {
      const result = submit('alice', 'typo', `run-${i}`)
      expect(result.ok).toBe(true)
    }
    expect(queue.stats().waiting).toBe(1)
  })

  test('the replacement carries the newest code and correlation token', async () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 3 })

    submit('alice', 'busy', 'run-0')
    submit('alice', 'typo', 'run-old')

    queue.submit({
      sessionId: 's1',
      participantId: 'alice',
      cellId: 'typo',
      code: 'print("fixed")',
      runId: 'run-new',
      language: 'python',
    })

    await finish('job-1')

    const started = events.find(
      (event) => event.type === 'started' && event.job.cellId === 'typo',
    )
    expect(started?.job.runId).toBe('run-new')
    expect(started?.job.code).toBe('print("fixed")')
  })

  /**
   * Re-running a cell that is already RUNNING cancels it first. Mirrors what
   * the client used to do with `abort(id)`: a slow first response must never
   * land after a fast second one.
   */
  test('re-running a running cell cancels the first attempt', () => {
    build({ maxConcurrent: 2, maxQueuedPerParticipant: 3 })

    submit('alice', 'a1', 'run-1')
    expect(queue.stats().running).toBe(1)

    submit('alice', 'a1', 'run-2')

    const cancelled = events.filter(
      (event) => event.type === 'failed' && event.reason === 'CANCELLED',
    )
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]).toMatchObject({ job: { runId: 'run-1' } })
  })
})

describe('positions', () => {
  test('a waiting job is told where it is, 1-based', () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 5 })

    submit('alice', 'a1')
    submit('bob', 'b1')
    submit('carol', 'c1')

    const queued = events.filter((event) => event.type === 'queued')
    expect(queued.map((event) => event.position)).toEqual([1, 2])
  })

  /**
   * Positions are only re-announced when they CHANGE. Sixty clients being told
   * their unchanged number every time any job starts is noise that grows with
   * the class.
   */
  test('an unchanged position is not re-announced', async () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 5 })

    submit('alice', 'a1')
    submit('bob', 'b1')
    submit('carol', 'c1')

    const before = events.filter((event) => event.type === 'queued').length
    await finish('job-1')

    const after = events.filter((event) => event.type === 'queued')
    // Bob started; Carol moved 2 -> 1 and is told once. Nobody else is told.
    expect(after.length).toBe(before + 1)
    expect(after.at(-1)).toMatchObject({ position: 1 })
  })
})

describe('leaks', () => {
  /**
   * A queue that remembers everyone who ever ran a cell is a leak keyed on the
   * class list — the same shape `sweepLimitWindows` reclaims for rate-limit
   * windows and `presence.ts` avoids by dropping empty maps.
   */
  test('lanes are forgotten once a participant has nothing outstanding', async () => {
    build({ maxConcurrent: 8, maxQueuedPerParticipant: 3 })

    for (let i = 0; i < 5; i += 1) submit(`student-${i}`, 'cell-1')
    expect(queue.stats().lanes).toBe(5)

    for (let i = 1; i <= 5; i += 1) await finish(`job-${i}`)

    expect(queue.stats()).toEqual({ running: 0, waiting: 0, lanes: 0 })
  })

  test('a refused submit does not leave a lane behind', () => {
    build({ maxConcurrent: 1, maxQueuedPerParticipant: 1 })

    // Bob fills his own running slot and his one queue slot, then overflows.
    submit('bob', 'b1')
    submit('bob', 'b2')
    const refused = submit('bob', 'b3')
    expect(refused.ok).toBe(false)

    // Someone who was refused outright and has nothing outstanding.
    build({ maxConcurrent: 0, maxQueuedPerParticipant: 0 })
    const straightRefusal = submit('carol', 'c1')
    expect(straightRefusal.ok).toBe(false)
    expect(queue.stats().lanes).toBe(0)
  })
})
