import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Socket } from 'socket.io-client'

import { resetLimitWindows } from '../src/realtime/limits.js'
import { resetPresence } from '../src/realtime/presence.js'
import type { NotebookDoc } from '../src/session/notebook.js'
import { endSession } from '../src/session/service.js'
import { api, makeClassroom, resetIpRateLimits, type Classroom } from './helpers/session.js'
import {
  closeAll,
  collect,
  mustConnect,
  nextEvent,
  settle,
  tryConnect,
} from './helpers/socket.js'

/**
 * Coming back after the network went away.
 *
 * ── The design being tested: there is no resume path ───────────────────────
 * A client does not ask "what did I miss". Every connection — the first and
 * every reconnection — asks for a full snapshot, and replaces its state with
 * it. Resuming from a stale view is not something a client can get wrong here,
 * because it is not implemented.
 *
 * That is a deliberate trade. Replaying missed actions would need a per-session
 * action log: retained server state, with a retention policy and a bound that a
 * student could drive by reconnecting in a loop. A snapshot needs no new state
 * at all and is bounded by document caps that already exist — it costs
 * bandwidth instead of memory, and bandwidth is the resource this system can
 * afford to spend.
 *
 * The revision number is what covers the OTHER case: a message lost while
 * nominally connected. A client that receives a rev more than one ahead of its
 * own knows it is behind and asks for a snapshot rather than patching a
 * document it no longer understands.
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

/** A teacher edit sent over HTTP, so it lands whether or not sockets are up. */
function teach(code: string) {
  return api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
    method: 'POST',
    token: room.teacher.token,
    body: { action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code } },
  })
}

interface Snapshot {
  notebook: NotebookDoc
  canonical: NotebookDoc | null
}

/**
 * ONE resync, both documents.
 *
 * Merged from two separate messages, and the merge is a rate-limiting fix: a
 * reconnection used to cost two units of the resync budget, so ordinary
 * reconnection churn reached a ceiling meant for scripts. It also guarantees
 * the fork and the canonical notebook come from the same read.
 */
async function snapshot(socket: Socket): Promise<Snapshot> {
  const waiting = nextEvent<Snapshot>(socket, 'session:snapshot')
  socket.emit('session:resync')
  return waiting
}

describe('a resync answers with a whole document and its revision', () => {
  test('an own-document snapshot carries a revision', async () => {
    const alice = await open(room.alice.token)
    const { notebook } = await snapshot(alice)

    expect(notebook.cells).toHaveLength(room.sharedCellIds.length)
    expect(typeof notebook.rev).toBe('number')
  })

  test('the teacher gets no separate canonical copy', async () => {
    // Their own document IS the canonical notebook; sending it twice would be a
    // duplicate the client then has to know to ignore.
    const teacher = await open(room.teacher.token)
    const { notebook, canonical } = await snapshot(teacher)

    expect(canonical).toBeNull()
    expect(notebook.cells.map((c) => c.id)).toEqual(room.sharedCellIds)
  })

  test('a canonical snapshot carries the teacher’s document', async () => {
    await teach('LESSON ONE')
    const alice = await open(room.alice.token)

    const { canonical } = await snapshot(alice)
    expect(canonical?.cells.find((c) => c.id === room.sharedCellIds[0])?.code).toBe(
      'LESSON ONE',
    )
  })

  /**
   * A fork's revision is its OWN sequence. A student who has made no edits sits
   * at whatever their fork was forked at, no matter how far the teacher has
   * moved — comparing the two numbers would be meaningless, so the test pins
   * that they are allowed to differ.
   */
  test('a fork’s revision is independent of the canonical one', async () => {
    await teach('one')
    await teach('two')
    await teach('three')

    const alice = await open(room.alice.token)
    const { notebook, canonical } = await snapshot(alice)

    expect(canonical!.rev).toBeGreaterThan(notebook.rev)
  })
})

describe('reconnecting resyncs rather than resuming', () => {
  test('edits missed while disconnected arrive as a snapshot, not as patches', async () => {
    const first = await open(room.alice.token)
    const before = await snapshot(first)

    first.close()
    await settle()

    // Three edits the student's socket was not there for.
    await teach('missed one')
    await teach('missed two')
    await teach('missed three')

    const second = await open(room.alice.token)
    const replayed = collect(second, 'canonical:changed')

    const after = await snapshot(second)

    // The whole document, at the current revision — three ahead.
    expect(after.canonical!.rev).toBe(before.canonical!.rev + 3)
    expect(after.canonical!.cells.find((c) => c.id === room.sharedCellIds[0])?.code).toBe(
      'missed three',
    )

    /**
     * And nothing was replayed.
     *
     * A backlog of the three missed `canonical:changed` messages would mean the
     * server was retaining an action log — the state this design deliberately
     * does not keep. The reconnected client is caught up entirely by the
     * snapshot it asked for.
     */
    await settle()
    expect(replayed).toHaveLength(0)
  })

  test('a reconnected socket receives changes made after it came back', async () => {
    const first = await open(room.alice.token)
    first.close()
    await settle()

    const second = await open(room.alice.token)
    const pushed = nextEvent<{ action: { code: string } }>(second, 'canonical:changed')

    await teach('after the reconnect')
    expect((await pushed).action.code).toBe('after the reconnect')
  })

  /**
   * The handshake runs again on every reconnection, so a session that ended
   * while a laptop was asleep refuses the connection instead of letting a
   * client retry into a classroom that no longer exists.
   */
  test('reconnecting to an ended session is refused', async () => {
    const alice = await open(room.alice.token)
    alice.close()

    const removed = await endSession(room.sessionId, room.teacher.participantId)
    expect(removed).toBe(true)

    const result = await tryConnect(room.server.url, {
      sessionId: room.sessionId,
      token: room.alice.token,
    })
    expect(result.ok).toBe(false)
  })

  test('a fork survives a reconnect intact', async () => {
    const first = await open(room.alice.token)
    const echo = nextEvent(first, 'notebook:changed')
    first.emit('notebook:action', {
      actionId: randomUUID(),
      action: { type: 'cell/edit', id: room.sharedCellIds[0]!, code: 'MY WORK' },
    })
    await echo
    first.close()
    await settle()

    // The teacher moves on while the student is away. The student's divergence
    // is theirs and must still be there when they come back.
    await teach('the lesson moved on')

    const second = await open(room.alice.token)
    const { notebook } = await snapshot(second)
    expect(notebook.cells.find((c) => c.id === room.sharedCellIds[0])?.code).toBe(
      'MY WORK',
    )
  })
})
