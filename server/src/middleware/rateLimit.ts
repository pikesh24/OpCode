import type { Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'

import { authOf } from './auth.js'

/**
 * Rate limiting, keyed by identity first and by address only as a last resort.
 *
 * ── The problem with the phase-2 limit ─────────────────────────────────────
 * It was 20 executions per minute per IP. A classroom is thirty students behind
 * one school NAT, so all thirty shared one bucket of twenty: the second anyone
 * started working, the control stopped being a defence against abuse and became
 * a denial of service against the exact users it was there to protect. Worse,
 * it was silent — the students who lost the race just saw runs fail.
 *
 * Now that a request carries a participant, the limit can be keyed on the thing
 * it was always meant to describe: a person.
 *
 * ── The honest description of what each tier buys ──────────────────────────
 * This is the part worth being precise about, because per-participant limiting
 * LOOKS like the security control and is not.
 *
 *   PER PARTICIPANT — fairness, not abuse resistance. It guarantees no single
 *     student can starve the class, and it is what fixes the NAT problem. It
 *     provides almost no protection against a deliberate attacker, because
 *     participants are cheap: join sixty times and you have sixty budgets.
 *
 *   PER SESSION — the actual blast radius control, and the answer to the
 *     multiplication above. However many participants an attacker mints, they
 *     are all inside one session, and the session's ceiling is what they
 *     collectively get. Combined with the seat cap in `service.ts`, this bounds
 *     what one compromised classroom can do to the Piston pool.
 *
 *   PER IP — the only key available before an identity exists, so it is the one
 *     that has to hold the unauthenticated verbs: creating sessions, and
 *     guessing join codes. On the authenticated routes it is a loose flood
 *     backstop sized for a whole classroom rather than a person, so a legitimate
 *     NAT never reaches it.
 *
 * ── The dependency nobody can see ──────────────────────────────────────────
 * Every per-IP limit here is only as trustworthy as `req.ip`, which is only as
 * trustworthy as Express's `trust proxy` setting. See `TRUST_PROXY_HOPS` in
 * config.ts: set it too high and `req.ip` comes from a header the client wrote,
 * at which point an attacker picks a fresh key per request and every limit
 * below is decorative.
 */

const MINUTE = 60_000

/**
 * The join limiter's numbers, exported because THEY ARE AN INPUT TO THE
 * JOIN-CODE LENGTH.
 *
 * How long a code resists brute force is a function of the keyspace and the
 * rate an attacker is allowed to guess at. The keyspace is in
 * `session/codes.ts`; the rate is right here. The two are one argument split
 * across two files, and either can be edited without the other looking wrong.
 *
 * They are therefore exported as named values and consumed by the limiter
 * below, so a change has exactly one place to happen —
 * `test/join-code-strength.test.ts` recomputes the whole table from these and
 * fails if the published figures or the policy floors stop holding.
 *
 * The WINDOW matters as much as the count: ten per minute and ten per second
 * are the same `limit` and a sixtyfold difference in attack rate.
 */
export const JOIN_FAILURE_LIMIT = 10
export const JOIN_LIMIT_WINDOW_MS = MINUTE

/** One shape for every limiter, so a 429 is a 429 everywhere. */
function limitResponse(message: string) {
  return { error: 'RATE_LIMITED', message }
}

/**
 * `ipKeyGenerator` rather than `req.ip` directly.
 *
 * An IPv6 client is typically handed a whole /64 or larger, so keying on the
 * full address lets one host rotate through billions of distinct keys and never
 * see a limit. The helper masks to a subnet, which is the unit an ISP actually
 * allocates.
 */
function ipKey(req: Request): string {
  return ipKeyGenerator(req.ip ?? '')
}

/* ────────────────────────────────────────────────────────────────────────────
 * Unauthenticated verbs — per IP, because there is nothing else
 * ────────────────────────────────────────────────────────────────────────── */

export const createSessionRateLimit = rateLimit({
  windowMs: MINUTE,
  limit: 10,
  keyGenerator: ipKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('Too many sessions created. Wait a minute and try again.'),
})

/**
 * Join attempts — and the key detail is `skipSuccessfulRequests`.
 *
 * Counting every join would recreate the NAT problem at the door: thirty
 * students behind one address all joining at 9am would exhaust any limit low
 * enough to stop enumeration, and the class would be locked out of its own
 * lesson. Counting only FAILURES separates the two populations cleanly, because
 * they differ in exactly this way — a real classroom generates thirty successes
 * and approximately zero failures, while someone guessing codes generates
 * nothing but failures and is throttled within seconds.
 *
 * The limit is also the number the join-code length is justified against; see
 * `session/codes.ts`. Changing it here changes what eight characters are worth,
 * which is why it comes from a named constant that a test recomputes against.
 */
export const joinRateLimit = rateLimit({
  windowMs: JOIN_LIMIT_WINDOW_MS,
  limit: JOIN_FAILURE_LIMIT,
  skipSuccessfulRequests: true,
  keyGenerator: ipKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('Too many failed attempts. Wait a minute and try again.'),
})

/* ────────────────────────────────────────────────────────────────────────────
 * Authenticated verbs — per participant, then per session
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Must be mounted AFTER `requireAuth`, which is what makes a participant key
 * available. `authOf` throws rather than falling back to the IP if it is not:
 * a silent fallback would look like it was working while quietly restoring the
 * NAT behaviour this file exists to remove.
 */
function participantKey(_req: Request, res: Response): string {
  return authOf(res).participant.id
}

function sessionKey(_req: Request, res: Response): string {
  return authOf(res).session.id
}

/**
 * Document mutations. Generous, because typing in a notebook produces a lot of
 * them and none of them is expensive — this is here to stop a script, not to
 * pace a person.
 */
export const actionRateLimit = rateLimit({
  windowMs: MINUTE,
  limit: 240,
  keyGenerator: participantKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('Too many edits. Slow down for a moment.'),
})

export const sessionActionRateLimit = rateLimit({
  windowMs: MINUTE,
  limit: 3_000,
  keyGenerator: sessionKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('This session is making too many changes at once.'),
})

/* ────────────────────────────────────────────────────────────────────────────
 * Execution
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Twenty runs a minute — the same number as phase 2, keyed on a person instead
 * of an address. That is the whole fix: thirty students now get thirty budgets
 * of twenty rather than sharing one.
 */
export const executeParticipantRateLimit = rateLimit({
  windowMs: MINUTE,
  limit: 20,
  keyGenerator: participantKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('Too many runs. Wait a moment and try again.'),
})

/**
 * 300/min for a whole session: sixty seats at a sustained five runs a minute
 * each, which is well above what a class doing exercises actually generates and
 * well below sixty students' individual budgets multiplied together (1,200).
 * The gap between those two numbers is exactly the abuse this tier catches.
 */
export const executeSessionRateLimit = rateLimit({
  windowMs: MINUTE,
  limit: 300,
  keyGenerator: sessionKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('This session is running too much code at once. Wait a moment.'),
})

/**
 * The coarse outer bound. 600/min for one address — sized so that a legitimate
 * school NAT with several classrooms behind it never touches it, which is the
 * whole reason the number looks so high. It exists to bound a flood from a
 * single host, not to pace anybody.
 */
export const executeIpRateLimit = rateLimit({
  windowMs: MINUTE,
  limit: 600,
  keyGenerator: ipKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('Too many requests from this network. Wait a moment.'),
})
