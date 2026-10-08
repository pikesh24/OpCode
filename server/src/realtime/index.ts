import type { Server as HttpServer } from 'node:http'

import { Server, type Socket } from 'socket.io'

import { config } from '../config.js'
import { cancelJob, dropSessionJobs, submitJob } from '../execution/jobs.js'
import { subscribeToSessions, type SessionEvent } from '../session/events.js'
import { askTutor, cancelAsk, dropSessionTutor } from '../tutor/service.js'
import {
  applyAction,
  rosterSnapshot,
  sessionSnapshot,
  touchSession,
} from '../session/service.js'
import {
  actionMessageSchema,
  emptyMessageSchema,
  runCancelSchema,
  runSubmitSchema,
  tutorAskSchema,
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
  consumeExecuteBudget,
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

    case 'job/update': {
      /**
       * THE ONLY PLACE AN EXECUTION RESULT IS SENT, and it has exactly one
       * destination.
       *
       * `participantRoom` is every connection ONE person holds — two tabs, a
       * reconnect, a phone beside a laptop. It is the same room the document
       * echo uses and it is correct here for the same reason: a run belongs to
       * a person, not to a connection, so the tab that clicked Run and its
       * siblings all see the result.
       *
       * There is deliberately no second branch. The document case above has a
       * `canonical` branch that fans out to the whole session, because the
       * teacher's notebook is genuinely everybody's business; a program's
       * output is not. Keeping run state off the document is what stops that
       * fan-out from ever having a job payload in it — the S14 property holds
       * here structurally, not because this handler remembers to be careful.
       *
       * `event.participantId` comes from the job, which took it from
       * `identityOf(socket)` at submit time. It has never been readable from a
       * payload at any point in its life.
       */
      io.to(participantRoom(event.participantId)).emit('run:update', event.update)
      return
    }

    case 'tutor/update': {
      /**
       * The tutor's one destination, and the same one: this participant's own
       * room. No second branch, so no shape exists that could carry a
       * student's question or the tutor's reply to anyone else — not another
       * student, and in Phase 4 not the teacher (P19).
       */
      io.to(participantRoom(event.participantId)).emit('tutor:update', event.update)
      return
    }

    case 'session/ended': {
      io.to(sessionRoom(event.sessionId)).emit('session:ended', {})
      /**
       * STEP 2A — the queue's own cleanup, and the reason Step 0 came first.
       *
       * Dropping here means a session that ends stops occupying execution
       * slots. Before Step 0 this was reachable only from an EXPLICIT end,
       * because expiry never published this event: an expired classroom's
       * queued jobs would have kept their place, dispatched, consumed the
       * concurrency the live classrooms were queueing for, and delivered output
       * to sockets belonging to a session reaped hours earlier.
       *
       * Ordered before the disconnect so that the `failed` updates this
       * produces are emitted while the sockets are still attached — a client
       * learns its runs were abandoned rather than inferring it from silence.
       */
      dropSessionJobs(event.sessionId)
      // The tutor's asks and its per-cell disclosure ledgers go with it, for
      // the same reason and in the same position: refusals emitted while the
      // sockets are still attached.
      dropSessionTutor(event.sessionId)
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

  socket.on('run:submit', (payload: unknown) => {
    void handleRunSubmit(socket, payload)
  })

  socket.on('run:cancel', (payload: unknown) => {
    handleRunCancel(socket, payload)
  })

  socket.on('tutor:ask', (payload: unknown) => {
    void handleTutorAsk(socket, payload)
  })

  socket.on('tutor:cancel', (payload: unknown) => {
    handleTutorCancel(socket, payload)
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

/**
 * Runs a cell.
 *
 * The shape is deliberately the same as `handleAction`: parse strictly, take
 * identity from the handshake, spend a budget, call the function that decides.
 * There is no authorization branch here, because there is no authorization
 * question the service has not already answered — submitting a job requires
 * being a participant, which the handshake established, and nothing else.
 *
 * THE LANGUAGE IS READ FROM THE SESSION, never from the message. That is the
 * phase-3a property (a student cannot run Python in a C++ lesson, A10) carried
 * onto the new transport, and it is why this reaches for a snapshot rather than
 * trusting anything in the payload.
 */
async function handleRunSubmit(socket: Socket, payload: unknown): Promise<void> {
  const parsed = runSubmitSchema.safeParse(payload)
  if (!parsed.success) {
    // Refused, not ignored. A submit carrying `participantId`, `language` or a
    // job id is told those are not its to set.
    reject(socket, null, 'INVALID_MESSAGE')
    return
  }

  const { sessionId, participantId } = identityOf(socket)
  const { runId, cellId, code } = parsed.data

  // Budget first, admission second — see `consumeExecuteBudget`.
  if (!consumeExecuteBudget(sessionId, participantId)) {
    reject(socket, runId, 'RATE_LIMITED')
    return
  }

  touch(sessionId)

  try {
    const snapshot = await sessionSnapshot(sessionId, participantId)
    if (!snapshot) {
      reject(socket, runId, 'SESSION_GONE')
      return
    }

    const result = submitJob({
      sessionId,
      participantId,
      cellId,
      code,
      runId,
      language: snapshot.language,
    })

    /**
     * A refusal, and the client must NOT answer it with another submit.
     *
     * This is an ordinary limit rather than T9's special case. A resync is how
     * a client RECOVERS, so throttling one strands an honest client with no way
     * back; a run submit is not a recovery path, and a refused run leaves the
     * client in a state it can see — the cell visibly did not run. What the two
     * do share is the rule that came out of T9: a refusal is never answered
     * with more traffic. Recovery here is a person clicking Run again.
     */
    if (!result.ok) reject(socket, runId, 'QUEUE_FULL')
  } catch (err) {
    console.error('[realtime] run submit failed:', err)
    reject(socket, runId, 'SESSION_GONE')
  }
}

/**
 * Stops a run.
 *
 * Synchronous, and takes no snapshot, because there is nothing to look up: the
 * job is found from this connection's participant plus the cell named in the
 * message. A cancel for a cell this participant has no job for simply reports
 * that nothing happened — which is the same answer they would get for a cell
 * somebody else is running, because the lookup never leaves their own lane.
 */
function handleRunCancel(socket: Socket, payload: unknown): void {
  const parsed = runCancelSchema.safeParse(payload)
  if (!parsed.success) {
    reject(socket, null, 'INVALID_MESSAGE')
    return
  }

  const { sessionId, participantId } = identityOf(socket)
  cancelJob(sessionId, participantId, parsed.data.cellId)
}

/**
 * Asks the tutor. THE ONLY DOOR — there is deliberately no HTTP route, so the
 * "limit on both transports" problem is answered by there being one.
 *
 * Parse strictly, take identity from the handshake, call the chokepoint. Every
 * limit (attempts, generations, admission) is inside `askTutor`, not here, so
 * that a second door could never be a second counter.
 *
 * A refusal travels as a `tutor:update` with `status: 'failed'` to THIS socket
 * — never as `action:rejected`. That keeps tutor refusals entirely out of the
 * document rejection handler, whose job is deciding when to resync. A tutor
 * refusal says nothing about the document, and routing it there is exactly
 * how Q13's refused run came to provoke a resync.
 */
async function handleTutorAsk(socket: Socket, payload: unknown): Promise<void> {
  const parsed = tutorAskSchema.safeParse(payload)
  if (!parsed.success) {
    const askId =
      typeof (payload as { askId?: unknown } | null)?.askId === 'string'
        ? String((payload as { askId: string }).askId).slice(0, 64)
        : null
    socket.emit('tutor:update', { askId, cellId: null, status: 'failed', reason: 'INVALID_MESSAGE' })
    return
  }

  const { sessionId, participantId } = identityOf(socket)
  const { askId, cellId, question, output } = parsed.data

  touch(sessionId)

  try {
    const result = await askTutor(sessionId, participantId, {
      askId,
      cellId,
      question,
      output: output ?? null,
    })
    if (!result.ok) {
      socket.emit('tutor:update', { askId, cellId, status: 'failed', reason: result.reason })
    }
  } catch (err) {
    console.error('[realtime] tutor ask failed:', err)
    socket.emit('tutor:update', { askId, cellId, status: 'failed', reason: 'SESSION_GONE' })
  }
}

/** Stops the caller's ask. Takes nothing: a participant has at most one. */
function handleTutorCancel(socket: Socket, payload: unknown): void {
  if (!emptyMessageSchema.safeParse(payload).success) {
    reject(socket, null, 'INVALID_MESSAGE')
    return
  }
  const { sessionId, participantId } = identityOf(socket)
  cancelAsk(sessionId, participantId)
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
