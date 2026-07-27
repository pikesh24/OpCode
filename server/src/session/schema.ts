import { z } from 'zod'

import { LANGUAGE_IDS } from '../execution/languages.js'
import { JOIN_CODE_PATTERN } from './codes.js'
import { MAX_CELL_CODE_LENGTH } from './notebook.js'

/**
 * Every session payload, validated with the same discipline as the execution
 * layer: `.strict()` everywhere, allowlists rather than sanitisation, and no
 * transform that turns invalid input into something acceptable.
 *
 * `.strict()` is doing SECURITY work here, not tidiness. It is what makes
 * "authorization is never read from a request" mechanical instead of a
 * convention someone has to keep remembering:
 *
 *     { action: {...}, role: 'teacher' }              -> 400
 *     { action: {...}, participantId: <victim> }      -> 400
 *     { action: {...}, sessionId: <other session> }   -> 400
 *     { action: {...}, target: 'canonical' }          -> 400
 *
 * None of those fields exists in any schema, so none of them can be read by
 * accident today, and — the part that matters — none of them can be QUIETLY
 * IGNORED either. A body that tries to smuggle authority fails loudly at the
 * edge rather than succeeding with the extra field dropped, which is the
 * version that looks identical in the logs right up until someone spreads the
 * body into a handler.
 */

/**
 * Characters a display name may not contain.
 *
 * Built from escapes rather than written as literals so that the dangerous
 * characters are never actually present in this source file — a control
 * character pasted into a regex is invisible in every editor and in every diff,
 * which is a poor property for a security check.
 *
 *   U+0000-U+001F, U+007F-U+009F  C0/C1 controls. Corrupt logs and terminals.
 *   U+202A-U+202E, U+2066-U+2069  Unicode bidirectional overrides. These reorder
 *      the characters AROUND them at render time, so a name can be made to
 *      display as something it is not — including making one student's row in
 *      the teacher's participant list render as another student's name. Same
 *      trick as the "Trojan Source" attack, pointed at a UI instead of a
 *      compiler.
 */
const FORBIDDEN_NAME_CHARS = new RegExp(
  '[\\u0000-\\u001F\\u007F-\\u009F\\u202A-\\u202E\\u2066-\\u2069]',
)

/**
 * A human label shown to the teacher. Never an identifier, never used for
 * lookup, and never load-bearing for any decision.
 *
 * Rejected rather than sanitised, per the rule above — including the
 * blank-but-nonempty name, which would otherwise give the teacher an invisible
 * row in the participant list.
 *
 * Not trimmed. Normalising here would be the server deciding what the client
 * meant; the client trims before sending, exactly as it strips the join code's
 * display hyphen.
 */
const displayName = z
  .string()
  .min(1)
  .max(40)
  .refine((value) => !FORBIDDEN_NAME_CHARS.test(value), {
    message: 'Display name contains characters that are not allowed.',
  })
  .refine((value) => value.trim().length > 0, {
    message: 'Display name cannot be blank.',
  })

/**
 * The bare 8 characters, uppercase, no hyphen — the client strips its own
 * display grouping before sending.
 *
 * Note what this does NOT leak. Rejecting a badly-shaped code with a 400 tells
 * an attacker nothing the alphabet and length did not already tell them; it is
 * a fact about the format, checkable offline, not a fact about which sessions
 * exist. Everything that IS a fact about session existence — unknown code,
 * expired, ended, full — collapses into one identical response in the route.
 */
const joinCode = z.string().regex(JOIN_CODE_PATTERN)

const cellId = z.uuid()
const cellCode = z.string().max(MAX_CELL_CODE_LENGTH)

export const createSessionSchema = z
  .object({
    displayName,
    language: z.enum(LANGUAGE_IDS),
  })
  .strict()

export const joinSessionSchema = z
  .object({
    joinCode,
    displayName,
  })
  .strict()

/**
 * The action union.
 *
 * A discriminated union of strict objects, so `cell/edit` cannot carry a
 * `direction` and `cell/move` cannot carry a `code`. Each variant accepts
 * exactly the fields it needs, which keeps the parsed value the same shape as
 * the `DocAction` the reducer switches on.
 *
 * `session/setLanguage` is in this union but is TEACHER-ONLY, and that check is
 * NOT here. Validation answers "is this well formed"; authorization answers "is
 * this yours to do", and they are deliberately different layers — a schema that
 * varied by role would mean the parser needed to know who was calling, and the
 * authorization decision would then live in two places.
 */
export const actionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('session/setLanguage'),
      language: z.enum(LANGUAGE_IDS),
    })
    .strict(),
  z
    .object({
      type: z.literal('cell/insert'),
      cell: z.object({ id: cellId, code: cellCode }).strict(),
      afterId: cellId.nullable(),
    })
    .strict(),
  z.object({ type: z.literal('cell/delete'), id: cellId }).strict(),
  z
    .object({
      type: z.literal('cell/move'),
      id: cellId,
      direction: z.enum(['up', 'down']),
    })
    .strict(),
  z
    .object({ type: z.literal('cell/edit'), id: cellId, code: cellCode })
    .strict(),
  z.object({ type: z.literal('cell/revert'), id: cellId }).strict(),
])

/**
 * The action request body.
 *
 * One field. There is no `participantId`, no `sessionId`, no `target` and no
 * `role`, because which document this lands in is derived from the bearer token
 * and which session from the URL the token is checked against. The absence is
 * the control: an attacker cannot tamper with an identifier that the protocol
 * has no place to put.
 */
export const applyActionSchema = z.object({ action: actionSchema }).strict()

export type CreateSessionInput = z.infer<typeof createSessionSchema>
export type JoinSessionInput = z.infer<typeof joinSessionSchema>
export type ActionInput = z.infer<typeof actionSchema>
