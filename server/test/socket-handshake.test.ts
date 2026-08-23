import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { resetLimitWindows } from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import { createSession, endSession } from '../src/session/service.js'
import { makeClassroom, resetIpRateLimits, type Classroom } from './helpers/session.js'
import { closeAll, tryConnect } from './helpers/socket.js'

/**
 * The handshake, attacked.
 *
 * This is the suite that did not exist in Phase 3a and could not have: the
 * `Not yet verified` table said "the handshake that has to resolve a connection
 * to a participant does not exist to be attacked". It exists now.
 *
 * EVERY CASE OPENS A REAL SOCKET. None of these read the middleware and reason
 * about what it would do — each one connects to the real server on the real
 * port and asserts what actually came back, because a refusal that has only
 * been reasoned about is exactly what this file exists to avoid.
 */

let room: Classroom
let otherSessionId: string
let otherToken: string

beforeAll(async () => {
  room = await makeClassroom({ realtime: true })

  // A second session on the SAME server, so that "a valid token for a different
  // session" is a real credential and not a made-up string.
  const other = await createSession({ displayName: 'Other Teacher', language: 'python' })
  otherSessionId = other.session.id
  otherToken = other.token
})

afterAll(async () => {
  await room.server.close()
})

beforeEach(() => {
  resetIpRateLimits()
  resetLimitWindows()
  resetPresence()
})

describe('socket handshake authorization', () => {
  test('a legitimate token connects', async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: room.alice.token,
    })

    expect(result.ok).toBe(true)
    if (result.ok) closeAll(result.socket)
  })

  test('no auth payload at all is refused', async () => {
    const result = await tryConnect(room.server.url, undefined)
    expect(result.ok).toBe(false)
  })

  test('a session id with no token is refused', async () => {
    const result = await tryConnect(room.server.url, { sessionId: room.sessionId })
    expect(result.ok).toBe(false)
  })

  test('a garbage token is refused', async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    expect(result.ok).toBe(false)
  })

  /**
   * THE ORACLE TEST.
   *
   * A participant of one session asking about another must not learn whether
   * that other session exists. The token here is entirely valid — it just
   * belongs somewhere else — and the refusal must be indistinguishable from the
   * one a made-up token gets, or any legitimate token becomes a tool for
   * enumerating live classrooms.
   */
  test("a valid token for another session is refused", async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: otherToken,
    })
    expect(result.ok).toBe(false)
  })

  test('a valid token whose session has ended is refused', async () => {
    const ended = await createSession({ displayName: 'Doomed', language: 'python' })
    const removed = await endSession(ended.session.id, ended.participant.id)
    expect(removed).toBe(true)

    const result = await tryConnect(room.server.url, {
      sessionId: ended.session.id,
      token: ended.token,
    })
    expect(result.ok).toBe(false)
  })

  /**
   * Every refusal above must be BYTE-IDENTICAL.
   *
   * Collected and compared as a set rather than asserted one at a time, so the
   * test fails if any future case is given its own message — which is how an
   * oracle gets reintroduced: not by someone deciding to leak, but by someone
   * adding a helpful error.
   */
  test('every refusal is the same message', async () => {
    const doomed = await createSession({ displayName: 'Doomed2', language: 'python' })
    await endSession(doomed.session.id, doomed.participant.id)

    const attempts = await Promise.all([
      tryConnect(room.server.url, undefined),
      tryConnect(room.server.url, {}),
      tryConnect(room.server.url, { sessionId: room.sessionId }),
      tryConnect(room.server.url, { sessionId: room.sessionId, token: 'nope' }),
      tryConnect(room.server.url, { sessionId: room.sessionId, token: otherToken }),
      tryConnect(room.server.url, { sessionId: otherSessionId, token: room.alice.token }),
      tryConnect(room.server.url, { sessionId: doomed.session.id, token: doomed.token }),
    ])

    for (const attempt of attempts) expect(attempt.ok).toBe(false)

    const messages = new Set(attempts.map((a) => (a as { message: string }).message))
    expect([...messages]).toEqual(['SESSION_NOT_FOUND'])
  })
})

describe('the handshake payload is strict', () => {
  /**
   * An extra key is REFUSED, not ignored.
   *
   * The same property `schema.ts` argues for at length on the HTTP body, now
   * on the transport where a client is most tempted to try it. A handshake
   * carrying `role` must not connect as a student with the field quietly
   * dropped — that version looks identical in the logs right up until somebody
   * spreads the payload into `socket.data`.
   */
  test('a handshake carrying a role is refused', async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: room.alice.token,
      role: 'teacher',
    })
    expect(result.ok).toBe(false)
  })

  test('a handshake carrying a participant id is refused', async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: room.alice.token,
      participantId: room.teacher.participantId,
    })
    expect(result.ok).toBe(false)
  })

  /** Parameter pollution: two session ids delivered as an array. */
  test('an array-shaped session id is refused', async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: [room.sessionId, otherSessionId],
      token: room.alice.token,
    })
    expect(result.ok).toBe(false)
  })

  test('a token with characters outside the alphabet is refused', async () => {
    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: `${room.alice.token}; DROP TABLE`,
    })
    expect(result.ok).toBe(false)
  })
})
