/**
 * Where the participant token lives in the browser.
 *
 * `sessionStorage`, deliberately, and the reasoning is worth keeping written
 * down because "httpOnly cookie" is the reflexive answer and is not obviously
 * right here.
 *
 * WHAT SESSIONSTORAGE COSTS: any script running on this page can read the
 * token. That is a real exposure and it is accepted rather than overlooked.
 * What makes it acceptable is that an attacker who can run script on this page
 * can already do everything the token permits — they are inside the session's
 * origin, with the live application in front of them, and from phase 3b a live
 * socket they can drive directly. An httpOnly cookie would move the credential
 * out of reach without moving the CAPABILITY out of reach, which is a smaller
 * win than it appears.
 *
 * WHAT IT BUYS: the token is scoped to one tab and disappears when that tab
 * closes, so a shared classroom machine does not hand the next student the
 * previous one's session. It also goes on an `Authorization` header, which is
 * immune to CSRF by construction — a cookie would have needed SameSite plus a
 * CSRF token, and SameSite=None requires Secure, which does not work on plain
 * http across two localhost ports.
 *
 * WHAT MAKES IT SAFE ENOUGH: the token is opaque. It is 32 random bytes and
 * encodes nothing — not the role, not the session id, not a participant id. A
 * script that reads it learns exactly one thing: this string, which the server
 * can look up. See `server/src/session/tokens.ts`.
 *
 * Keyed per session id, so two tabs in two different classrooms do not fight
 * over one slot.
 */

const PREFIX = 'opcode.participant.'

export interface StoredCredential {
  sessionId: string
  token: string
}

/**
 * Reading fails soft on purpose. `sessionStorage` throws in a handful of real
 * situations — Safari private browsing historically, and any embedding that
 * blocks storage access — and none of them should turn into a white screen.
 * A student whose storage is unavailable is simply asked to join again.
 */
export function readCredential(sessionId: string): string | null {
  try {
    return sessionStorage.getItem(PREFIX + sessionId)
  } catch {
    return null
  }
}

export function writeCredential({ sessionId, token }: StoredCredential): void {
  try {
    sessionStorage.setItem(PREFIX + sessionId, token)
  } catch {
    // Non-fatal: the session works for as long as this page stays open, it
    // just will not survive a reload.
  }
}

export function clearCredential(sessionId: string): void {
  try {
    sessionStorage.removeItem(PREFIX + sessionId)
  } catch {
    // Nothing useful to do; the token expires with the session regardless.
  }
}

/**
 * The session id is kept in the URL fragment rather than in storage.
 *
 * The fragment, not the query string: a query string is written to server
 * access logs and sent in the `Referer` header to any third-party resource the
 * page loads. The fragment never leaves the browser. The id is not a secret —
 * it grants nothing without a token — but there is no reason to broadcast it,
 * and having it in the URL is what lets a reload rejoin the same session.
 */
export function sessionIdFromUrl(): string | null {
  const hash = window.location.hash.replace(/^#\/?/, '')
  return hash.length > 0 ? hash : null
}

export function putSessionIdInUrl(sessionId: string): void {
  window.location.hash = `/${sessionId}`
}

export function clearSessionIdFromUrl(): void {
  window.history.replaceState(null, '', window.location.pathname)
}
