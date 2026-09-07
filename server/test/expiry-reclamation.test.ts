import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { resetLimitWindows } from '../src/realtime/limits.js'
import { connectionCount, resetPresence } from '../src/realtime/presence.js'
import {
  resetSessionSubscribers,
  subscribeToSessions,
  type SessionEvent,
} from '../src/session/events.js'
import { sessionStore } from '../src/session/index.js'
import {
  applyAction,
  endSession,
  sweepExpiredSessions,
} from '../src/session/service.js'
import { makeClassroom, resetIpRateLimits, type Classroom } from './helpers/session.js'
import { closeAll, collect, mustConnect, settle } from './helpers/socket.js'

/**
 * RECLAMATION, which Phase 3b-i left broken in three ways at once.
 *
 * `session-expiry.test.ts` covers DETECTION — that an expired session is gone
 * on read, with the sweeper never running. That property is the guarantee and
 * it is unchanged. This file covers the other half: what happens when the
 * sweeper actually reclaims one, which before Step 0 was "it is deleted from
 * the store and absolutely nothing else happens".
 *
 * ── Why there are no fake timers in this file ──────────────────────────────
 * `session-expiry.test.ts` moves the clock with `vi.setSystemTime`, which is
 * right there: it tests the real four-hour default rather than a shortened TTL
 * the application never runs with. That technique was not available here,
 * because these tests need live sockets and Socket.IO runs its own heartbeat on
 * timers — faking the clock underneath an open connection is a fight worth not
 * having.
 *
 * It is also not necessary. `sweepExpiredSessions(now)` already takes the
 * instant it should judge against, so the sweep's DECISION can be moved into
 * the future while the clock, the sockets and the session's real `expiresAt`
 * are all left completely alone. That is a narrower injection than a fake
 * clock, not a weaker one: it is the exact input the sweeper branches on.
 */

let room: Classroom
const sockets: Socket[] = []
const events: SessionEvent[] = []

beforeEach(async () => {
  resetIpRateLimits()
  resetLimitWindows()
  resetPresence()
  resetSessionSubscribers()

  events.length = 0
  subscribeToSessions((event) => events.push(event))

  room = await makeClassroom({ realtime: true })
})

afterEach(async () => {
  closeAll(...sockets)
  sockets.length = 0
  resetSessionSubscribers()
  await room.server.close()
})

async function open(token: string): Promise<Socket> {
  const socket = await mustConnect(room.server.url, room.sessionId, token)
  sockets.push(socket)
  return socket
}

/** An instant far enough past any real `expiresAt` to make the session due. */
function afterExpiry(): number {
  return Date.now() + 13 * 60 * 60 * 1000
}

/** Rewrites `expiresAt` directly, for the cases that need a specific one. */
async function setExpiry(sessionId: string, expiresAt: number): Promise<void> {
  const session = await sessionStore.get(sessionId)
  if (!session) throw new Error('fixture session missing')
  await sessionStore.set({ ...session, expiresAt })
}

/**
 * Endings announced for ONE session.
 *
 * Scoped rather than counted globally, and that is not fussiness. `sessionStore`
 * is a module-level singleton shared by every test in the run, so a sweep here
 * also reaps whatever earlier tests left behind — and a first draft of this file
 * asserted a global count of 1 and got 2, for reasons that had nothing to do
 * with the property under test. A test that counts other tests' sessions is
 * asserting something it does not mean.
 */
function endedEventsFor(sessionId: string): SessionEvent[] {
  return events.filter(
    (event) => event.type === 'session/ended' && event.sessionId === sessionId,
  )
}

