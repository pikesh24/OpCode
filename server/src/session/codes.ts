import { randomInt } from 'node:crypto'

/**
 * Join codes: the only credential a student types by hand.
 *
 * ── The alphabet ──────────────────────────────────────────────────────────
 * 30 characters. Digits 2-9 and A-Z, minus every pair that a student reading a
 * projector from the back row confuses:
 *
 *   0 / O    dropped both digits, kept the letters where a pair exists and one
 *   1 / I / L    member is clearly more legible; where neither is, dropped the
 *                digit, since a code is read as letters by default.
 *   U        dropped so a random draw cannot spell something a teacher then has
 *            to project onto a wall.
 *
 * A wrong character is not a small cost: it produces a failed join, and failed
 * joins are the thing the rate limiter punishes. An ambiguous alphabet would
 * spend a student's error budget on the font.
 *
 * ── The length ────────────────────────────────────────────────────────────
 * 8 characters, 30^8 = 656,100,000,000 possible codes.
 *
 * The number that matters is not the keyspace but the keyspace divided by the
 * number of LIVE sessions, because an attacker guessing blindly wins by hitting
 * any of them. At 100 concurrent sessions (deliberately generous) the expected
 * number of guesses to hit one is 6.56 x 10^9.
 *
 * The join limiter allows 10 FAILED attempts per minute per IP — successes are
 * not counted, so a classroom arriving at once never touches it while an
 * enumerator, who fails every time, is capped immediately. That is 14,400
 * guesses per day per address:
 *
 *     1 address       6.56e9 / 14,400      =  1,248 years
 *     10 addresses    6.56e9 / 144,000     =    125 years
 *     1,000 addresses 6.56e9 / 14,400,000  =    456 days
 *
 * Session expiry cuts this further — a code guessed after its session died is
 * worthless — so the figures above are the pessimistic steady state.
 *
 * For contrast, the reason this is not 6 characters: 30^6 over the same 100
 * sessions falls to a single attacker with ten VPN exits in about 51 days,
 * which is inside one school term. Two extra characters is the cheapest
 * mitigation in this codebase.
 */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE_LENGTH = 8

/** Exported so the schema and the tests describe the same alphabet, once. */
export const JOIN_CODE_ALPHABET = ALPHABET
export const JOIN_CODE_LENGTH = CODE_LENGTH
export const JOIN_CODE_PATTERN = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`)

/**
 * A fresh join code.
 *
 * `crypto.randomInt` and NOT `randomBytes(n)[i] % 30`. The modulo version is
 * the classic mistake: 256 is not a multiple of 30, so bytes 0-15 map to a
 * value that can also be produced by bytes 240-255 while bytes 16-29 cannot.
 * The first 16 characters of the alphabet come up 9/256 of the time and the
 * rest 8/256 — around a 12% bias, which is not fatal on its own but is real
 * lost entropy, and it compounds across 8 positions. `randomInt` does rejection
 * sampling internally and is uniform.
 *
 * `Math.random` is not in the discussion: it is a non-cryptographic PRNG whose
 * internal state is recoverable from a handful of outputs, so an attacker who
 * saw one code could compute the next one exactly rather than guessing at all.
 */
export function generateJoinCode(): string {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += ALPHABET[randomInt(0, ALPHABET.length)]
  }
  return code
}

/**
 * `ABCD-EFGH`. Presentation only.
 *
 * The hyphen exists so eight characters can be read aloud and copied as two
 * chunks. It is NOT part of the code: the wire format is the bare 8 characters,
 * the client strips grouping before sending, and the server's schema rejects
 * anything else rather than stripping it server-side. Normalising on the server
 * would mean the server deciding what a client "meant", which is the coercion
 * the validation rules in this project exist to forbid.
 */
export function formatJoinCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}
