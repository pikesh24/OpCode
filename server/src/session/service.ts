import { config } from '../config.js'
import type { LanguageId } from '../execution/languages.js'
import { generateJoinCode } from './codes.js'
import { publishSessionEvent } from './events.js'
import { sessionStore } from './index.js'
import {
  applyDocAction,
  emptyDoc,
  forkDoc,
  type DocAction,
  type DocRejection,
  type NotebookDoc,
} from './notebook.js'
import type { ActionInput } from './schema.js'
import type { Participant, Session } from './store.js'
import { hashToken, issueToken, newId } from './tokens.js'

/**
 * Every authorization decision in the application lives in this file.
 *
 * That is the point of it. Phase 3b adds a socket handler per action, and if
 * "may this participant do this" were decided in the route layer, each of those
 * handlers would have to re-derive it and one of them eventually would not.
 * Instead the transport — HTTP now, Socket.IO next — is responsible for
 * exactly two things: getting a bearer token out of the request, and turning
 * a returned failure into a status code. Everything between is here.
 */

/**
 * Seats per session.
 *
 * A classroom bound first, but also the cap on how many tokens one session can
 * be made to mint — which is what stops the per-participant rate limit from
 * being trivially multiplied by joining repeatedly. See `middleware/rateLimit`.
 */
export const MAX_PARTICIPANTS = 60

/** How stale `updatedAt` may get before an authenticated read refreshes it. */
const ACTIVITY_WRITE_THROTTLE_MS = 60_000

function expiryFor(createdAt: number, updatedAt: number): number {
  return Math.min(
    updatedAt + config.SESSION_IDLE_TTL_MS,
    createdAt + config.SESSION_MAX_LIFETIME_MS,
  )
}

/* ────────────────────────────────────────────────────────────────────────────
 * Serialised read-modify-write
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Per-session write serialisation.
 *
 * `SessionStore` hands out copies, so mutating a session is read, modify,
 * write-the-whole-thing. That sequence has a lost-update race, and the lost
 * update here is not benign: a student's request holds a copy of the ENTIRE
 * session, including the teacher's canonical notebook. If a student's write
 * lands after the teacher's, the student's stale copy of `notebook` is written
 * back and the teacher's edit is silently rolled back — a student overwriting
 * the canonical document, which is the exact thing this phase exists to
 * prevent, arrived at without any authorization check being wrong.
 *
 * On the current in-memory store the window happens to be closed: there is no
 * `await` between the read and the write, so a handler runs to completion in
 * one microtask turn. That is an accident of the implementation, not a
 * property of the design — it would be reopened by adding a single `await` to
 * this function (an audit log, a metric) and it does not exist at all once the
 * store is Redis and every call is a real round-trip.
 *
 * So the ordering is made explicit rather than inherited from the runtime.
 * Every mutation of a given session queues behind the previous one. On Redis
 * this becomes a `WATCH`/`MULTI` compare-and-set or a Lua script; the shape of
 * the call site does not change.
 */
const writeChains = new Map<string, Promise<unknown>>()

function serialise<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(sessionId) ?? Promise.resolve()

  // `then(work, work)` rather than `then(work)`: a rejected predecessor must
  // not cancel its successor. One failed request does not get to wedge every
  // later write to the same session.
  const result = previous.then(work, work)

  // The chain tracks completion, never failure — an unhandled rejection stored
  // here would surface as an unhandled promise rejection on the next join.
  const tail = result.then(
    () => undefined,
    () => undefined,
  )
  writeChains.set(sessionId, tail)

  void tail.then(() => {
    // Only the last writer clears the entry, so a queue still forming is not
    // dropped underneath the requests waiting in it.
    if (writeChains.get(sessionId) === tail) writeChains.delete(sessionId)
  })

  return result
}