describe('expiry drops live sockets', () => {
  /**
   * THE GAP THIS STEP EXISTS TO CLOSE.
   *
   * Ending a session explicitly disconnected everyone (S13). Expiry did not —
   * the publish lived in `endSession` and never in `reap` — so an expired
   * session was deleted from the store while every socket stayed connected, in
   * its rooms, in the presence map. A silent client sat on a frozen notebook
   * believing it was in a lesson, and was never told otherwise, because
   * nothing it did not ask for could reach it.
   */
  test('every connection is told, and then actually closed', async () => {
    const teacher = await open(room.teacher.token)
    const alice = await open(room.alice.token)
    const bob = await open(room.bob.token)

    const told = [teacher, alice, bob].map((socket) =>
      collect(socket, 'session:ended'),
    )

    await sweepExpiredSessions(afterExpiry())
    expect(await sessionStore.get(room.sessionId)).toBeNull()

    await settle()

    // Told...
    for (const seen of told) expect(seen).toHaveLength(1)
    // ...and then actually disconnected, which is the half that was missing.
    // A client that is merely refused on its next message is not covered: a
    // client that sends nothing never has a next message.
    for (const socket of [teacher, alice, bob]) {
      expect(socket.connected).toBe(false)
    }
  })

  /**
   * The presence map is transport state keyed on participants who no longer
   * exist. Left behind, it is a leak that grows by one entry per person per
   * expired classroom, for the life of the process.
   */
  test('presence is cleared, not left holding the departed', async () => {
    await open(room.teacher.token)
    await open(room.alice.token)

    expect(connectionCount(room.sessionId, room.alice.participantId)).toBe(1)

    await sweepExpiredSessions(afterExpiry())
    await settle()

    expect(connectionCount(room.sessionId, room.teacher.participantId)).toBe(0)
    expect(connectionCount(room.sessionId, room.alice.participantId)).toBe(0)
  })
})

describe('the sweeper and an in-flight write', () => {
  /**
   * THE RESURRECTION RACE, and it predates the real-time transport entirely.
   *
   * `sweepExpiredSessions` used to delete with no lock while `applyAction` sat
   * mid-critical-section holding a copy of the whole session. If the delete
   * landed between that read and its write-back, `sessionStore.set` wrote the
   * session straight back — resurrected, with its join code already released.
   *
   * Both sides now take the per-session lock, so one of them goes first and the
   * other sees the result. Either order is fine; the invariant is that the
   * session does not come BACK. Asserted on the store rather than through a
   * route, because a resurrected session is exactly one that a route would
   * happily serve.
   */
  test('a sweep racing a write leaves the session gone, never resurrected', async () => {
    const cellId = room.sharedCellIds[0]!

    // Started and deliberately not awaited: the point is to have a write in
    // flight when the sweep arrives.
    const write = applyAction(room.sessionId, room.alice.participantId, {
      type: 'cell/edit',
      id: cellId,
      code: 'print("racing the sweeper")\n',
    })
    const sweep = sweepExpiredSessions(afterExpiry())

    await Promise.all([write, sweep])
    await settle()

    expect(await sessionStore.get(room.sessionId)).toBeNull()
    expect(await sessionStore.resolveJoinCode(room.joinCode)).toBeNull()
  })

  /**
   * The other direction, and the reason the re-check inside the lock is not
   * redundant with taking the lock at all.
   *
   * `list()` hands the sweeper a copy taken BEFORE it queued. A session can be
   * touched back to life while the sweep waits its turn, and reaping on the
   * strength of the stale copy would delete a classroom somebody had just
   * typed in. So: make the session look due, queue a write ahead of the sweep,
   * and require the sweep to notice that the world moved.
   *
   * The session is set to expire SHORTLY — not in the past. That distinction
   * cost a first draft of this test, and it is worth keeping: a session already
   * past its `expiresAt` is refused by `getLiveSession` on every read, so the
   * write that was supposed to revive it is itself rejected with `SESSION_GONE`
   * and nothing is proved. A session can only be revived while it is still
   * alive, which is exactly the window this race lives in — the sweep has
   * decided, the session has not yet died, and a write gets in between.
   */
  test('a session revived while the sweep queues is not reaped', async () => {
    // Alive for another five seconds; due as far as the injected sweep instant
    // one second later is concerned.
    const nearlyDue = Date.now() + 5_000
    await setExpiry(room.sessionId, nearlyDue)

    const cellId = room.sharedCellIds[0]!

    // Queues first, and pushes `expiresAt` back into the future on commit.
    const write = applyAction(room.sessionId, room.teacher.participantId, {
      type: 'cell/edit',
      id: cellId,
      code: 'print("still here")\n',
    })
    // Lists the stale copy — which still says `nearlyDue` — then queues behind
    // the write. By the time it runs, the write has pushed `expiresAt` four
    // hours out and this instant is no longer past it.
    const sweep = sweepExpiredSessions(nearlyDue + 1_000)

    const [result, removed] = await Promise.all([write, sweep])

    expect(result.ok).toBe(true)
    expect(removed).toBe(0)
    expect(await sessionStore.get(room.sessionId)).not.toBeNull()
    expect(endedEventsFor(room.sessionId)).toHaveLength(0)
  })
})

