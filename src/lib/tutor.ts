/**
 * Client-side tutor constants and wording.
 *
 * The caps mirror `server/src/tutor/config.ts`. The SERVER enforces them —
 * these only let the textarea stop at the limit and trim attached output, so a
 * student is not refused for something the page could have prevented.
 */
export const MAX_TUTOR_QUESTION_LENGTH = 400
export const MAX_TUTOR_OUTPUT_LENGTH = 600

/**
 * What a refusal or failure says to the student.
 *
 * None of these invites an automatic retry, and nothing in the client performs
 * one: a refusal is answered by a person deciding to ask again, never by code
 * (T9). TUTOR_BUSY in particular is the designed response to a busy class —
 * see security.md, the tutor capacity limitation.
 */
const MESSAGES: Record<string, string> = {
  TUTOR_BUSY: "The tutor is busy with other students' questions. Try again in a minute.",
  RATE_LIMITED: "You've asked a lot of questions recently. Wait a few minutes, then try again.",
  ALREADY_ASKING: 'The tutor is still answering your previous question.',
  TOO_LONG: 'Your question or this cell is too long for the tutor. Try a shorter question or a smaller cell.',
  FORBIDDEN_TEXT: "Your question or code contains text the tutor can't accept.",
  EMPTY_QUESTION: 'Type a question first.',
  UNKNOWN_CELL: 'That cell no longer exists.',
  QUEUE_TIMEOUT: 'The tutor was too busy to get to your question. Try again.',
  CANCELLED: 'Cancelled.',
  SESSION_ENDED: 'The session has ended.',
  SESSION_GONE: 'The session has ended.',
  BACKEND_UNAVAILABLE: 'The tutor is unavailable right now.',
  INVALID_MESSAGE: "The tutor couldn't read that question.",
  OFFLINE: "You're offline, so the question wasn't sent.",
}

export function tutorFailureMessage(reason: string | undefined): string {
  return (reason && MESSAGES[reason]) || 'The tutor could not answer that question.'
}

/**
 * The student's last output, trimmed to fit — keeping the END, where the error
 * a student is asking about almost always is.
 */
export function outputForTutor(text: string): string {
  return text.length <= MAX_TUTOR_OUTPUT_LENGTH
    ? text
    : text.slice(text.length - MAX_TUTOR_OUTPUT_LENGTH)
}
