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

/**
 * The action budgets, exported because THEY ARE NOW ENFORCED BY TWO TRANSPORTS.
 *
 * Same reasoning as `JOIN_FAILURE_LIMIT` above, arrived at from the other
 * direction. Phase 3b adds a socket path into `applyAction`, and
 * `express-rate-limit` is Express middleware — a socket emit never touches it.
 * Left alone, the new transport would be a BYPASS of an existing control:
 * everything below would keep reading correctly while a student who used
 * sockets had no action budget at all.
 *
 * So `realtime/limits.ts` enforces the same numbers, and they are named here
 * rather than typed out twice. Two copies of a limit is the same class of bug
 * as two copies of an authorization fact — it does not fail, it drifts, and the
 * drift is invisible until someone compares the two files.
 * `socket-limits.test.ts` asserts both transports refuse at the same threshold.
 */
export const ACTION_LIMIT_WINDOW_MS = MINUTE
export const ACTION_LIMIT_PER_PARTICIPANT = 240
export const ACTION_LIMIT_PER_SESSION = 3_000

/**
 * The resync budget, which HTTP does not need and sockets do.
 *
 * A resync answers with a WHOLE DOCUMENT — bounded by `MAX_CELLS_PER_DOC` times
 * `MAX_CELL_CODE_LENGTH`, so up to several megabytes — in response to an empty
 * message. That ratio is an amplification the socket transport introduces and
 * the HTTP transport did not have, because on HTTP the equivalent read is a
 * request the per-IP limiter already counts.
 *
 * ── Why sixty, and why it was twelve ───────────────────────────────────────
 * Twelve was chosen on the reasoning that "a client resyncing twelve times a
 * minute is reconnecting in a loop, and throttling it is the correct response".
 * That reasoning was wrong in a way worth recording, because it inverts the
 * purpose of the control.
 *
 * A resync is how a client RECOVERS. Throttling one is not like throttling a
 * write: it does not slow an abusive client down, it strands an honest one with
 * a stale document and no way back. Twenty reconnections — an ordinary flapping
 * wifi — used to cost two resyncs each and blew straight through the ceiling.
 * Worse, the client answered each refusal with another resync, turning the
 * limit into an unbounded flood: measured at roughly eight thousand messages a
 * second from a single tab.
 *
 * So the limit moved in two directions at once. A reconnection now costs ONE
 * resync rather than two (see `sessionSnapshot`), and the ceiling is sixty —
 * comfortably above what any honest client reaches, while still bounding the
 * amplification, which is the thing this number actually exists for: an empty
 * message answered with a whole document.
 */
export const RESYNC_LIMIT_PER_PARTICIPANT = 60

/**
 * The execution budgets, exported for the reason `ACTION_LIMIT_*` above was:
 * PHASE 3B-II ADDS A SECOND TRANSPORT INTO EXECUTION.
 *
 * Runs used to arrive only over HTTP, where `express-rate-limit` counts them.
 * They now also arrive as `run:submit` over a socket, which never touches
 * Express middleware — so left alone, the socket path would have been a bypass
 * of the execute limit exactly as it would have been of the action limit, and
 * this comment block would have gone on describing twenty runs a minute while a
 * student using sockets had no execution budget at all.
 *
 * The NUMBERS ARE UNCHANGED. They are only being named. Twenty per participant
 * and three hundred per session are the phase-3a figures with the phase-3a
 * arguments (below); moving them out of the limiter literals is what lets
 * `realtime/limits.ts` consume the same values rather than a second copy, and
 * what lets a test drive both transports to the same threshold.
 *
 * Note what this is NOT. It is not the concurrency cap. These bound how often a
 * person may ASK for a run; `MAX_CONCURRENT_JOBS` bounds how many runs exist at
 * once, which is a different question with a different answer — a class can sit
 * comfortably inside every budget here and still ask for sixty simultaneous
 * jobs. The rate limit is fairness and abuse resistance; the queue is the
 * resource ceiling. Neither substitutes for the other.
 */
export const EXECUTE_LIMIT_WINDOW_MS = MINUTE
export const EXECUTE_LIMIT_PER_PARTICIPANT = 20
export const EXECUTE_LIMIT_PER_SESSION = 300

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
  windowMs: ACTION_LIMIT_WINDOW_MS,
  limit: ACTION_LIMIT_PER_PARTICIPANT,
  keyGenerator: participantKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: limitResponse('Too many edits. Slow down for a moment.'),
})

export const sessionActionRateLimit = rateLimit({
  windowMs: ACTION_LIMIT_WINDOW_MS,
  limit: ACTION_LIMIT_PER_SESSION,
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
  windowMs: EXECUTE_LIMIT_WINDOW_MS,
  limit: EXECUTE_LIMIT_PER_PARTICIPANT,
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
  windowMs: EXECUTE_LIMIT_WINDOW_MS,
  limit: EXECUTE_LIMIT_PER_SESSION,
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