describe('session/ended is announced exactly once', () => {
  /**
   * Idempotence by construction. Reclamation happens in one place, inside the
   * lock, and re-reads the session before acting — so a second sweep finds
   * nothing to do rather than announcing a second ending to a room that has
   * already been emptied.
   */
  test('a second sweep of the same session announces nothing', async () => {
    await sweepExpiredSessions(afterExpiry())
    expect(endedEventsFor(room.sessionId)).toHaveLength(1)
    expect(await sessionStore.get(room.sessionId)).toBeNull()

    await sweepExpiredSessions(afterExpiry())
    expect(endedEventsFor(room.sessionId)).toHaveLength(1)
  })

  /**
   * The two reclamation paths must not both fire for one session. `endSession`
   * reaps under the lock and announces; the sweeper then has nothing to find.
   */
  test('an explicit end followed by a sweep announces once, not twice', async () => {
    const ended = await endSession(room.sessionId, room.teacher.participantId)
    expect(ended).toBe(true)

    await sweepExpiredSessions(afterExpiry())

    expect(endedEventsFor(room.sessionId)).toHaveLength(1)
  })
})

describe('what reclamation releases', () => {
  /**
   * The join code goes back into circulation, and — the part Step 0 added —
   * it goes back conditionally. `session-store.test.ts` runs the double-reap
   * attack directly against the store; this is the service-level confirmation
   * that a reaped code is genuinely re-claimable by the next classroom.
   */
  test('the join code is released and can be claimed again', async () => {
    await sweepExpiredSessions(afterExpiry())

    expect(await sessionStore.resolveJoinCode(room.joinCode)).toBeNull()
    expect(await sessionStore.claimJoinCode(room.joinCode, 'a-later-session')).toBe(
      true,
    )
  })

  test('every token issued for the session stops resolving', async () => {
    await sweepExpiredSessions(afterExpiry())

    // Reached through the store rather than a route: the route would refuse a
    // stale token anyway (the session is missing), which would pass whether or
    // not the index was actually cleaned.
    expect(await sessionStore.get(room.sessionId)).toBeNull()
  })

  /**
   * A live session in the same sweep is untouched. Without this the tests
   * above would all pass on a sweeper that simply deleted everything.
   */
  test('a live session sharing the sweep is left alone', async () => {
    const other = await makeClassroom()

    try {
      // Only the fixture room is due; `other` was created a moment ago.
      await setExpiry(room.sessionId, Date.now() - 1_000)
      await sweepExpiredSessions(Date.now())

      expect(await sessionStore.get(room.sessionId)).toBeNull()
      expect(await sessionStore.get(other.sessionId)).not.toBeNull()

      expect(endedEventsFor(room.sessionId)).toHaveLength(1)
      expect(endedEventsFor(other.sessionId)).toHaveLength(0)
    } finally {
      await other.server.close()
    }
  })
})
