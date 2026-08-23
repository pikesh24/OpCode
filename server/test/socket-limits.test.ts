import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import {
  ACTION_LIMIT_PER_PARTICIPANT,
  ACTION_LIMIT_PER_SESSION,
  RESYNC_LIMIT_PER_PARTICIPANT,
} from '../src/middleware/rateLimit.js'
import {
  consumeActionBudget,
  consumeResyncBudget,
  resetLimitWindows,
  sweepLimitWindows,
} from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import { api, makeClassroom, resetIpRateLimits, type Classroom } from './helpers/session.js'
import { closeAll, mustConnect, nextEvent } from './helpers/socket.js'

/**
 * The socket transport is not a bypass.
 *
 * `express-rate-limit` is Express middleware and a socket emit never reaches
 * it, so without a deliberate answer this phase would have REMOVED a Phase 3a
 * control: a student who sent edits over a socket would have had no action
 * budget at all, while the documentation went on describing 240 a minute.
 *
 * These tests exist to make that impossible to reintroduce quietly. The last
 * one is the important one — it drives BOTH transports to their refusal point
 * and asserts the two numbers are the same number.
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

describe('the budget itself', () => {
  test('allows exactly the participant limit, then refuses', () => {
    for (let i = 0; i < ACTION_LIMIT_PER_PARTICIPANT; i += 1) {
      expect(consumeActionBudget('s', 'p')).toBe(true)
    }
    expect(consumeActionBudget('s', 'p')).toBe(false)
  })

  test('the session tier catches what per-participant budgets cannot', () => {
    /**
     * The multiplication the per-session tier exists to stop: participants are
     * cheap, so an attacker who mints many of them gets many budgets. However
     * many they mint, they are all inside one session.
     */
    let allowed = 0
    for (let i = 0; i < ACTION_LIMIT_PER_SESSION + 50; i += 1) {
      // A fresh participant every time — each with a full personal budget.
      if (consumeActionBudget('shared-session', `participant-${i}`)) allowed += 1
    }
    expect(allowed).toBe(ACTION_LIMIT_PER_SESSION)
  })

  test('a window that has expired starts over', () => {
    const start = 1_000_000
    for (let i = 0; i < ACTION_LIMIT_PER_PARTICIPANT; i += 1) {
      consumeActionBudget('s', 'p', start)
    }
    expect(consumeActionBudget('s', 'p', start)).toBe(false)
    // A minute later.
    expect(consumeActionBudget('s', 'p', start + 60_001)).toBe(true)
  })

  test('expired windows are reclaimed', () => {
    const start = 2_000_000
    consumeActionBudget('s', 'p', start)
    consumeResyncBudget('p', start)
    // Three windows, not two: an action consumes a participant tier AND a
    // session tier, and the resync is a third key.
    expect(sweepLimitWindows(start + 60_001)).toBe(3)
    expect(sweepLimitWindows(start + 60_001)).toBe(0)
  })
})

describe('the socket path consults it', () => {
  test('an emit past an exhausted budget is refused and changes nothing', async () => {
    const alice = await open(room.alice.token)

    // Spend the budget out from under the socket, so the test does not have to
    // send 240 messages to reach the interesting case.
    for (let i = 0; i < ACTION_LIMIT_PER_PARTICIPANT; i += 1) {
      consumeActionBudget(room.sessionId, room.alice.participantId)
    }

    const rejected = nextEvent<{ reason: string }>(alice, 'action:rejected')
    alice.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'OVER BUDGET' },
    })

    expect((await rejected).reason).toBe('RATE_LIMITED')

    // Refused means not applied, not merely not acknowledged.
    const doc = await api<{ notebook: { cells: { id: string; code: string }[] } }>(
      room.server.url,
      `/api/sessions/${room.sessionId}/workspace`,
      { token: room.alice.token },
    )
    expect(
      doc.body.notebook.cells.find((c) => c.id === room.sharedCellIds[0])?.code,
    ).not.toBe('OVER BUDGET')
  })

  test('a resync flood is refused', async () => {
    const alice = await open(room.alice.token)

    for (let i = 0; i < RESYNC_LIMIT_PER_PARTICIPANT; i += 1) {
      const snapshot = nextEvent(alice, 'session:snapshot')
      alice.emit('session:resync')
      await snapshot
    }

    const rejected = nextEvent<{ reason: string; actionId: string | null }>(
      alice,
      'action:rejected',
    )
    alice.emit('session:resync')
    const refusal = await rejected
    expect(refusal.reason).toBe('RATE_LIMITED')
    // `actionId: null` is how the client tells a throttled RESYNC apart from a
    // throttled action, which is what drives its "catching up" indicator.
    expect(refusal.actionId).toBeNull()
  })
})

describe('both transports refuse at the same threshold', () => {
  /**
   * THE ANTI-DRIFT TEST.
   *
   * Two copies of a limit do not fail, they drift — invisibly, until somebody
   * thinks to compare two files. This is the same tripwire `join-code-strength`
   * provides for the join code's keyspace, pointed at the thing this phase put
   * at risk: one budget, now enforced by two entirely separate mechanisms.
   *
   * It drives each transport until it is refused and compares the counts, so it
   * fails if either side is given its own hardcoded number — including the case
   * where somebody "helpfully" rounds one of them.
   */
  test('HTTP and sockets both stop at the participant limit', async () => {
    const edit = (code: string) =>
      api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
        method: 'POST',
        token: room.alice.token,
        body: { action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code } },
      })

    let overHttp = 0
    for (let i = 0; i <= ACTION_LIMIT_PER_PARTICIPANT + 1; i += 1) {
      const result = await edit(`http ${i}`)
      if (result.status === 429) break
      expect(result.status).toBe(200)
      overHttp += 1
    }

    // Bob, on a socket, with his own untouched budget.
    const bob = await open(room.bob.token)
    let overSocket = 0
    for (let i = 0; i <= ACTION_LIMIT_PER_PARTICIPANT + 1; i += 1) {
      const settled = Promise.race([
        nextEvent<{ reason?: string }>(bob, 'notebook:changed').then(() => null),
        nextEvent<{ reason: string }>(bob, 'action:rejected').then((r) => r.reason),
      ])
      bob.emit('notebook:action', {
        actionId: randomUUID(),
        action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: `socket ${i}` },
      })
      const reason = await settled
      if (reason === 'RATE_LIMITED') break
      expect(reason).toBeNull()
      overSocket += 1
    }

    expect(overHttp).toBe(ACTION_LIMIT_PER_PARTICIPANT)
    expect(overSocket).toBe(ACTION_LIMIT_PER_PARTICIPANT)
    expect(overSocket).toBe(overHttp)
  })
})
