import { randomUUID } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { config } from '../src/config.js'
import { resetJobs } from '../src/execution/jobs.js'
import { createQueue, type QueueEvent } from '../src/execution/queue.js'
import type { ExecuteResponse } from '../src/execution/schema.js'
import { EXECUTE_LIMIT_PER_PARTICIPANT } from '../src/middleware/rateLimit.js'
import { resetLimitWindows } from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import { resetSessionSubscribers } from '../src/session/events.js'
import { execute } from './helpers/server.js'
import { makeClassroom, resetIpRateLimits, type Classroom } from './helpers/session.js'
import { closeAll, collect, mustConnect, nextEvent, settle } from './helpers/socket.js'

/**
 * THE LIMITS, and specifically the two questions T9 left behind for every limit
 * added after it:
 *
 *   1. Does refusing an honest user strand them?
 *   2. Does the client answer a refusal with more traffic?
 *
 * The answers here are different from T9's, and the difference is worth stating
 * because it is why the resync fix is not copied wholesale. A resync is how a
 * client RECOVERS, so throttling one leaves it stale with no way back — which
 * is why that ceiling had to move from 12 to 60. A run submit is not a recovery
 * path: a refused run leaves the client in a state it can SEE, because the cell
 * visibly did not run. So the queue's depth cap is an ordinary limit, and the
 * protection for the honest student is structural instead — per-cell replace,
 * which means correcting a typo never consumes a slot at all.
 */

let room: Classroom
const sockets: Socket[] = []

beforeEach(async () => {
  resetIpRateLimits()
  resetLimitWindows()
  resetPresence()
  resetSessionSubscribers()
  resetJobs()
  room = await makeClassroom({ realtime: true })
})

afterEach(async () => {
  closeAll(...sockets)
  sockets.length = 0
  resetJobs()
  resetSessionSubscribers()
  await room.server.close()
})

async function open(token: string): Promise<Socket> {
  const socket = await mustConnect(room.server.url, room.sessionId, token)
  sockets.push(socket)
  return socket
}

describe('both transports refuse execution at the same threshold', () => {
  /**
   * The property `socket-limits.test.ts` established for ACTIONS, extended to
   * EXECUTION, because phase 3b-ii is where execution acquires a second
   * transport.
   *
   * Left alone, `run:submit` would have had no execute budget at all —
   * `express-rate-limit` is Express middleware and a socket emit never reaches
   * it — while `rateLimit.ts` went on documenting twenty runs a minute. A new
   * transport that is a bypass of an existing control is worse than no new
   * transport, and this is the test that says so out loud.
   */
  test('the socket path refuses at exactly the documented count', async () => {
    const alice = await open(room.alice.token)
    const rejections = collect<{ reason: string }>(alice, 'action:rejected')

    // Spend the whole budget over the socket, plus one.
    for (let i = 0; i <= EXECUTE_LIMIT_PER_PARTICIPANT; i += 1) {
      alice.emit('run:submit', {
        runId: randomUUID(),
        cellId: room.sharedCellIds[0]!,
        code: 'print(1)',
      })
    }

    await settle(600)

    // Exactly the overflow is refused — the budget is neither absent (which is
    // what this control exists to prevent) nor tighter than documented.
    const limited = rejections.filter((r) => r.reason === 'RATE_LIMITED')
    expect(limited).toHaveLength(1)
  })

  /**
   * ── A LIMITATION, ASSERTED RATHER THAN ASSUMED ────────────────────────────
   *
   * The two transports enforce the SAME NUMBER from the SAME CONSTANT, but they
   * do not share a counter: `express-rate-limit` keeps its own store and
   * `realtime/limits.ts` keeps its own Map. So a client that deliberately
   * alternates transports gets twenty runs a minute on each — forty in total.
   *
   * This test exists to make that true statement visible instead of leaving it
   * as a surprise. It is the same shape as the action budget in 3b-i (240 + 240)
   * and it matters less than it looks, because the per-participant execute limit
   * is fairness rather than abuse resistance — `rateLimit.ts` says so — and the
   * actual resource ceiling is `MAX_CONCURRENT_JOBS`, which IS enforced at a
   * single point that both transports pass through.
   *
   * If it should be one bucket, the fix is to give both transports the same
   * counter, which means moving the execute budget out of Express middleware
   * and into the chokepoint both already call. That reaches back into Phase
   * 3a's limiter surface, which is why it is recorded here rather than done.
   */
  test('the two transports do NOT share one counter — a known doubling', async () => {
    const runner = { sessionId: room.sessionId, token: room.bob.token }

    // Exhaust the HTTP budget completely.
    for (let i = 0; i < EXECUTE_LIMIT_PER_PARTICIPANT; i += 1) {
      await execute(room.server.url, runner, 'print(1)')
    }
    const overHttp = await execute(room.server.url, runner, 'print(1)')
    expect(overHttp.status).toBe(429)

    // The socket budget for the same participant is untouched.
    const bob = await open(room.bob.token)
    const rejections = collect<{ reason: string }>(bob, 'action:rejected')

    bob.emit('run:submit', {
      runId: randomUUID(),
      cellId: room.sharedCellIds[0]!,
      code: 'print(1)',
    })
    await settle(600)

    expect(rejections.filter((r) => r.reason === 'RATE_LIMITED')).toHaveLength(0)
  }, 60_000)
})