/* ────────────────────────────────────────────────────────────────────────────
 * Expiry
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * The session, or null if it does not exist OR has expired.
 *
 * Expiry is checked HERE, on every read, and not left to the sweeper. A
 * sweeper runs on an interval, so between the moment a session expires and the
 * moment it is reaped there is a window — a whole minute, by default — in which
 * a stale session is still sitting in the store. Anything that trusted the
 * sweeper alone would serve that session, which turns the idle timeout from a
 * guarantee into a suggestion. THIS FUNCTION IS WHAT MAKES EXPIRY TRUE, and
 * `session-expiry.test.ts` proves it by never running the sweeper at all.
 *
 * ── DETECTION ONLY. It used to reclaim, and that was the bug ───────────────
 * This previously called `reap` on the way out, which looked like tidiness and
 * was the root of three separate defects — because `getLiveSession` is reached
 * from `authenticate` (every handshake and every HTTP request) and from the
 * socket read paths, none of which hold the per-session write lock. So the
 * majority of reclamations happened OUTSIDE the lock:
 *
 *   - A `session/ended` announcement could not be published from `reap`
 *     without putting publication outside the critical section on most paths,
 *     breaking the property that publication order IS commit order by
 *     construction rather than by however the runtime scheduled continuations.
 *     So expiry announced nothing, and an expired session's sockets stayed
 *     connected, in their rooms, in the presence map — a client sitting on a
 *     frozen notebook believing it was still in a lesson.
 *   - Two readers could reap the same session concurrently, and `reap` was not
 *     idempotent (see `releaseJoinCode`).
 *   - Wrapping `reap` in `serialise` was not available as a fix: three of its
 *     callers are already inside the chain for that key, and a nested
 *     acquisition deadlocks.
 *
 * Detection and reclamation are therefore split. This function decides whether
 * a session is alive — the actual guarantee, unchanged — and reclamation
 * belongs to the sweeper alone, where it can hold the lock. The cost is that an
 * expired session occupies memory until the next sweep, at most one minute,
 * which is already what the sweeper's existence concedes.
 */
async function getLiveSession(id: string): Promise<Session | null> {
  const session = await sessionStore.get(id)
  if (!session) return null
  if (Date.now() >= session.expiresAt) return null
  return session
}

/**
 * Removes a session and everything indexed against it.
 *
 * MUST BE CALLED INSIDE `serialise` FOR THIS SESSION. Both remaining callers —
 * `endSession` and the sweeper — are, and that is what makes the announcement
 * beside each call site ordered against every other write to the same session.
 * Deliberately not wrapped in `serialise` here: both callers already hold the
 * chain for this key, and re-entering it would deadlock.
 *
 * `releaseJoinCode` is passed the session id so the release is conditional. A
 * reap that somehow ran twice can no longer delete a code that a different
 * classroom has claimed in between.
 */
async function reap(session: Session): Promise<void> {
  await sessionStore.delete(session.id)
  await sessionStore.releaseJoinCode(session.joinCode, session.id)
  await sessionStore.dropTokensForSession(session.id)
}

/**
 * THE ONLY PLACE A SESSION IS RECLAIMED. Returns how many it removed.
 *
 * Uses `list()`, which the store contract flags as a keyspace scan on Redis —
 * allowed here precisely because this is a background job and not a path a
 * student hits. A Redis implementation would delete this function outright in
 * favour of native key TTLs, which is the better answer and is unavailable to a
 * Map.
 *
 * ── Three things this does that the previous version did not ───────────────
 *
 * 1. IT TAKES THE LOCK. The old version deleted with no lock at all, while
 *    `applyAction` might be mid-critical-section holding a copy of the whole
 *    session. If the delete landed between that read and its write-back,
 *    `sessionStore.set` RESURRECTED the expired session — with its join code
 *    already released. Same class as the lost update this file's `serialise`
 *    exists to prevent, arrived at from the sweeper side, and it predates the
 *    real-time transport entirely.
 *
 * 2. IT RE-CHECKS `expiresAt` INSIDE THE LOCK. `list()` produced a copy taken
 *    before this queued, and a session can be touched back to life while this
 *    waits its turn. Reaping on the strength of the stale copy would delete a
 *    classroom somebody had just spoken in.
 *
 * 3. IT ANNOUNCES. `session/ended` is published here, inside the critical
 *    section, immediately after the store write — the same position
 *    `applyAction` and `endSession` publish from, for the same reason. This is
 *    what finally makes expiry drop sockets: the subscriber in `realtime/`
 *    disconnects the room and clears presence, so an expired session no longer
 *    leaves clients attached to a classroom that no longer exists.
 *
 * The captured `now` is used for the re-check rather than a fresh reading, so a
 * sweep is a decision about one instant. A session that expires midway through
 * a long sweep is left for the next one, which is a minute away and already the
 * guarantee this function operates under.
 *
 * One session per lock acquisition, sequentially rather than in parallel: these
 * are independent keys, but a background job has no deadline, and contending
 * for every session's write chain at once would put the sweeper in front of
 * live traffic.
 */
