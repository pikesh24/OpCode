import { z } from 'zod'

import { MAX_CELL_CODE_LENGTH } from '../session/notebook.js'
import { actionSchema } from '../session/schema.js'
import {
  MAX_TUTOR_OUTPUT_LENGTH,
  MAX_TUTOR_QUESTION_LENGTH,
} from '../tutor/config.js'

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

/**
 * A request to run a cell.
 *
 * ── The absences, again, and they are the same absences ───────────────────
 * No `participantId`, no `sessionId`, no `language`, and — the new one worth
 * naming — NO JOB ID. Whose job this becomes is the connection's identity;
 * which runtime it uses is the session's stored language, exactly as the HTTP
 * route has resolved it since phase 3a. A body that tries to smuggle any of
 * them fails at `.strict()` rather than succeeding with the field dropped.
 *
 * `cellId` is here and is not a capability. It selects WITHIN this
 * participant's own set of jobs, which was decided before the payload was read
 * — the same relationship a cell id has to a document in `applyAction`. Cell
 * ids are shared across every fork by design (see `forkDoc`), so treating one
 * as a secret would be a mistake; nothing here does.
 *
 * `runId` is the client's own correlation token, validated as a UUID for the
 * same reason `actionId` is: so a client cannot make the server echo an
 * unbounded string to that participant's other tabs.
 *
 * `code` is bounded by the same constant the document enforces. A cell that
 * could not be stored has no business being run, and vice versa.
 */
export const runSubmitSchema = z
  .object({
    runId: z.uuid(),
    cellId: z.uuid(),
    code: z.string().max(MAX_CELL_CODE_LENGTH),
  })
  .strict()

/**
 * A request to stop a run.
 *
 * TAKES A CELL, NOT A JOB. That is the whole of the ownership model for
 * cancellation: the job is found from (this connection's participant, this
 * cell), so there is no identifier on the wire that could name somebody else's
 * work. A guessable job id would be a tampering surface — the participantId
 * lesson from S7 — and the answer is the same one `ownDocument` gives, which is
 * to make the dangerous parameter not exist.
 */
export const runCancelSchema = z.object({ cellId: z.uuid() }).strict()

/**
 * A question for the tutor.
 *
 * ── The absences, which are the T6 trust boundary ──────────────────────────
 * No `code`: the server reads the student's code from their own fork by
 * `cellId`, so a client cannot show the model code it does not own. No
 * `system`, `messages`, `history`, `model`, `options` or `attempt`: the rules,
 * the model and its settings are server constants, and there is no history —
 * one question at a time — so there are no earlier "tutor replies" for a client
 * to forge. `.strict()` refuses each of them rather than dropping it (P5).
 *
 * `output` is the student's own last program output, sent only if they chose
 * to include it. It is their text, at the same trust level as the question:
 * forging it gains nothing that typing it into the question would not.
 */
export const tutorAskSchema = z
  .object({
    askId: z.uuid(),
    cellId: z.uuid(),
    question: z.string().max(MAX_TUTOR_QUESTION_LENGTH),
    output: z.string().max(MAX_TUTOR_OUTPUT_LENGTH).optional(),
  })
  .strict()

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
  /** The submitter already has as many jobs pending as they may hold. */
  | 'QUEUE_FULL'
