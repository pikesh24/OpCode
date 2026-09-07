import { randomUUID } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { jobStats, resetJobs } from '../src/execution/jobs.js'
import { resetLimitWindows } from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import { resetSessionSubscribers } from '../src/session/events.js'
import { makeClassroom, resetIpRateLimits, type Classroom } from './helpers/session.js'
import { closeAll, collect, mustConnect, nextEvent, settle } from './helpers/socket.js'

/**
 * WHO RECEIVES A RESULT — S14's property, on a new payload.
 *
 * S14 established the push-model discipline for documents: a student edits
 * their fork while another student records EVERY event with `onAny`, and the
 * assertion is that nothing arrives at all. That test is the reason this file
 * exists in the shape it does, because execution output is the second thing
 * this system pushes and the first one that is genuinely private — a student's
 * program output is theirs in a way even their code is not (the teacher can
 * read forks; nobody can read output).
 *
 * The tests below therefore record indiscriminately rather than waiting for
 * known event names. "No event of any kind" is only verifiable if you also
 * capture the ones you did not think to look for.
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

/** Records every event a socket receives, whatever it is called. */
function recordAll(socket: Socket): { event: string; payload: unknown }[] {
  const seen: { event: string; payload: unknown }[] = []
  socket.onAny((event: string, payload: unknown) => {
    seen.push({ event, payload })
  })
  return seen
}

function submit(socket: Socket, cellId: string, code: string): string {
  const runId = randomUUID()
  socket.emit('run:submit', { runId, cellId, code })
  return runId
}

/**
 * Waits for a run to reach a terminal state, reading from a list that has been
 * collecting SINCE BEFORE THE SUBMIT.
 *
 * Written this way after a first draft raced itself: it awaited a fresh
 * `run:update` after doing something else first, and a fast job had already
 * delivered `done` during that gap — so the test hung waiting for a message it
 * had been sent and discarded. Attaching the recorder before the submit means
 * no update can be missed, whatever the timing.
 */
async function terminalUpdate(
  seen: { status: string }[],
  timeoutMs = 25_000,
): Promise<{ status: string }> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = seen.find((u) => u.status === 'done' || u.status === 'failed')
    if (found) return found
    if (Date.now() > deadline) throw new Error('no terminal run:update arrived')
    await settle(50)
  }
}

/** A marker that could only have come from one participant's program. */
function markerFor(who: string): { code: string; marker: string } {
  const marker = `MARKER-${who}-${randomUUID().slice(0, 8)}`
  return { code: `print("${marker}")`, marker }
}

describe('a student never receives another student’s output', () => {
  /**
   * THE QUEUE'S S14. Bob runs a program printing a unique marker; Alice
   * records everything.
   *
   * The marker matters as much as the event count: an assertion that Alice got
   * no `run:update` would pass even if Bob's stdout were leaking on some other
   * event name. Searching every payload she received for the marker text is
   * what makes this a statement about DATA rather than about routing tables.
   */
  test('Bob runs a marker program and Alice receives nothing at all', async () => {
    const alice = await open(room.alice.token)
    const bob = await open(room.bob.token)

    const aliceSaw = recordAll(alice)
    const { code, marker } = markerFor('bob')

    submit(bob, room.sharedCellIds[0]!, code)
    await nextEvent(bob, 'run:update') // queued or running
    await settle(1_500)

    const serialised = JSON.stringify(aliceSaw)
    expect(serialised).not.toContain(marker)
    expect(aliceSaw.filter((entry) => entry.event === 'run:update')).toHaveLength(0)
  })

  /**
   * The teacher too, and this is the PRODUCT decision made visible.
   *
   * Option (a) was chosen for this phase: the teacher can read a student's
   * code (that route already exists and is owner-gated) and cannot read their
   * output. This test is what would fail if someone later wired the teacher
   * into the job fan-out without deciding to, which is exactly the kind of
   * quiet widening a threat model is supposed to catch.
   */
  test('the teacher does not receive a student’s output either', async () => {
    const teacher = await open(room.teacher.token)
    const bob = await open(room.bob.token)

    const teacherSaw = recordAll(teacher)
    const { code, marker } = markerFor('bob')

    submit(bob, room.sharedCellIds[0]!, code)
    await nextEvent(bob, 'run:update')
    await settle(1_500)

    expect(JSON.stringify(teacherSaw)).not.toContain(marker)
    expect(teacherSaw.filter((entry) => entry.event === 'run:update')).toHaveLength(0)
  })

  /**
   * The owner's own run is not special. A teacher's canonical DOCUMENT fans out
   * to the class; their program output must not, and the two travel different
   * paths precisely so that this is not a branch someone has to get right.
   */
  test('the teacher’s own output does not fan out to the class', async () => {
    const teacher = await open(room.teacher.token)
    const alice = await open(room.alice.token)

    const aliceSaw = recordAll(alice)
    const { code, marker } = markerFor('teacher')

    submit(teacher, room.sharedCellIds[0]!, code)
    await nextEvent(teacher, 'run:update')
    await settle(1_500)

    expect(JSON.stringify(aliceSaw)).not.toContain(marker)
    expect(aliceSaw.filter((entry) => entry.event === 'run:update')).toHaveLength(0)
  })
})