export async function sweepExpiredSessions(now = Date.now()): Promise<number> {
  const candidates = await sessionStore.list()
  let removed = 0

  for (const candidate of candidates) {
    const reaped = await serialise(candidate.id, async () => {
      // Re-read inside the lock. `candidate` is a copy from before this queued.
      const session = await sessionStore.get(candidate.id)
      if (!session) return false
      if (now < session.expiresAt) return false

      await reap(session)
      publishSessionEvent({ type: 'session/ended', sessionId: session.id })
      return true
    })

    if (reaped) removed += 1
  }

  return removed
}

export function startSessionSweeper(): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sweepExpiredSessions().catch((err: unknown) => {
      console.error('[sessions] sweep failed:', err)
    })
  }, config.SESSION_SWEEP_INTERVAL_MS)

  // Must not hold the process open — a server whose only remaining work is its
  // own cleanup timer should be allowed to exit.
  timer.unref()
  return timer
}

/* ────────────────────────────────────────────────────────────────────────────
 * Creation and joining
 * ────────────────────────────────────────────────────────────────────────── */

export interface Credential {
  /** Returned to the client exactly once. Never stored, never logged. */
  token: string
  participant: Participant
}

export interface CreatedSession extends Credential {
  session: Session
}

function newParticipant(role: Participant['role'], displayName: string, now: number) {
  const { token, tokenHash } = issueToken()
  const participant: Participant = {
    id: newId(),
    // Set from the argument this function is CALLED with, which is a literal at
    // both call sites below — never from anything that came off the wire.
    role,
    displayName,
    tokenHash,
    joinedAt: now,
    lastSeenAt: now,
  }
  return { token, participant }
}

/**
 * Creates a session and makes the caller its owner.
 *
 * This is the only place `ownerId` is ever written. There is no route, action
 * or payload that can change it afterwards, so "who owns this session" is
 * decided once, by the server, at the only moment when there is no prior
 * authority to check against.
 */
export async function createSession(input: {
  displayName: string
  language: LanguageId
}): Promise<CreatedSession> {
  const now = Date.now()
  const { token, participant } = newParticipant('teacher', input.displayName, now)

  const id = newId()
  const joinCode = await claimFreshJoinCode(id)

  const session: Session = {
    id,
    joinCode,
    language: input.language,
    ownerId: participant.id,
    notebook: emptyDoc(),
    participants: { [participant.id]: participant },
    workspaces: {},
    createdAt: now,
    updatedAt: now,
    expiresAt: expiryFor(now, now),
  }

  await sessionStore.set(session)
  await sessionStore.putToken(participant.tokenHash, {
    sessionId: session.id,
    participantId: participant.id,
  })

  return { session, token, participant }
}

/**
 * Retries on collision rather than trusting 30^8 to be big enough.
 *
 * The birthday bound is not the danger — a duplicate is astronomically
 * unlikely with only thousands of live codes — but "astronomically unlikely"
 * and "cannot happen" are different, and the failure mode of the difference is
 * one teacher's students being routed into another teacher's classroom. Four
 * attempts costs nothing and turns an improbable silent misrouting into an
 * impossible one.
 */
