import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { resetLimitWindows } from '../src/realtime/limits.js'
import { connectionCount, resetPresence } from '../src/realtime/presence.js'
import { makeClassroom, readOwnDoc, resetIpRateLimits, type Classroom } from './helpers/session.js'
import { closeAll, collect, mustConnect, nextEvent, settle } from './helpers/socket.js'

/**
 * One participant, several connections.
 *
 * This is the whole participant-vs-connection argument made testable. The
 * security principal is a person, and a person can hold two tabs, a reconnected
 * socket, or a phone beside a laptop — so the server must treat all of those as
 * the same principal with the same rights and the same document.
 *
 * ── How a second tab really happens, stated honestly ───────────────────────
 * `sessionStorage` is per-tab, so "open in a new tab" lands at the gate with no
 * credential. The realistic paths are Chrome's *Duplicate tab*, which copies
 * `sessionStorage`, and a token shared deliberately with a second device. These
 * tests construct the state directly, by opening two connections with one
 * token — which is exactly what those paths produce, and exactly what a student
 * can do from a console.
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

describe('two tabs, one participant', () => {
  test('both connections are accepted', async () => {
    const tabA = await open(room.alice.token)
    const tabB = await open(room.alice.token)

    expect(tabA.connected).toBe(true)
    expect(tabB.connected).toBe(true)
    expect(tabA.id).not.toBe(tabB.id)
    expect(connectionCount(room.sessionId, room.alice.participantId)).toBe(2)
  })

  /**
   * THE CORE ASSERTION. One participant room, so a change to that
   * participant's document reaches every connection they hold — without the
   * server having to know or record that this person has two tabs.
   */
  test("an edit in one tab reaches the participant's other tab", async () => {
    const tabA = await open(room.alice.token)
    const tabB = await open(room.alice.token)

    const seenByA = nextEvent<{ actionId: string; action: { code: string } }>(
      tabA,
      'notebook:changed',
    )
    const seenByB = nextEvent<{ actionId: string; action: { code: string } }>(
      tabB,
      'notebook:changed',
    )

    const actionId = randomUUID()
    tabA.emit('notebook:action', {
      actionId,
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'TYPED IN TAB A' },
    })

    const a = await seenByA
    const b = await seenByB

    expect(a.action.code).toBe('TYPED IN TAB A')
    expect(b.action.code).toBe('TYPED IN TAB A')

    /**
     * Both receive the SAME `actionId`, and that is the point rather than an
     * accident: it is what lets tab A recognise the message as its own
     * acknowledgement while tab B, which has never seen that id, applies it as
     * an ordinary remote change. One message, two meanings, decided by the
     * receiver — so neither tab has to see the other's edits as foreign.
     */
    expect(a.actionId).toBe(actionId)
    expect(b.actionId).toBe(actionId)
  })

  test('both tabs see the same revision', async () => {
    const tabA = await open(room.alice.token)
    const tabB = await open(room.alice.token)

    const revA = nextEvent<{ rev: number }>(tabA, 'notebook:changed')
    const revB = nextEvent<{ rev: number }>(tabB, 'notebook:changed')

    tabA.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'x' },
    })

    expect((await revA).rev).toBe((await revB).rev)
  })

  test('either tab may write, and both documents agree', async () => {
    const tabA = await open(room.alice.token)
    const tabB = await open(room.alice.token)

    const bWrote = nextEvent(tabA, 'notebook:changed')
    tabB.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'TYPED IN TAB B' },
    })
    await bWrote

    // One participant, one document — not one document per connection.
    const doc = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    expect(doc.cells.find((c) => c.id === room.sharedCellIds[0])?.code).toBe(
      'TYPED IN TAB B',
    )
  })

  test('closing one tab leaves the other working', async () => {
    const tabA = await open(room.alice.token)
    const tabB = await open(room.alice.token)

    tabA.close()
    await settle()

    expect(connectionCount(room.sessionId, room.alice.participantId)).toBe(1)

    const echo = nextEvent<{ action: { code: string } }>(tabB, 'notebook:changed')
    tabB.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'STILL HERE' },
    })
    expect((await echo).action.code).toBe('STILL HERE')
  })
})

describe('presence counts participants, not connections', () => {
  /**
   * A second tab must not look like a second person arriving, and a first tab
   * closing while a second stays open must not look like a departure.
   * Otherwise the teacher's roster flickers every time a laptop wakes up.
   */
  test('a second tab produces no roster broadcast', async () => {
    const teacher = await open(room.teacher.token)
    await open(room.alice.token)
    await settle()

    const spurious = collect(teacher, 'roster:changed')
    await open(room.alice.token)
    await settle(500)

    expect(spurious).toHaveLength(0)
  })

  test('closing one of two tabs produces no roster broadcast', async () => {
    const teacher = await open(room.teacher.token)
    const tabA = await open(room.alice.token)
    await open(room.alice.token)
    await settle()

    const spurious = collect(teacher, 'roster:changed')
    tabA.close()
    await settle(500)

    expect(spurious).toHaveLength(0)
  })

  test('closing the last tab does produce one', async () => {
    const teacher = await open(room.teacher.token)
    const tabA = await open(room.alice.token)
    const tabB = await open(room.alice.token)
    await settle()

    const update = nextEvent<{
      participants: { participantId: string; online: boolean }[]
    }>(teacher, 'roster:changed')

    tabA.close()
    tabB.close()

    const roster = await update
    expect(
      roster.participants.find((p) => p.participantId === room.alice.participantId)?.online,
    ).toBe(false)
  })
})