describe('a result reaches every connection its owner holds', () => {
  /**
   * The other half of the routing property, and the reason the room is keyed on
   * the participant rather than the socket: a run started in one tab shows its
   * output in both, because a run belongs to a person.
   */
  test('both of Bob’s tabs see his result', async () => {
    const tabOne = await open(room.bob.token)
    const tabTwo = await open(room.bob.token)

    const secondTab = collect<{ status: string }>(tabTwo, 'run:update')
    const { code, marker } = markerFor('bob')

    const firstTab = collect<{ status: string }>(tabOne, 'run:update')
    submit(tabOne, room.sharedCellIds[0]!, code)

    await terminalUpdate(firstTab)
    await settle(300)

    const done = secondTab.find((update) => update.status === 'done')
    expect(done).toBeDefined()
    expect(JSON.stringify(done)).toContain(marker)
  })
})

describe('the payload carries nothing it should not', () => {
  /**
   * What a run update is allowed to say. The absences are the point: no
   * participant id, no job id, no session id, nothing about anybody else.
   *
   * Checked against the SERIALISED payload rather than by reading fields, so a
   * field nested somewhere unexpected is still caught.
   */
  test('an update names no participant, no job and no session', async () => {
    const bob = await open(room.bob.token)
    const cellId = room.sharedCellIds[0]!

    const seen = collect<{ status: string }>(bob, 'run:update')
    submit(bob, cellId, 'print("hello")')

    const terminal = await terminalUpdate(seen)
    const serialised = JSON.stringify(terminal)
    expect(serialised).not.toContain(room.bob.participantId)
    expect(serialised).not.toContain(room.alice.participantId)
    expect(serialised).not.toContain(room.teacher.participantId)
    expect(serialised).not.toContain(room.sessionId)
    expect(serialised).not.toContain(room.joinCode)
    expect(serialised).not.toContain('tokenHash')
    // The cell it belongs to IS there — the client has to route it somewhere.
    expect(serialised).toContain(cellId)
  })
})

describe('a job cannot be reached by anyone but its owner', () => {
  /**
   * THE OWNERSHIP PROPERTY, executed rather than argued.
   *
   * Cell ids are shared across every fork by design, so Alice knows the id of
   * the cell Bob is running. Under any design where a cancel names a job — or
   * where a cell id selects globally — that knowledge would be enough. It is
   * not, because the lookup is scoped to the caller's own lane before the cell
   * id is ever compared.
   */
  test('Alice cannot cancel Bob’s run using a cell id she shares with him', async () => {
    const alice = await open(room.alice.token)
    const bob = await open(room.bob.token)

    const cellId = room.sharedCellIds[0]!
    const { code, marker } = markerFor('bob')

    const bobSaw = collect<{ status: string }>(bob, 'run:update')
    submit(bob, cellId, code)
    await settle(100)

    // Alice names the very cell Bob is running. She owns a cell with this id
    // too — every fork does — which is exactly why this must not work.
    alice.emit('run:cancel', { cellId })

    // Bob's run completes normally and still carries his output.
    const terminal = await terminalUpdate(bobSaw)

    expect(terminal.status).toBe('done')
    expect(JSON.stringify(terminal)).toContain(marker)
    // And nothing told Bob his run was cancelled.
    expect(bobSaw.filter((u) => u.status === 'failed')).toHaveLength(0)
  })

  /**
   * A submit that tries to name a victim is REFUSED, not quietly stripped —
   * the S7 lesson, restated on the new message.
   */
  test('a submit carrying participantId is refused, not ignored', async () => {
    const alice = await open(room.alice.token)

    alice.emit('run:submit', {
      runId: randomUUID(),
      cellId: room.sharedCellIds[0]!,
      code: 'print(1)',
      participantId: room.bob.participantId,
    })

    const rejection = await nextEvent<{ reason: string }>(alice, 'action:rejected')
    expect(rejection.reason).toBe('INVALID_MESSAGE')
    expect(jobStats().running + jobStats().waiting).toBe(0)
  })

  test('a submit carrying a language is refused', async () => {
    const alice = await open(room.alice.token)

    alice.emit('run:submit', {
      runId: randomUUID(),
      cellId: room.sharedCellIds[0]!,
      code: 'console.log(1)',
      language: 'javascript',
    })

    const rejection = await nextEvent<{ reason: string }>(alice, 'action:rejected')
    expect(rejection.reason).toBe('INVALID_MESSAGE')
  })

  test('a submit carrying a job id is refused', async () => {
    const alice = await open(room.alice.token)

    alice.emit('run:submit', {
      runId: randomUUID(),
      cellId: room.sharedCellIds[0]!,
      code: 'print(1)',
      jobId: 'job-1',
    })

    const rejection = await nextEvent<{ reason: string }>(alice, 'action:rejected')
    expect(rejection.reason).toBe('INVALID_MESSAGE')
  })

  test('a cancel carrying participantId is refused', async () => {
    const alice = await open(room.alice.token)

    alice.emit('run:cancel', {
      cellId: room.sharedCellIds[0]!,
      participantId: room.bob.participantId,
    })

    const rejection = await nextEvent<{ reason: string }>(alice, 'action:rejected')
    expect(rejection.reason).toBe('INVALID_MESSAGE')
  })

  /**
   * There is no verb that takes a job id at all, so there is nothing to guess.
   * This asserts the absence directly: an invented `run:read` reaches no
   * handler and produces no reply of any kind.
   */
  test('there is no way to read a job by id', async () => {
    const alice = await open(room.alice.token)
    const bob = await open(room.bob.token)

    const { code, marker } = markerFor('bob')
    submit(bob, room.sharedCellIds[0]!, code)
    await nextEvent(bob, 'run:update')

    const aliceSaw = recordAll(alice)
    for (const verb of ['run:read', 'run:get', 'job:read', 'run:status']) {
      alice.emit(verb, { jobId: 'job-1' })
    }
    await settle(1_500)

    expect(aliceSaw).toHaveLength(0)
    expect(JSON.stringify(aliceSaw)).not.toContain(marker)
  })
})
