import {
  ACTION_LIMIT_PER_PARTICIPANT,
  ACTION_LIMIT_PER_SESSION,
  ACTION_LIMIT_WINDOW_MS,
  EXECUTE_LIMIT_PER_PARTICIPANT,
  EXECUTE_LIMIT_PER_SESSION,
  EXECUTE_LIMIT_WINDOW_MS,
  RESYNC_LIMIT_PER_PARTICIPANT,
} from '../middleware/rateLimit.js'

/**
 * The socket transport's action budget.
 *
 * ── Why this file has to exist ─────────────────────────────────────────────
 * `express-rate-limit` is Express middleware. It takes a request and a
 * response, and a socket emit produces neither, so every limiter in
 * `middleware/rateLimit.ts` is simply absent from this path. Without something
 * here, Phase 3b would have REMOVED a Phase 3a control: a student who sent
 * their edits over a socket would have no action budget at all, while the
 * documentation went on describing 240 a minute. A new transport that is a
 * bypass of an existing control is worse than no new transport.
 *
 * ── Why the numbers are imported and not typed out ─────────────────────────
 * Because two copies of a limit do not fail, they drift — and the drift is
 * invisible until somebody thinks to compare two files. This is the same
 * argument `JOIN_FAILURE_LIMIT` makes about the join code's keyspace living in
 * a different file from the rate it is justified against, and it is answered
 * the same way: one named constant, two consumers, and a test that fails when
 * they stop agreeing.
 *
 * ── What this is NOT ───────────────────────────────────────────────────────
 * Not an authorization check. It decides how often, never whether — a refusal
 * here means "slow down", and a refusal for a student attempting a teacher's
 * operation still comes from `applyAction`, unchanged. The two are kept
 * separate so that a rate-limited log line never has to be read as a possible
 * access-control event.
 *
 * A fixed window rather than a sliding one, matching what `express-rate-limit`
 * is configured to do, so the two transports are not merely close but the same
 * shape: a client that would be refused on one is refused on the other.
 */

interface Window {
  count: number
  resetAt: number
}

const windows = new Map<string, Window>()

/**
 * Records one use and reports whether it was within budget.
 *
 * Returns false when the caller is over — the caller decides what a refusal
 * looks like, because this module has no opinion about transports either.
 */
function consume(key: string, limit: number, windowMs: number, now: number): boolean {
  const existing = windows.get(key)

  if (!existing || now >= existing.resetAt) {
    windows.set(key, { count: 1, resetAt: now + windowMs })
    return true
  }

  existing.count += 1
  return existing.count <= limit
}

/**
 * The two tiers a document mutation passes, in the order the HTTP route mounts
 * them: per participant first, then per session.
 *
 * Order matters for the same reason it does on the execute route. The
 * per-participant budget is the one a real person can reach, so it should be
 * the one whose refusal they get, rather than a confusing session-wide message
 * caused by somebody else's traffic.
 *
 * Both tiers are consumed on every attempt, including one the participant tier
 * already refused. That is deliberate and matches `express-rate-limit`'s
 * behaviour: a participant hammering their own limit is still consuming the
 * session's, and letting the second tier go uncounted would mean sixty
 * participants could each sit just under their own ceiling forever while the
 * session ceiling — the actual blast-radius control — never noticed.
 */
export function consumeActionBudget(
  sessionId: string,
  participantId: string,
  now = Date.now(),
): boolean {
  const perParticipant = consume(
    `action:participant:${participantId}`,
    ACTION_LIMIT_PER_PARTICIPANT,
    ACTION_LIMIT_WINDOW_MS,
    now,
  )
  const perSession = consume(
    `action:session:${sessionId}`,
    ACTION_LIMIT_PER_SESSION,
    ACTION_LIMIT_WINDOW_MS,
    now,
  )
  return perParticipant && perSession
}

/**
 * The resync budget, which exists because of an amplification HTTP did not
 * have.
 *
 * A resync answers an EMPTY message with a whole document. See
 * `RESYNC_LIMIT_PER_PARTICIPANT` for the arithmetic; the short version is that
 * the request costs a student nothing and the response costs the server up to
 * several megabytes, and a ratio like that with no ceiling is a denial of
 * service anyone in the classroom can run by accident.
 */