async function claimFreshJoinCode(sessionId: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateJoinCode()
    if (await sessionStore.claimJoinCode(code, sessionId)) return code
  }
  // Five collisions in a row means the keyspace is somehow exhausted or the
  // store is misbehaving. Refusing is correct; silently reusing a code is not.
  throw new Error('Could not allocate a unique join code')
}

/**
 * Why a join did not happen.
 *
 * `detail` is for the SERVER LOG ONLY and is never serialised into a response.
 * Every one of these becomes the same opaque failure to the client, because the
 * differences between them are exactly the facts an attacker wants: "expired"
 * confirms that a code was real, "full" confirms a session exists and is
 * popular. Keeping the real reason around for operators, in a field that no
 * route reads, is what lets the outside view be uniform without making the
 * inside undebuggable.
 */
export interface JoinFailure {
  ok: false
  detail: 'unknown-code' | 'expired' | 'full'
}

export type JoinResult = ({ ok: true } & CreatedSession) | JoinFailure

export async function joinSession(input: {
  joinCode: string
  displayName: string
}): Promise<JoinResult> {
  const sessionId = await sessionStore.resolveJoinCode(input.joinCode)
  if (!sessionId) return { ok: false, detail: 'unknown-code' }

  return serialise(sessionId, async (): Promise<JoinResult> => {
    const session = await getLiveSession(sessionId)
    if (!session) return { ok: false, detail: 'expired' }

    if (Object.keys(session.participants).length >= MAX_PARTICIPANTS) {
      return { ok: false, detail: 'full' }
    }

    const now = Date.now()
    const { token, participant } = newParticipant('student', input.displayName, now)

    session.participants[participant.id] = participant
    // The private fork. Taken from the teacher's canonical notebook AS IT IS
    // NOW, which is what makes late joiners start from the current lesson
    // rather than an empty page.
    session.workspaces[participant.id] = forkDoc(session.notebook)
    session.updatedAt = now
    session.expiresAt = expiryFor(session.createdAt, now)

    await sessionStore.set(session)
    await sessionStore.putToken(participant.tokenHash, {
      sessionId: session.id,
      participantId: participant.id,
    })

    // Announced from INSIDE the lock, after the write. See `applyAction` for
    // why the position matters rather than merely being tidy.
    publishSessionEvent({ type: 'roster/changed', sessionId: session.id })

    return { ok: true, session, token, participant }
  })
}

/* ────────────────────────────────────────────────────────────────────────────
 * Authentication
 * ────────────────────────────────────────────────────────────────────────── */

export interface Authenticated {
  session: Session
  participant: Participant
}

/**
 * Turns a bearer token plus the session id from the URL into an identity.
 *
 * Returns null for every failure, with no distinction between them, and the
 * set of failures it flattens is deliberate:
 *
 *   - no such token
 *   - a valid token for a DIFFERENT session than the URL names
 *   - a valid token whose session has expired or been deleted
 *   - a valid token whose participant is no longer in the session
 *
 * The second is the interesting one. A participant of session A asking about
 * session B must not be able to tell whether B exists — otherwise any student
 * with a legitimate token becomes an oracle for enumerating session ids. So the
 * check is made against the TOKEN's session id and short-circuits before the
 * URL's session is ever looked up: the answer cannot depend on whether B is
 * real, because B is never fetched.
 *
 * Note also that `role` is read from the participant record inside the session,
 * never from the token index. The token answers "who", and only the session
 * answers "what may they do".
 */
export async function authenticate(
  rawToken: string | null,
  urlSessionId: string,
): Promise<Authenticated | null> {
  if (!rawToken) return null

  const ref = await sessionStore.resolveToken(hashToken(rawToken))
  if (!ref) return null
  if (ref.sessionId !== urlSessionId) return null

  const session = await getLiveSession(ref.sessionId)
  if (!session) return null

  const participant = session.participants[ref.participantId]
  if (!participant) return null

  return { session, participant }
}

/** True when this participant owns this session. The only ownership test. */
export function isOwner(session: Session, participant: Participant): boolean {
  return participant.id === session.ownerId
}

