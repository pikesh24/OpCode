import { createHash, randomBytes, randomUUID } from 'node:crypto'

/**
 * Participant identity.
 *
 * ── The token is OPAQUE, and that is the whole design ──────────────────────
 * 32 bytes from the CSPRNG, base64url encoded. It encodes NOTHING: not the
 * role, not the session id, not the participant id, not an index, not a
 * counter, not a timestamp. Two tokens issued a millisecond apart to a teacher
 * and a student are indistinguishable, and neither reveals anything about its
 * holder or about any other token.
 *
 * That property is what makes it safe to hand this to page JavaScript. The
 * token lives in `sessionStorage`, so any script running on the page can read
 * it — therefore it must be worth exactly one thing, "look me up", and must
 * teach an attacker who steals it nothing beyond the access it already grants.
 *
 * It also rules out the tempting alternative. A self-describing token
 * (`sessionId.participantId.hmac`) needs no lookup table, and every version of
 * it invites the same three bugs: a non-timing-safe comparison, a delimiter
 * that turns up inside one of the fields, and an implementation that parses the
 * claims BEFORE verifying the signature. None of those can be written here,
 * because there is nothing in the token to parse.
 *
 * ── Verification does no comparison ────────────────────────────────────────
 * A presented token is hashed and the hash is used as a Map key. There is no
 * secret-versus-secret comparison anywhere in the path, so there is no
 * timing-safe-compare requirement to forget: a hash lookup takes the same time
 * for a wrong token as a right one, because a wrong token is simply a key that
 * is not present.
 *
 * ── At rest, only the hash ─────────────────────────────────────────────────
 * See the note on `Participant.tokenHash` for why SHA-256 and not a KDF.
 */

const TOKEN_BYTES = 32

export interface IssuedToken {
  /** Handed to the client exactly once, in the response that created it. */
  token: string
  /** What is stored. */
  tokenHash: string
}

export function issueToken(): IssuedToken {
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  return { token, tokenHash: hashToken(token) }
}

/**
 * Hex SHA-256. Used both when issuing and when verifying, so the two can never
 * disagree about the encoding — a mismatch there would fail closed (nobody can
 * authenticate) rather than open, but it would fail closed at runtime.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Ids for sessions and participants.
 *
 * UUIDv4 from the CSPRNG, so neither is guessable and neither is sequential.
 * Sequential ids would leak how many sessions have ever been created and would
 * let anyone address a session they were never told about; the join code is
 * meant to be the only way in.
 *
 * A participant id is not secret — the teacher's UI shows a list of them and
 * the teacher's read route takes one in the path — so it must not be a
 * credential, and it is not: possessing one grants nothing without a token that
 * resolves to a teacher in the same session.
 */
export function newId(): string {
  return randomUUID()
}