export function consumeResyncBudget(
  participantId: string,
  now = Date.now(),
): boolean {
  return consume(
    `resync:participant:${participantId}`,
    RESYNC_LIMIT_PER_PARTICIPANT,
    ACTION_LIMIT_WINDOW_MS,
    now,
  )
}

/**
 * The execution budget, in the same two tiers and the same order as the execute
 * route mounts them.
 *
 * Phase 3b-ii's whole risk here is that execution acquires a second transport.
 * `run:submit` never reaches `executeParticipantRateLimit`, so without this a
 * student running code over a socket would have had NO execute budget while the
 * HTTP route went on enforcing twenty a minute — a new transport that is a
 * bypass of an existing control, which is the mistake this file was created to
 * stop making the first time.
 *
 * CONSUMED BEFORE QUEUE ADMISSION, on both transports. The ordering is not
 * cosmetic: "you are running too often" and "the class is busy" are different
 * facts about different things, and a student who is genuinely over their own
 * budget should be told that rather than being told the queue is full because
 * their twentieth submission happened to arrive when it was.
 *
 * ── THE SAME NUMBER, BUT NOT THE SAME COUNTER ──────────────────────────────
 * Worth stating plainly, because "both transports enforce the same limit" is
 * true and is easily misread as more than it says. `express-rate-limit` keeps
 * its own store and this file keeps its own Map, so the THRESHOLD is shared
 * (one constant, two consumers, `queue-limits.test.ts` driving both) while the
 * BUDGET is not. A client that deliberately alternates transports gets twenty
 * runs a minute on each: forty in total.
 *
 * The same is already true of the action budget (240 + 240) as of 3b-i. It
 * matters less than it looks for the reason `rateLimit.ts` gives about the
 * per-participant tier generally — it is fairness, not abuse resistance — and
 * because the control that actually bounds resource use is
 * `MAX_CONCURRENT_JOBS`, which is enforced at ONE point that both transports
 * pass through. Rate decides how often someone may ask; the queue decides how
 * much can be happening, and only the second one is a ceiling on the host.
 *
 * Making it one bucket means moving the execute budget out of Express
 * middleware and into the chokepoint both transports already call. That is the
 * right shape and it reaches back into Phase 3a's limiter surface, so it is
 * recorded rather than done.
 */
export function consumeExecuteBudget(
  sessionId: string,
  participantId: string,
  now = Date.now(),
): boolean {
  const perParticipant = consume(
    `execute:participant:${participantId}`,
    EXECUTE_LIMIT_PER_PARTICIPANT,
    EXECUTE_LIMIT_WINDOW_MS,
    now,
  )
  const perSession = consume(
    `execute:session:${sessionId}`,
    EXECUTE_LIMIT_PER_SESSION,
    EXECUTE_LIMIT_WINDOW_MS,
    now,
  )
  return perParticipant && perSession
}

/**
 * Drops windows that have expired.
 *
 * Necessary because keys are minted per participant and per session and are
 * never revisited once someone leaves — without this the map is a slow leak
 * keyed on every participant the process has ever seen. Same shape as the
 * session sweeper: a background job that reclaims memory, never the thing that
 * makes the limit true. A limit whose correctness depended on a sweeper having
 * run would have a window in which it did not apply.
 */
export function sweepLimitWindows(now = Date.now()): number {
  let removed = 0
  for (const [key, window] of windows) {
    if (now >= window.resetAt) {
      windows.delete(key)
      removed += 1
    }
  }
  return removed
}

export function startLimitSweeper(): NodeJS.Timeout {
  const timer = setInterval(() => {
    sweepLimitWindows()
  }, ACTION_LIMIT_WINDOW_MS)
  // Must not hold the process open, for the reason the session sweeper gives.
  timer.unref()
  return timer
}

/** Clears every window. For tests, which must not inherit each other's counts. */
export function resetLimitWindows(): void {
  windows.clear()
}