/**
 * Keeps the idle clock honest without a store write per request.
 *
 * Reads have to count as activity — a class watching the teacher work is not
 * idle — but writing `updatedAt` on every authenticated request would put a
 * serialised write in front of every read. Throttling to once a minute makes
 * the idle timeout accurate to within a minute, against a default TTL of four
 * hours.
 */
export async function touchSession(sessionId: string): Promise<void> {
  await serialise(sessionId, async () => {
    const session = await sessionStore.get(sessionId)
    if (!session) return

    const now = Date.now()
    if (now - session.updatedAt < ACTIVITY_WRITE_THROTTLE_MS) return

    session.updatedAt = now
    session.expiresAt = expiryFor(session.createdAt, now)
    await sessionStore.set(session)
  })
}

/* ────────────────────────────────────────────────────────────────────────────
 * Reads
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * The document this participant owns.
 *
 * TAKES NO IDENTIFIER. Which document comes back is a function of the
 * authenticated participant and nothing else, so there is no parameter for a
 * caller to tamper with — the whole class of "change the id in the request and
 * read someone else's work" is not defended against here, it is unrepresentable.
 *
 * The teacher's document is the canonical notebook itself; a student's is their
 * private fork.
 */
export function ownDocument(
  session: Session,
  participant: Participant,
): NotebookDoc {
  if (isOwner(session, participant)) return session.notebook

  const workspace = session.workspaces[participant.id]
  if (!workspace) {
    // Every non-owner gets a fork at join time, so this is unreachable unless
    // the two have drifted apart. Throwing beats inventing an empty document,
    // which would silently present a student with a blank page and accept
    // edits into it.
    throw new Error(`Participant ${participant.id} has no workspace`)
  }
  return workspace
}

/**
 * Everything this participant needs to catch up, in ONE read.
 *
 * ── Why one call and not two ───────────────────────────────────────────────
 * This replaced separate own-document and canonical readers, and the merge is
 * a rate-limiting fix rather than tidiness. Every reconnection resynced twice,
 * so a flapping laptop spent two units of a per-minute budget per reconnect and
 * reached the ceiling during ordinary churn. Halving the natural rate is the
 * cheapest way to move an honest client away from a limit meant for scripts.
 *
 * It also means both documents come from ONE `getLiveSession`, so a client can
 * never be handed a fork and a canonical notebook read a moment apart.
 *
 * ── Why a socket re-reads at all ───────────────────────────────────────────
 * A socket resolved its participant once, at handshake, and may be hours into a
 * lesson by the time it asks. Serving documents out of the session object
 * captured then would hand back the classroom as it was when someone opened
 * their laptop. So this re-reads, exactly as `applyAction` re-reads inside its
 * lock, and reaches the participant's document through the same `ownDocument` —
 * which still takes no identifier, so there is still nothing here to point at
 * someone else's work.
 */
export interface SessionSnapshot {
  /** This participant's own document — their fork, or the canonical notebook. */
  doc: NotebookDoc
  /**
   * The teacher's live notebook, for everyone who is not the teacher.
   *
   * NULL FOR THE OWNER, because their `doc` above IS the canonical notebook and
   * sending it twice would be a second copy of the same document that a client
   * then has to know to ignore.
   *
   * NEW IN PHASE 3B for everyone else, and worth stating as a disclosure rather
   * than slipping in as plumbing: in 3a a student received a frozen copy of the
   * teacher's notebook at join time and never saw it again. Now they can read
   * it live. That is the feature, and it is the one place this phase widens what
   * a student may see. The gate is session membership — the same fact
   * `authenticate` establishes, re-tested here against the freshly-read session.
   * No student's fork is reachable through this in either direction.
   */
  canonical: NotebookDoc | null
  language: LanguageId
}

