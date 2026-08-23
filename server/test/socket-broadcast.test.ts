import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { resetLimitWindows } from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import {
  api,
  makeClassroom,
  resetIpRateLimits,
  type Classroom,
} from './helpers/session.js'
import { closeAll, collect, mustConnect, nextEvent, settle } from './helpers/socket.js'

/**
 * What arrives where.
 *
 * The load-bearing test in this file is the FIRST one, and it is not about
 * sockets at all: a teacher who edits over HTTP must still push to the class.
 * That is what proves the broadcast comes from the event bus inside
 * `applyAction` rather than from the socket handler — the difference between
 * "both write paths announce" and "the new one does, and the old one went
 * quiet", which is a divergence no amount of socket-to-socket testing would
 * ever reveal.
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

async function open(token: string): Promise<Socket> {
  const socket = await mustConnect(room.server.url, room.sessionId, token)
  sockets.push(socket)
  return socket
}

/** A document action sent the Phase 3a way — over HTTP, with no socket at all. */
function httpAction(token: string, action: unknown) {
  return api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
    method: 'POST',
    token,
    body: { action },
  })
}

describe('the canonical notebook pushes to the class', () => {
  test('a teacher edit made over HTTP reaches a student socket', async () => {
    const alice = await open(room.alice.token)
    const pushed = nextEvent<{ rev: number; action: { type: string; code: string } }>(
      alice,
      'canonical:changed',
    )

    // No teacher socket exists. The only path from this request to that socket
    // is the bus.
    const result = await httpAction(room.teacher.token, {
      type: 'cell/edit',
      id: room.sharedCellIds[0]!,
      code: 'TAUGHT OVER HTTP',
    })
    expect(result.status).toBe(200)

    const event = await pushed
    expect(event.action.type).toBe('cell/edit')
    expect(event.action.code).toBe('TAUGHT OVER HTTP')
  })

  test('a teacher edit made over a socket reaches a student socket', async () => {
    const teacher = await open(room.teacher.token)
    const alice = await open(room.alice.token)
    const pushed = nextEvent<{ action: { code: string } }>(alice, 'canonical:changed')

    teacher.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'TAUGHT LIVE' },
    })

    expect((await pushed).action.code).toBe('TAUGHT LIVE')
  })

  /**
   * The teacher is in the session room too, so without `.except(ownerRoom)`
   * they would receive their own edit twice — once as their own document and
   * once as the canonical one.
   */
  test('the teacher does not receive their own edit as a canonical push', async () => {
    const teacher = await open(room.teacher.token)
    const doubled = collect(teacher, 'canonical:changed')
    const own = nextEvent(teacher, 'notebook:changed')

    teacher.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'ONCE' },
    })

    await own
    await settle()
    expect(doubled).toHaveLength(0)
  })

  test("a student's edit reaches no other student", async () => {
    const alice = await open(room.alice.token)
    const bob = await open(room.bob.token)
    const bobSaw = collect(bob, 'notebook:changed')
    const bobCanonical = collect(bob, 'canonical:changed')
    const echo = nextEvent(alice, 'notebook:changed')

    alice.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'PRIVATE' },
    })

    await echo
    await settle()
    expect(bobSaw).toHaveLength(0)
    expect(bobCanonical).toHaveLength(0)
  })

  test('a language change reaches everyone', async () => {
    const teacher = await open(room.teacher.token)
    const alice = await open(room.alice.token)
    const heard = nextEvent<{ language: string }>(alice, 'session:language')

    teacher.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'session/setLanguage', language: 'cpp' },
    })

    expect((await heard).language).toBe('cpp')
  })
})

describe('the roster is live, and owner-only', () => {
  test('a join over HTTP reaches the teacher without a refresh', async () => {
    const teacher = await open(room.teacher.token)
    const updated = nextEvent<{ participants: { displayName: string }[] }>(
      teacher,
      'roster:changed',
    )

    const joined = await api<{ token: string }>(room.server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: room.joinCode, displayName: 'Cara' },
    })
    expect(joined.status).toBe(201)

    const roster = await updated
    expect(roster.participants.map((p) => p.displayName)).toContain('Cara')
  })

  /**
   * A disconnect is a presence change, NOT a departure.
   *
   * Phase 3a has no leave endpoint and this phase deliberately does not add
   * one: a closed laptop lid must not delete a student's work. So the entry
   * stays and the flag moves.
   */
  test('a disconnect marks a participant offline without removing them', async () => {
    const teacher = await open(room.teacher.token)
    const alice = await open(room.alice.token)

    /**
     * Asked for explicitly rather than caught in flight.
     *
     * Connecting fires a roster broadcast, so waiting for "the next one" after
     * both sockets are already open is a race with the broadcasts that have
     * been and gone. `roster:resync` makes the current state something the test
     * requests, which is deterministic — and exercises the owner-gated read on
     * the way past.
     */
    const onlineAsked = nextEvent<{
      participants: { participantId: string; online: boolean }[]
    }>(teacher, 'roster:changed')
    teacher.emit('roster:resync')
    const online = await onlineAsked

    expect(
      online.participants.find((p) => p.participantId === room.alice.participantId)?.online,
    ).toBe(true)

    const offlineUpdate = nextEvent<{
      participants: { participantId: string; online: boolean }[]
    }>(teacher, 'roster:changed')
    alice.close()

    const offline = await offlineUpdate
    const entry = offline.participants.find(
      (p) => p.participantId === room.alice.participantId,
    )
    // Still there. Just not connected.
    expect(entry).toBeDefined()
    expect(entry?.online).toBe(false)
  })

  test('a student never receives a roster broadcast', async () => {
    const alice = await open(room.alice.token)
    const seen = collect(alice, 'roster:changed')

    // Cause roster changes with a teacher connected: their own arrival, and a
    // join. Both broadcast; neither may reach a student.
    await open(room.teacher.token)
    await api(room.server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: room.joinCode, displayName: 'Dave' },
    })
    await settle(500)

    expect(seen).toHaveLength(0)
  })
})

describe('ending a session pushes to everyone', () => {
  test('every participant is told, and then disconnected', async () => {
    const alice = await open(room.alice.token)
    const bob = await open(room.bob.token)

    const aliceTold = nextEvent(alice, 'session:ended')
    const bobTold = nextEvent(bob, 'session:ended')

    const result = await api(room.server.url, `/api/sessions/${room.sessionId}`, {
      method: 'DELETE',
      token: room.teacher.token,
    })
    expect(result.status).toBe(204)

    await aliceTold
    await bobTold

    // Told, and then actually closed — a socket left attached to a session that
    // no longer exists would have every later message refused forever.
    await settle(500)
    expect(alice.connected).toBe(false)
    expect(bob.connected).toBe(false)
  })
})
