import type { JobFailureReason } from '../execution/schema.js'
import type { TutorInputRejection } from './prompt.js'

/** Why an ask was refused before the model ever saw it. */
export type TutorRefusal =
  | TutorInputRejection
  | 'INVALID_MESSAGE'
  | 'RATE_LIMITED'
  /** Admission control: the asks ahead could hold this one past the ceiling. */
  | 'TUTOR_BUSY'
  /** This participant already has an ask outstanding. */
  | 'ALREADY_ASKING'
  | 'UNKNOWN_CELL'
  | 'SESSION_GONE'

/**
 * One update about one of this participant's asks.
 *
 * Shaped like `JobUpdate` and absent the same things: no participant id, no
 * job id. `askId` is the client's own token, echoed and never read.
 *
 * `reply` is the ONLY model-derived field, and it is set from the checked
 * content alone — never a reasoning trace, never token counts, and never which
 * rule withheld a reply. A withheld reply arrives as an ordinary `done` whose
 * text is the fixed fallback.
 */
export interface TutorUpdate {
  askId: string
  cellId: string
  status: 'queued' | 'thinking' | 'done' | 'failed'
  /** Present only on `queued`. */
  position?: number
  /** Present only on `done`. */
  reply?: string
  /** Present only on `failed`. */
  reason?: TutorRefusal | JobFailureReason
}