export async function sessionSnapshot(
  sessionId: string,
  participantId: string,
): Promise<SessionSnapshot | null> {
  const session = await getLiveSession(sessionId)
  if (!session) return null

  const participant = session.participants[participantId]
  if (!participant) return null

  const owner = isOwner(session, participant)
  return {
    doc: ownDocument(session, participant),
    canonical: owner ? null : session.notebook,
    language: session.language,
  }
}

/**
 * The roster, re-read for a participant already known to own the session.
 *
 * Takes no acting participant because ownership was decided by the caller — on
 * HTTP by `isOwner` in the route, on sockets by owner-room membership, which is
 * itself `isOwner` evaluated at handshake against a field that cannot change.
 * See `rosterFor` for what it deliberately never contains.
 */
export async function rosterSnapshot(sessionId: string): Promise<
  ReturnType<typeof rosterFor> | null
> {
  const session = await getLiveSession(sessionId)
  return session ? rosterFor(session) : null
}

/**
 * A student's fork, read by the teacher.
 *
 * The one route in the system that accepts a participant id, and therefore the
 * one place an IDOR could exist. `isOwner` is checked by the caller before this
 * runs; the signature demands the acting participant precisely so that calling
 * it without one is not something you can do by forgetting.
 */
export function studentDocument(
  session: Session,
  actor: Participant,
  targetParticipantId: string,
): NotebookDoc | null {
  if (!isOwner(session, actor)) return null
  return session.workspaces[targetParticipantId] ?? null
}

/** What a participant is told about themselves and their session. */
export interface SessionView {
  sessionId: string
  /** Only ever sent to the owner — see the route. */
  joinCode?: string
  language: LanguageId
  role: Participant['role']
  participantId: string
  displayName: string
  expiresAt: number
}

