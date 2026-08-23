import type { Server as HttpServer } from 'node:http'

import { Server, type Socket } from 'socket.io'

import { config } from '../config.js'
import { subscribeToSessions, type SessionEvent } from '../session/events.js'
import {
  applyAction,
  rosterSnapshot,
  sessionSnapshot,
  touchSession,
} from '../session/service.js'
import {
  actionMessageSchema,
  emptyMessageSchema,
  type SocketRejection,
} from './events.js'
import {
  identityOf,
  installHandshake,
  ownerRoom,
  participantRoom,
  sessionRoom,
} from './handshake.js'
import {
  consumeActionBudget,
  consumeResyncBudget,
  startLimitSweeper,
} from './limits.js'
import {
  addConnection,
  dropSession,
  isOnline,
  removeConnection,
  resetPresence,
} from './presence.js'

/**
 * The socket transport.
 *
 * It does three things and deliberately no more: get an identity out of a
 * connection, hand messages to the functions that already decide things, and
 * turn announcements into broadcasts. There is not one branch in this file
 * about who somebody is — every such question was answered in
 * `session/service.ts` for Phase 3a and is called, not reimplemented, here.
 *
 * If a handler below ever needs an authorization check that does not already
 * exist in the service, that is the signal to stop: it means the transport has
 * started growing an access-control model of its own, which is exactly how two
 * transports come to disagree.
 */

export interface Realtime {
  io: Server
  close: () => Promise<void>
}