describe('the queue depth cap', () => {
  /**
   * Reaching it requires several DIFFERENT cells pending at once. Driven
   * against the queue directly so the interleaving is deterministic — over a
   * socket, jobs would start finishing before the cap was reached.
   */
  test('refuses past the cap, and only for distinct cells', () => {
    const events: QueueEvent[] = []
    const queue = createQueue({
      maxConcurrent: 1,
      maxQueuedPerParticipant: config.MAX_QUEUED_PER_PARTICIPANT,
      maxQueueWaitMs: 30_000,
      newJobId: () => randomUUID(),
      emit: (event) => events.push(event),
      run: () => new Promise<ExecuteResponse>(() => {}),
    })

    const submit = (cellId: string) =>
      queue.submit({
        sessionId: 's',
        participantId: 'p',
        cellId,
        code: 'x',
        runId: randomUUID(),
        language: 'python',
      })

    submit('running') // takes the one running slot
    for (let i = 0; i < config.MAX_QUEUED_PER_PARTICIPANT; i += 1) {
      expect(submit(`cell-${i}`).ok).toBe(true)
    }

    const overflow = submit('one-too-many')
    expect(overflow).toEqual({ ok: false, reason: 'QUEUE_FULL' })
  })

  /**
   * THE HONEST STUDENT, and the reason the cap can be small.
   *
   * "I mistyped and want to run it again" is the case a submit limit would
   * strand. It cannot reach the cap at all, because the re-run replaces the
   * queued job rather than adding one — a stronger guarantee than choosing a
   * generous number, since it does not depend on the number being generous.
   */
  test('a student correcting one cell is never refused, however many times', () => {
    const queue = createQueue({
      maxConcurrent: 1,
      maxQueuedPerParticipant: config.MAX_QUEUED_PER_PARTICIPANT,
      maxQueueWaitMs: 30_000,
      newJobId: () => randomUUID(),
      emit: () => {},
      run: () => new Promise<ExecuteResponse>(() => {}),
    })

    const submit = (cellId: string) =>
      queue.submit({
        sessionId: 's',
        participantId: 'p',
        cellId,
        code: 'x',
        runId: randomUUID(),
        language: 'python',
      })

    submit('busy')

    for (let i = 0; i < 100; i += 1) {
      expect(submit('the-cell-i-keep-fixing').ok).toBe(true)
    }
  })

  /** A refusal over the socket says why, and says it to the run that caused it. */
  test('a refused submit is told QUEUE_FULL, carrying its own runId', async () => {
    const alice = await open(room.alice.token)
    const rejections = collect<{ actionId: string | null; reason: string }>(
      alice,
      'action:rejected',
    )

    // Enough distinct cells to overflow, submitted faster than they can drain.
    const runIds: string[] = []
    for (let i = 0; i < config.MAX_QUEUED_PER_PARTICIPANT + 6; i += 1) {
      const runId = randomUUID()
      runIds.push(runId)
      alice.emit('run:submit', {
        runId,
        cellId: randomUUID(),
        code: 'import time; time.sleep(2)',
      })
    }

    await settle(700)

    const full = rejections.filter((r) => r.reason === 'QUEUE_FULL')
    expect(full.length).toBeGreaterThan(0)
    // The rejection names the submission it refused, so a client can mark the
    // right cell rather than guessing.
    expect(runIds).toContain(full[0]!.actionId)
  })
})

