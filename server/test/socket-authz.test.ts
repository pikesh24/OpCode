import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { resetLimitWindows } from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import type { NotebookDoc } from '../src/session/notebook.js'
import {
  api,
  codeOf,
  makeClassroom,
  readOwnDoc,
  resetIpRateLimits,
  type Classroom,
} from './helpers/session.js'
import { closeAll, collect, mustConnect, nextEvent, settle } from './helpers/socket.js'

/**
 * T3 — privileged event spoofing — attacked over the transport it was
 * originally written about.
 *
 * The Phase 2 statement of this threat was literally
 * `socket.emit('cells:update', ...)`, and Phase 3a could only attack its HTTP
 * equivalent. This is the real thing: a student's own live connection, aimed at
 * the operations that are not theirs.
 *
 * Every test here MAKES THE ATTEMPT and then reads back BOTH victims — the
 * teacher's canonical document and the other student's fork — over HTTP. A
 * refusal that left the document changed anyway would sail through a test that
 * only checked the refusal.
 */

let room: Classroom
const sockets: Socket[] = []

beforeEach(async () => {
  resetIpRateLimits()
  resetLimitWindows()
  resetPresence()
  room = await makeClassroom({ realtime: true })
})

afterEach(async () => {
  closeAll(...sockets)
  sockets.length = 0
  await room.server.close()
})

async function open(sessionId: string, token: string): Promise<Socket> {
  const socket = await mustConnect(room.server.url, sessionId, token)
  sockets.push(socket)
  return socket
}

/** The teacher's canonical notebook, read over HTTP by the teacher. */
function canonical(): Promise<NotebookDoc> {
  return readOwnDoc(room.server.url, room.sessionId, room.teacher.token)
}

describe('a student emitting a teacher-only message', () => {
  test('session/setLanguage over a socket is refused and changes nothing', async () => {
    const alice = await open(room.sessionId, room.alice.token)
    const rejected = nextEvent<{ reason: string }>(alice, 'action:rejected')

    alice.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'session/setLanguage', language: 'java' },
    })

    expect((await rejected).reason).toBe('FORBIDDEN')

    // The language belongs to the session, so the proof is what everyone ELSE
    // sees — not what the attacker was told.
    const view = await api<{ session: { language: string } }>(
      room.server.url,
      `/api/sessions/${room.sessionId}`,
      { token: room.bob.token },
    )
    expect(view.body.session.language).toBe('python')
  })

  test('the teacher may do the same thing', async () => {
    const teacher = await open(room.sessionId, room.teacher.token)
    const announced = nextEvent<{ language: string }>(teacher, 'session:language')

    teacher.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'session/setLanguage', language: 'java' },
    })

    expect((await announced).language).toBe('java')
  })

  test('roster:resync from a student is refused and delivers no roster', async () => {
    const alice = await open(room.sessionId, room.alice.token)
    const rosters = collect(alice, 'roster:changed')
    const rejected = nextEvent<{ reason: string }>(alice, 'action:rejected')

    alice.emit('roster:resync')

    expect((await rejected).reason).toBe('FORBIDDEN')
    await settle()
    // The refusal is not the point. Not enumerating the class is the point.
    expect(rosters).toHaveLength(0)
  })

  test('the teacher may read the roster', async () => {
    const teacher = await open(room.sessionId, room.teacher.token)
    const roster = nextEvent<{ participants: unknown[] }>(teacher, 'roster:changed')

    teacher.emit('roster:resync')

    expect((await roster).participants).toHaveLength(3)
  })
})

describe('a student emitting a message naming another participant', () => {
  /**
   * The smuggling attempts, and the assertion is REFUSED rather than IGNORED.
   *
   * A message that succeeds with the extra field silently dropped looks
   * identical in the logs to one that was never sent — right up until somebody
   * spreads the payload into a handler and the field starts being read.
   */
  const smuggled: Record<string, unknown>[] = [
    { participantId: 'VICTIM' },
    { role: 'teacher' },
    { sessionId: 'ANOTHER-SESSION' },
    { target: 'canonical' },
    { canonical: true },
  ]

  for (const extra of smuggled) {
    const field = Object.keys(extra)[0]!
    test(`an action carrying "${field}" is refused, not ignored`, async () => {
      const alice = await open(room.sessionId, room.alice.token)
      const rejected = nextEvent<{ reason: string }>(alice, 'action:rejected')

      alice.emit('notebook:action', {
        actionId: randomUUID(),
        action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'SMUGGLED' },
        ...extra,
      })

      expect((await rejected).reason).toBe('INVALID_MESSAGE')

      // And nothing moved, in either document.
      const teacherDoc = await canonical()
      expect(codeOf(teacherDoc, room.sharedCellIds[0]!)).not.toContain('SMUGGLED')
      const bobDoc = await readOwnDoc(room.server.url, room.sessionId, room.bob.token)
      expect(codeOf(bobDoc, room.sharedCellIds[0]!)).not.toContain('SMUGGLED')
    })
  }

  test('an action naming a victim inside the action object is refused', async () => {
    const alice = await open(room.sessionId, room.alice.token)
    const rejected = nextEvent<{ reason: string }>(alice, 'action:rejected')

    alice.emit('notebook:action', {
      actionId: randomUUID(),
      action: {
        type: 'cell/edit',
        id: room.sharedCellIds[0]!,
        code: 'SMUGGLED',
        participantId: room.bob.participantId,
      },
    })

    expect((await rejected).reason).toBe('INVALID_MESSAGE')
  })
})

describe('a shared cell id selects within a document, never the document', () => {
  /**
   * The precondition, asserted first — as `session-authz.test.ts` does — so
   * that if forks ever stop sharing cell ids this file fails loudly instead of
   * continuing to pass while testing nothing.
   */
  test('every fork contains the canonical cell ids', async () => {
    const aliceDoc = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    for (const id of room.sharedCellIds) {
      expect(aliceDoc.cells.map((c) => c.id)).toContain(id)
    }
  })

  test('a student editing a shared cell reaches only their own fork', async () => {
    const alice = await open(room.sessionId, room.alice.token)
    const echo = nextEvent<{ rev: number }>(alice, 'notebook:changed')

    alice.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'ALICE WAS HERE' },
    })
    await echo

    const aliceDoc = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    expect(codeOf(aliceDoc, room.sharedCellIds[0]!)).toBe('ALICE WAS HERE')

    // Both victims, read back.
    const teacherDoc = await canonical()
    expect(codeOf(teacherDoc, room.sharedCellIds[0]!)).not.toBe('ALICE WAS HERE')
    const bobDoc = await readOwnDoc(room.server.url, room.sessionId, room.bob.token)
    expect(codeOf(bobDoc, room.sharedCellIds[0]!)).not.toBe('ALICE WAS HERE')
  })

  test('a student deleting a shared cell reaches only their own fork', async () => {
    const alice = await open(room.sessionId, room.alice.token)
    const echo = nextEvent(alice, 'notebook:changed')

    alice.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/delete', id: room.sharedCellIds[0]! },
    })
    await echo

    const teacherDoc = await canonical()
    expect(teacherDoc.cells.map((c) => c.id)).toContain(room.sharedCellIds[0])
    const bobDoc = await readOwnDoc(room.server.url, room.sessionId, room.bob.token)
    expect(bobDoc.cells.map((c) => c.id)).toContain(room.sharedCellIds[0])
  })
})