export function attachRealtime(httpServer: HttpServer): Realtime {
  const io = new Server(httpServer, {
    /**
     * A single exact origin, never a wildcard, matching the HTTP app.
     *
     * And worth the same caveat `app.ts` gives: this is browser-enforced and
     * says nothing to a non-browser client. It is not what protects a session.
     * The token, checked in the handshake, is.
     */
    cors: { origin: config.CLIENT_ORIGIN },
    /**
     * A ceiling on one message. The document caps in `notebook.ts` bound what
     * can be STORED; this bounds what can be sent, including by a connection
     * whose messages are all going to be refused anyway.
     */
    maxHttpBufferSize: 512 * 1024,
  })

  installHandshake(io)

  const unsubscribe = subscribeToSessions((event) => {
    broadcast(io, event)
  })

  io.on('connection', (socket) => {
    registerConnection(io, socket)
  })

  const sweeper = startLimitSweeper()

  return {
    io,
    /**
     * Shuts the transport down.
     *
     * NOTE THAT `io.close()` ALSO CLOSES THE UNDERLYING HTTP SERVER — that is
     * Socket.IO's documented behaviour and it is a genuine trap, because the
     * obvious teardown of "close the sockets, then close the server" then waits
     * forever on a callback for a server that is already closed. Callers must
     * treat this as closing both.
     *
     * Connections are dropped explicitly first. `io.close()` waits for open
     * connections to end on their own, so without this a single client that has
     * not finished closing holds the whole shutdown open.
     */
    close: async () => {
      unsubscribe()
      clearInterval(sweeper)
      io.disconnectSockets(true)
      resetPresence()
      await io.close()
    },
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Outbound — announcements become broadcasts
 * ────────────────────────────────────────────────────────────────────────── */

function broadcast(io: Server, event: SessionEvent): void {
  switch (event.type) {
    case 'doc/changed': {
      /**
       * The authoritative echo, to every connection this participant holds.
       *
       * The tab that sent the action recognises its own `actionId` and treats
       * this as an acknowledgement; that participant's OTHER tabs do not
       * recognise it and apply it as an ordinary remote change. One message,
       * two meanings, decided entirely by the receiver — which is what makes
       * two tabs work without the server having to know that a participant has
       * two tabs.
       */
      io.to(participantRoom(event.participantId)).emit('notebook:changed', {
        rev: event.rev,
        action: event.action,
        actionId: event.actionId,
      })

      if (event.canonical) {
        /**
         * The teacher's document, to the class.
         *
         * `.except` the owner room, because the teacher's own connections are
         * in the session room too and have ALREADY been served this change as
         * `notebook:changed` above — the canonical notebook is the teacher's
         * own document. Excluding at the fan-out beats sending it twice and
         * asking the client to ignore one, which is a rule that has to be
         * remembered and can be got wrong.
         */
        io.to(sessionRoom(event.sessionId))
          .except(ownerRoom(event.sessionId))
          .emit('canonical:changed', { rev: event.rev, action: event.action })
      }
      return
    }

    case 'session/language': {
      io.to(sessionRoom(event.sessionId)).emit('session:language', {
        language: event.language,
      })
      return
    }

    case 'roster/changed': {
      void emitRoster(io, event.sessionId)
      return
    }

    case 'session/ended': {
      io.to(sessionRoom(event.sessionId)).emit('session:ended', {})
      /**
       * And then actually close them.
       *
       * Telling a client the session is over while leaving its socket attached
       * would leave a connection whose participant no longer exists — every
       * message it sent would be refused, forever, by a handshake that already
       * happened. The session is gone, so the connections to it go too.
       */
      void io.in(sessionRoom(event.sessionId)).disconnectSockets(true)
      dropSession(event.sessionId)
      return
    }
  }
}

/**
 * The roster, to the owner's connections and nowhere else.
 *
 * The gate is room membership, which is `isOwner` evaluated once at handshake
 * against a field that cannot change. There is no second ownership test here
 * because there is no second ownership question — this is the same answer,
 * stored as the thing it decides.
 */
async function emitRoster(io: Server, sessionId: string): Promise<void> {
  try {
    const roster = await rosterSnapshot(sessionId)
    if (!roster) return

    io.to(ownerRoom(sessionId)).emit('roster:changed', {
      // Stored facts from the service, decorated with connection state the
      // transport owns. `rosterFor` still never returns a token hash.
      participants: roster.map((entry) => ({
        ...entry,
        online: isOnline(sessionId, entry.participantId),
      })),
    })
  } catch (err) {
    console.error('[realtime] roster broadcast failed:', err)
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Inbound — messages become service calls
 * ────────────────────────────────────────────────────────────────────────── */

function registerConnection(io: Server, socket: Socket): void {
  const { sessionId, participantId } = identityOf(socket)

  // A participant going from zero connections to one is an arrival as far as
  // the teacher's roster is concerned. A second tab is not.
  if (addConnection(sessionId, participantId, socket.id)) {
    void emitRoster(io, sessionId)
  }

  socket.on('notebook:action', (payload: unknown) => {
    void handleAction(socket, payload)
  })

  socket.on('session:resync', (payload: unknown) => {
    void handleResync(socket, payload)
  })

  socket.on('roster:resync', (payload: unknown) => {
    void handleRosterResync(io, socket, payload)
  })

  socket.on('disconnect', () => {
    if (removeConnection(sessionId, participantId, socket.id)) {
      void emitRoster(io, sessionId)
    }
  })
}

function reject(socket: Socket, actionId: string | null, reason: SocketRejection): void {
  socket.emit('action:rejected', { actionId, reason })
}

/**
 * Counts a message as activity, throttled inside `touchSession` exactly as the
 * HTTP path throttles it.
 *
 * Called on MESSAGES and deliberately not on the transport's own ping/pong.
 * Socket.IO keeps a heartbeat running for as long as a tab is open, and letting
 * that count as activity would mean a laptop forgotten on a desk holding a
 * classroom alive until the 12-hour absolute cap — at which point the idle
 * timeout would no longer mean anything at all. Transport liveness is not a
 * person doing something.
 */
function touch(sessionId: string): void {
  void touchSession(sessionId).catch((err: unknown) => {
    console.error('[realtime] touch failed:', err)
  })
}

async function handleAction(socket: Socket, payload: unknown): Promise<void> {
  const parsed = actionMessageSchema.safeParse(payload)
  if (!parsed.success) {
    // Refused, not ignored. A message carrying `role` or `participantId` is
    // told those are not its to set, rather than succeeding with them dropped.
    reject(socket, null, 'INVALID_MESSAGE')
    return
  }

  const { sessionId, participantId } = identityOf(socket)
  const { actionId, action } = parsed.data

  if (!consumeActionBudget(sessionId, participantId)) {
    reject(socket, actionId, 'RATE_LIMITED')
    return
  }

  touch(sessionId)

  try {
    /**
     * THE SAME CHOKEPOINT THE HTTP ROUTE CALLS.
     *
     * Identity comes from the handshake, the action from the message, and they
     * never mix — nothing the message said can influence which session or which
     * participant this runs as, because there is nowhere in the schema to say
     * it. Ownership, document selection and the write lock are all decided
     * inside, on this transport exactly as on the other one.
     *
     * The broadcast is NOT emitted here. `applyAction` announces it from inside
     * its lock, so an HTTP write and a socket write produce the same
     * broadcast — and so publication order is commit order rather than whatever
     * order these continuations happen to resume in.
     */
    const result = await applyAction(sessionId, participantId, action, actionId)
    if (!result.ok) reject(socket, actionId, result.reason)
  } catch (err) {
    console.error('[realtime] action failed:', err)
    reject(socket, actionId, 'SESSION_GONE')
  }
}

async function handleResync(socket: Socket, payload: unknown): Promise<void> {
  if (!emptyMessageSchema.safeParse(payload).success) {
    reject(socket, null, 'INVALID_MESSAGE')
    return
  }

  const { sessionId, participantId } = identityOf(socket)

  if (!consumeResyncBudget(participantId)) {
    /**
     * `actionId: null` is how a client tells a throttled RESYNC apart from a
     * throttled action — actions always carry one. It is what drives the
     * client's "catching up" indicator, so that a client which cannot get its
     * state back is never silently stale.
     */
    reject(socket, null, 'RATE_LIMITED')
    return
  }

  touch(sessionId)

  try {
    // Takes no document selector. Which documents come back is a function of
    // the connection's participant and nothing else.
    const snapshot = await sessionSnapshot(sessionId, participantId)

    if (!snapshot) {
      reject(socket, null, 'SESSION_GONE')
      return
    }

    socket.emit('session:snapshot', {
      notebook: snapshot.doc,
      // Null for the teacher: their own document already is the canonical one.
      canonical: snapshot.canonical,
      language: snapshot.language,
    })
  } catch (err) {
    console.error('[realtime] resync failed:', err)
    reject(socket, null, 'SESSION_GONE')
  }
}

async function handleRosterResync(
  io: Server,
  socket: Socket,
  payload: unknown,
): Promise<void> {
  if (!emptyMessageSchema.safeParse(payload).success) {
    reject(socket, null, 'INVALID_MESSAGE')
    return
  }

  const { sessionId, participantId } = identityOf(socket)

  /**
   * The ownership gate, and it is not a new check.
   *
   * Owner-room membership was decided at handshake by `isOwner` — the same
   * exported function `GET /participants` calls — against `session.ownerId`,
   * which is written once at creation and is not writable by anything. Asking
   * whether this socket is in that room reads that answer back; it does not
   * compute a second one.
   *
   * A non-owner is refused for the same reason the HTTP route refuses them: a
   * student has no business enumerating the class.
   */
  if (!socket.rooms.has(ownerRoom(sessionId))) {
    reject(socket, null, 'FORBIDDEN')
    return
  }

  if (!consumeResyncBudget(participantId)) {
    reject(socket, null, 'RATE_LIMITED')
    return
  }

  touch(sessionId)
  await emitRoster(io, sessionId)
}