describe('the queue wait ceiling', () => {
  /**
   * A job that outlives the student's attention is dropped rather than run.
   *
   * Reported as `failed` with a distinct reason, NOT as an execution outcome:
   * the program never ran, so nothing about the student's code is at fault and
   * the message must not send them debugging it.
   */
  test('a job that waits too long is dropped, not run', async () => {
    const events: QueueEvent[] = []
    let clock = 1_000
    let ran = 0

    const queue = createQueue({
      maxConcurrent: 1,
      maxQueuedPerParticipant: 5,
      maxQueueWaitMs: 30_000,
      newJobId: () => randomUUID(),
      now: () => clock,
      emit: (event) => events.push(event),
      run: () => {
        ran += 1
        return new Promise<ExecuteResponse>(() => {})
      },
    })

    const submit = (participantId: string, cellId: string) =>
      queue.submit({
        sessionId: 's',
        participantId,
        cellId,
        code: 'x',
        runId: randomUUID(),
        language: 'python',
      })

    submit('hog', 'busy') // occupies the only slot, never finishes
    submit('waiter', 'mine')

    expect(ran).toBe(1)

    // Well past the ceiling, then anything that makes the queue look at itself.
    clock += 31_000
    submit('someone-else', 'trigger')

    const dropped = events.filter(
      (event) => event.type === 'failed' && event.reason === 'QUEUE_TIMEOUT',
    )
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toMatchObject({ job: { participantId: 'waiter' } })
    // It was dropped rather than executed — the whole point.
    expect(ran).toBe(1)
  })
})

describe('a refusal is never answered with more traffic', () => {
  /**
   * THE T9 RULE, on the new message.
   *
   * T9's flood was measured at roughly eight thousand messages a second from
   * one tab, because the client answered every `RATE_LIMITED` resync with
   * another resync. The rule that came out of it is transport-wide: a refusal
   * for being too busy is never answered automatically.
   *
   * This asserts the SERVER side of it — that a refusal is one message per
   * submission and does not itself provoke anything. The client side (that
   * `useNotebook` does not retry) is asserted in the browser suite, which is
   * where a real client's behaviour can actually be observed.
   */
  test('the server answers each refused submit exactly once', async () => {
    const alice = await open(room.alice.token)
    const rejections = collect<{ reason: string }>(alice, 'action:rejected')

    const attempts = EXECUTE_LIMIT_PER_PARTICIPANT + 15
    for (let i = 0; i < attempts; i += 1) {
      alice.emit('run:submit', {
        runId: randomUUID(),
        cellId: randomUUID(),
        code: 'print(1)',
      })
    }

    await settle(800)
    const afterFirstWave = rejections.length

    // Nothing further is sent by the client. If a refusal provoked its own
    // follow-up anywhere in the chain, this number would keep climbing.
    await settle(1_500)
    expect(rejections.length).toBe(afterFirstWave)
    expect(afterFirstWave).toBeLessThanOrEqual(attempts)
  })
})

describe('the queue drops a session’s jobs when it ends', () => {
  /**
   * STEP 2A, and the dependency on Step 0 made visible.
   *
   * Ending a session frees the execution slots it was holding. This is wired to
   * `session/ended`, which — before Step 0 — was published only on an explicit
   * end and never on expiry. `expiry-reclamation.test.ts` covers the expiry
   * path itself; this covers the queue reacting to it.
   */
  test('ending a session frees its queued and running jobs', async () => {
    const alice = await open(room.alice.token)
    const updates = collect<{ status: string; reason?: string }>(alice, 'run:update')

    alice.emit('run:submit', {
      runId: randomUUID(),
      cellId: room.sharedCellIds[0]!,
      code: 'import time; time.sleep(10)',
    })
    await nextEvent(alice, 'run:update')

    const ended = await fetch(
      `${room.server.url}/api/sessions/${room.sessionId}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${room.teacher.token}` },
      },
    )
    expect(ended.status).toBe(204)

    await settle(500)

    expect(
      updates.some((u) => u.status === 'failed' && u.reason === 'SESSION_ENDED'),
    ).toBe(true)
  })
})