export function viewFor(session: Session, participant: Participant): SessionView {
  const owner = isOwner(session, participant)
  return {
    sessionId: session.id,
    // A student holding the join code is not itself a breach — they used one to
    // get in — but re-sending it on every response turns one leaked screenshot
    // of a student's DevTools into a durable invitation. It is the teacher's to
    // share, so it goes only to the teacher.
    ...(owner ? { joinCode: session.joinCode } : {}),
    language: session.language,
    role: participant.role,
    participantId: participant.id,
    displayName: participant.displayName,
    expiresAt: session.expiresAt,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * The write path
 * ────────────────────────────────────────────────────────────────────────── */

export type ActionRejection = DocRejection | 'FORBIDDEN' | 'SESSION_GONE'

export type ActionResult =
  | { ok: true; doc: NotebookDoc; language: LanguageId }
  | { ok: false; reason: ActionRejection }

/**
 * THE CHOKEPOINT. Every mutation of every document goes through this function.
 *
 * It is deliberately transport-agnostic: it takes an identity and an action and
 * returns a result, with no request, no response and no socket in its
 * signature. Phase 3b's socket handlers call this exact function, so the
 * authorization written and attacked here is the authorization that runs then —
 * rather than a second implementation that has to be kept in agreement with
 * this one.
 *
 * Two rules, and they are the whole authorization model:
 *
 *  1. WHICH DOCUMENT is derived from the identity, never from the action. A
 *     student's action can only ever reach that student's fork, because
 *     `ownDocument` takes no identifier and the action type has nowhere to put
 *     one. This is what makes shared cell ids safe: every fork is a copy of the
 *     teacher's notebook and therefore contains the same cell ids, so a cell id
 *     is public knowledge — it selects WITHIN a document that has already been
 *     decided, and it cannot select the document.
 *
 *  2. SESSION-LEVEL ACTIONS REQUIRE OWNERSHIP. The language is a property of
 *     the session, shared by everyone in it, so changing it is the teacher's.
 *     The check is against `session.ownerId`, which was written at creation and
 *     is not writable by anything.
 */
export async function applyAction(
  sessionId: string,
  participantId: string,
  action: ActionInput,
  /**
   * An opaque correlation token from the caller, echoed on the broadcast this
   * mutation produces. Optional because HTTP has nothing to correlate; the
   * socket transport passes the client's action id so the tab that sent it can
   * tell its own echo apart from a sibling tab's.
   *
   * NOTHING IS DECIDED FROM IT. It is not looked up, compared or trusted — it
   * travels from one client, through here, back to that client's own
   * connections and nowhere else.
   */
  actionId: string | null = null,
): Promise<ActionResult> {
  return serialise(sessionId, async (): Promise<ActionResult> => {
    // Re-read inside the lock. The session handed to the route by the auth
    // middleware is a copy taken before this request queued, and acting on it
    // would write back a view of the world from before whoever went first.
    const session = await getLiveSession(sessionId)
    if (!session) return { ok: false, reason: 'SESSION_GONE' }

    const participant = session.participants[participantId]
    if (!participant) return { ok: false, reason: 'FORBIDDEN' }

    const now = Date.now()

    if (action.type === 'session/setLanguage') {
      if (!isOwner(session, participant)) {
        return { ok: false, reason: 'FORBIDDEN' }
      }
      session.language = action.language
      session.updatedAt = now
      session.expiresAt = expiryFor(session.createdAt, now)
      await sessionStore.set(session)

      // No `rev`, because no document moved. The payload is the language
      // itself rather than a delta, which makes a lost one self-healing: the
      // next snapshot carries the current value and a client that missed the
      // announcement is corrected without anything having to detect that it
      // was missed.
      publishSessionEvent({
        type: 'session/language',
        sessionId: session.id,
        language: session.language,
      })

      return { ok: true, doc: ownDocument(session, participant), language: session.language }
    }

    const owner = isOwner(session, participant)
    const target = ownDocument(session, participant)

    const result = applyDocAction(target, action satisfies DocAction)
    if (!result.ok) return result

    // Written back to the one slot this participant owns. A student's branch
    // cannot name `session.notebook`, and the owner's cannot name a workspace.
    if (owner) session.notebook = result.doc
    else session.workspaces[participant.id] = result.doc

    session.updatedAt = now
    session.expiresAt = expiryFor(session.createdAt, now)
    await sessionStore.set(session)

    /**
     * ANNOUNCED FROM INSIDE THE LOCK, and the position is the point.
     *
     * Published here, publication order is commit order by construction: the
     * next writer for this session cannot begin until this function returns, so
     * no second announcement can overtake this one. Published by the CALLER
     * instead — after the returned promise resolves — ordering would be
     * inherited from however the runtime happens to schedule the continuations,
     * which is the same mistake `serialise` exists to stop making. A client
     * that receives two changes in the wrong order sees a document the server
     * never had.
     *
     * `rev` comes from `result.doc`, which was produced from the session
     * re-read inside this lock, so two concurrent writes cannot mint the same
     * number.
     */
    publishSessionEvent({
      type: 'doc/changed',
      sessionId: session.id,
      participantId: participant.id,
      canonical: owner,
      rev: result.doc.rev,
      action,
      actionId,
    })

    return { ok: true, doc: result.doc, language: session.language }
  })
}

/**
 * Ends a session early. Owner only.
 *
 * Returns false rather than throwing for a non-owner, so the route decides the
 * status code and this stays free of transport concerns.
 */
export async function endSession(
  sessionId: string,
  participantId: string,
): Promise<boolean> {
  return serialise(sessionId, async () => {
    const session = await getLiveSession(sessionId)
    if (!session) return false
    if (session.ownerId !== participantId) return false

    await reap(session)
    // Everyone finds out now rather than on their next request. This is the
    // only announcement made after a DELETE rather than a write, and it is
    // still inside the lock, so nothing can commit into a session that has
    // already been reported gone.
    publishSessionEvent({ type: 'session/ended', sessionId: session.id })
    return true
  })
}

/** The teacher's roster. Never includes a token hash. */
export function rosterFor(session: Session): {
  participantId: string
  displayName: string
  role: Participant['role']
  joinedAt: number
}[] {
  return Object.values(session.participants).map((p) => ({
    participantId: p.id,
    displayName: p.displayName,
    role: p.role,
    joinedAt: p.joinedAt,
  }))
}
