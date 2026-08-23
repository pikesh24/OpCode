import type { Server, Socket } from 'socket.io'

import { authenticate, isOwner } from '../session/service.js'
import { handshakeAuthSchema } from './events.js'

/**
 * Turns a connection into a participant, ONCE.
 *
 * ── The rule this file exists to enforce ───────────────────────────────────
 * The security principal is a PARTICIPANT, not a connection. One participant
 * can hold several connections — two tabs, a reconnect, a phone beside a
 * laptop — and every one of them is the same person with the same rights. So
 * identity is resolved here, at the handshake, and every later authorization
 * decision is keyed on the participant that came out of it.
 *
 * The alternative, checking "this socket" against the stored owner in each
 * handler, re-derives identity per transport instead of looking it up. It looks
 * equivalent and is not: the answer to "may this person do this" would start
 * depending on which pipe the request arrived down, which is how an HTTP path
 * and a socket path come to disagree about who somebody is.
 *
 * ── What ends up on the socket, and what deliberately does not ─────────────
 * `socket.data` carries `sessionId` and `participantId`. NOT `role`, and NOT
 * `isOwner`. Those are authorization facts, and `store.ts` is explicit that two
 * copies of an authorization fact is a drift bug waiting for the first feature
 * that changes one of them — a long-lived connection cacheing "this person is
 * the teacher" is precisely that shape. Every privileged operation instead goes
 * through `applyAction`, which re-reads the session inside its lock and asks
 * `isOwner` there.
 *
 * `isOwner` IS consulted here, exactly once, and it is consumed rather than
 * stored: it decides room membership and is then thrown away. Room membership
 * is the durable form of the answer, and it cannot go stale because `ownerId`
 * is written once at creation and nothing can change it.
 *
 * ── Rooms are assigned by the server, from the resolved participant ────────
 * There is deliberately no "join" message. If a client could ask to be put in a
 * room, room membership — which is what every broadcast fans out on — would
 * become a client-supplied authorization decision.
 */

/** Everyone in the session. The canonical notebook and the ending go here. */
export const sessionRoom = (sessionId: string): string => `session:${sessionId}`

/** The teacher's connections. The roster goes here and nowhere else. */
export const ownerRoom = (sessionId: string): string => `session:${sessionId}:owner`

/**
 * Every connection one participant holds.
 *
 * THIS IS THE TWO-TAB MECHANISM. Keyed on the participant id alone, which is
 * safe because those are UUIDs and unique across sessions, and which is the
 * point: the room is a property of the person, so a second tab, a reconnected
 * socket and a phone all land in the same one without anything having to notice
 * that they are related.
 */
export const participantRoom = (participantId: string): string =>
  `participant:${participantId}`

/** What the handshake proved. The only identity any handler may read. */
export interface SocketIdentity {
  sessionId: string
  participantId: string
}

export function identityOf(socket: Socket): SocketIdentity {
  const data = socket.data as Partial<SocketIdentity>
  if (!data.sessionId || !data.participantId) {
    // Unreachable if the handshake middleware is installed. Loud rather than
    // permissive, for the reason `authOf` gives: the alternative is a handler
    // treating "no identity" as "some identity".
    throw new Error('handshake did not run for this socket')
  }
  return { sessionId: data.sessionId, participantId: data.participantId }
}

/**
 * ONE REFUSAL FOR EVERY FAILURE.
 *
 * A missing auth payload, a malformed one, an unknown token, a valid token for
 * a DIFFERENT session, an expired session, and a participant no longer present
 * all produce this identical error. That is not tidiness — it mirrors
 * `requireAuth`, which refuses the same six cases with one 404 rather than
 * splitting 401 from 404, because the split is an oracle: a distinguishable
 * refusal would confirm that the session id in the handshake is real, and any
 * legitimate token would become a tool for enumerating live classrooms.
 *
 * Note in particular that a malformed payload is NOT given its own message.
 * `bearerFrom` already sets that precedent on HTTP: a malformed Authorization
 * header returns null and flows into the same uniform 404 as a wrong token.
 */
const REFUSAL = 'SESSION_NOT_FOUND'

export function installHandshake(io: Server): void {
  io.use((socket, next) => {
    void resolve(socket, next)
  })
}

async function resolve(
  socket: Socket,
  next: (err?: Error) => void,
): Promise<void> {
  const parsed = handshakeAuthSchema.safeParse(socket.handshake.auth)
  if (!parsed.success) {
    next(new Error(REFUSAL))
    return
  }

  const { sessionId, token } = parsed.data

  let auth
  try {
    // The SAME function `requireAuth` calls, flattening the same failures. The
    // socket transport does not get its own idea of what a valid credential is.
    auth = await authenticate(token, sessionId)
  } catch (err) {
    console.error('[realtime] handshake failed:', err)
    next(new Error(REFUSAL))
    return
  }

  if (!auth) {
    next(new Error(REFUSAL))
    return
  }

  const { session, participant } = auth

  socket.data = {
    sessionId: session.id,
    participantId: participant.id,
  } satisfies SocketIdentity

  await socket.join(sessionRoom(session.id))
  await socket.join(participantRoom(participant.id))
  // Consumed here and not stored. See the note above.
  if (isOwner(session, participant)) await socket.join(ownerRoom(session.id))

  next()
}
