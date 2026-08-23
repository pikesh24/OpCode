import { z } from 'zod'

import { actionSchema } from '../session/schema.js'

/**
 * Every inbound socket message, validated with exactly the discipline the HTTP
 * schemas use — because they are, in the load-bearing case, the same schema.
 *
 * `actionSchema` is imported and reused VERBATIM. That is the whole argument
 * for this file being short. A socket-shaped copy of the action union would be
 * a second contract that has to be kept in agreement with the first, and the
 * failure mode of two contracts is not that one rejects something it should
 * accept — it is that one ACCEPTS something the other rejects, quietly, for as
 * long as nobody compares them. The properties `schema.ts` spells out at
 * length hold here for free:
 *
 *     { action: {...}, role: 'teacher' }           -> refused
 *     { action: {...}, participantId: <victim> }   -> refused
 *     { action: {...}, sessionId: <other> }        -> refused
 *     { action: {...}, target: 'canonical' }       -> refused
 *
 * REFUSED, not ignored. `.strict()` is doing the same security work over this
 * transport that it does over the other one: a message that tries to smuggle
 * authority fails at the edge rather than succeeding with the extra field
 * silently dropped.
 */

/**
 * The handshake payload — the only place a credential enters this transport.
 *
 * Both fields are bounded. A socket handshake is processed before any identity
 * exists, so it is the one message an unauthenticated stranger can cause this
 * server to parse, and an unbounded string there is a free allocation on an
 * anonymous connection.
 *
 * The token pattern matches `bearerFrom`'s in `middleware/auth.ts` exactly,
 * for the reason that file gives: a lenient credential parser accepts shapes
 * the rest of the system was never tested against.
 */
export const handshakeAuthSchema = z
  .object({
    sessionId: z.string().min(1).max(64),
    token: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9\-_]+$/),
  })
  .strict()

/**
 * A document mutation.
 *
 * Two fields, and the absences are the same absences the HTTP body has. There
 * is no session id (the connection is already bound to one), no participant id
 * (the connection is already bound to one), no role and no document selector.
 * An attacker cannot tamper with an identifier the protocol has no place to put.
 *
 * `actionId` is minted by the client and echoed back untouched. It is a
 * correlation token so that a tab can recognise its own change coming back,
 * and it is validated as a UUID purely so that a client cannot make the server
 * echo an unbounded string to that participant's other tabs.
 */
export const actionMessageSchema = z
  .object({
    actionId: z.uuid(),
    action: actionSchema,
  })
  .strict()

/**
 * A message that carries nothing: the three resync requests.
 *
 * `.optional()` because `socket.emit('notebook:resync')` with no argument
 * delivers `undefined`, which is the wire's honest representation of "no
 * payload" rather than a malformed one. An object with anything in it is still
 * refused — a resync takes no parameters, and in particular takes no hint about
 * WHICH document to send back, because that is derived from the connection.
 */
export const emptyMessageSchema = z.object({}).strict().optional()

/** Why a message was refused. Sent back on `action:rejected`. */
export type SocketRejection =
  | 'INVALID_MESSAGE'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'SESSION_GONE'
  | 'UNKNOWN_CELL'
  | 'DUPLICATE_CELL_ID'
  | 'DOC_FULL'
  | 'NOT_MOVABLE'
