import type { LanguageId } from '../execution/languages.js'
import type { NotebookDoc } from './notebook.js'

/**
 * What someone is allowed to do, decided by the server and stored here.
 *
 * This type exists on the server and NOWHERE in any request schema. Every
 * payload schema is `.strict()`, so a body carrying `role` is rejected with a
 * 400 rather than ignored — which turns "never read role from the client" from
 * a rule someone has to remember into something the parser enforces.
 */
export type Role = 'teacher' | 'student'

export interface Participant {
  id: string
  /** Server-assigned at creation/join. Never sourced from a request. */
  role: Role
  displayName: string
  /**
   * SHA-256 of the bearer token this participant was issued, hex encoded.
   *
   * The token itself is never stored. A dump of this store — a Redis snapshot,
   * a heap dump, a log line that printed a session — therefore yields nothing
   * that can be replayed as a credential.
   *
   * SHA-256 rather than bcrypt/argon2 on purpose. Those exist to slow down
   * dictionary attacks on LOW-ENTROPY human passwords. This is 256 bits from a
   * CSPRNG: there is no dictionary, and a preimage search is not a thing that
   * finishes. Paying a KDF's cost per request would buy nothing and would put a
   * deliberate delay on the hot path of every authenticated request.
   */
  tokenHash: string
  joinedAt: number
  lastSeenAt: number
}

/**
 * A live classroom session.
 *
 * Everything here is plain JSON-shaped data — Records rather than Maps, epoch
 * millis rather than Dates — for the reason spelled out in `SessionStore`
 * below. A Map here would work perfectly in memory and arrive from Redis as an
 * empty object.
 */
export interface Session {
  id: string
  /**
   * The code students type. Separate from `id` on purpose: `id` appears in
   * URLs, logs and error reports, and if it doubled as the join code then every
   * place an id leaks would be a place the classroom's door key leaks.
   */
  joinCode: string
  language: LanguageId

  /**
   * THE OWNERSHIP RECORD. Written once, at creation, from the participant the
   * server itself minted for the creator. Every privileged operation compares
   * the acting participant against this field; nothing re-derives ownership
   * from a request, and nothing else in this object can grant it.
   */
  ownerId: string

  /** The teacher's canonical notebook. Student edits never reach it. */
  notebook: NotebookDoc

  participants: Record<string, Participant>

  /**
   * Private forks, keyed by participant id. The teacher has no entry — their
   * document is `notebook` above.
   *
   * Keyed rather than nested inside `Participant` so that "read my workspace"
   * is one lookup by a key the caller never supplies, and so a teacher reading
   * a student's work is a distinct, separately-authorized code path instead of
   * a field that happens to be in scope.
   */
  workspaces: Record<string, NotebookDoc>

  /** Epoch millis. Plain numbers, not Date objects — see the note below. */
  createdAt: number
  /** Last activity. This is the clock the idle timeout runs on. */
  updatedAt: number
  /**
   * When this session stops existing, precomputed as
   * `min(updatedAt + idleTtl, createdAt + maxLifetime)`.
   *
   * Stored rather than computed at read time so that expiry is a property of
   * the session itself. On Redis this is what a native key TTL is set from; in
   * memory it is what both the lazy read check and the sweeper compare against,
   * so the two can never disagree about whether a session is alive.
   */
  expiresAt: number
}

/**
 * What a bearer token resolves to.
 *
 * Note what is NOT here: the role. Role lives on the `Participant` inside the
 * `Session` and is read from there on every request. Caching it alongside the
 * token would create a second copy of an authorization fact, and two copies of
 * an authorization fact is a drift bug waiting for the first feature that
 * changes one of them.
 */
export interface TokenRef {
  sessionId: string
  participantId: string
}

/**
 * The one way anything reaches session state.
 *
 * This exists because it is the single thing that blocks running more than one
 * server instance. Execution scales by adding Piston instances behind the
 * server; the server itself cannot be scaled the same way while a session lives
 * in one process's memory, because a second instance has its own memory and a
 * student routed to it gets told their session does not exist. The fix is a
 * shared store (Redis). This interface is what makes that fix a one-file change
 * instead of a rewrite.
 *
 * Three properties are load-bearing, and all three exist to make the in-memory
 * implementation behave like a remote one rather than merely satisfy the types:
 *
 *  1. EVERY METHOD IS ASYNC, even though a Map needs none of it. Redis is a
 *     socket round-trip. If these returned values directly, swapping the
 *     implementation would change every signature and force every caller that
 *     touches a session to become async — which is exactly the sweeping change
 *     this interface is here to prevent.
 *
 *  2. NOTHING HANDS OUT A LIVE REFERENCE. A Map returns the stored object
 *     itself, so a caller can mutate a session and have it "persist" without
 *     ever calling `set`. Redis returns a fresh deserialised copy, so the same
 *     code silently loses the write. The in-memory implementation therefore
 *     copies on the way in and on the way out, so the shortcut is broken from
 *     day one, while it is cheap to find.
 *
 *  3. SESSIONS MUST BE PLAIN JSON-SHAPED DATA. Redis stores bytes; anything
 *     that does not survive serialise/deserialise (a Date, a Map, a Set, a
 *     socket handle, a class instance) works in memory and breaks after the
 *     swap.
 *
 * Phase 3a adds two SECONDARY INDEXES to this interface. Both could have been
 * implemented as a scan over `list()`, and both would then have been an O(n)
 * sweep of the whole keyspace on a request path a student hits on every single
 * call — cheap on a Map, a `SCAN` on Redis. An index that only exists in the
 * memory implementation is not an index; it has to be in the contract, so that
 * the Redis version is obliged to provide the same thing (a second key, not a
 * scan).
 *
 * Still not included, and deliberately: pub-sub between instances, and atomic
 * read-modify-write of a whole session. The second is a real gap once there is
 * more than one instance — see the note in `service.ts`.
 */
export interface SessionStore {
  /** The session, or null if this store has never heard of it. */
  get(id: string): Promise<Session | null>

  /**
   * Creates or replaces. Takes the whole session rather than `(id, session)`
   * because the id is already on it, and two sources for one value is a bug
   * waiting to be written.
   */
  set(session: Session): Promise<void>

  /** True if a session was actually removed, false if there was nothing there. */
  delete(id: string): Promise<boolean>

  /**
   * Every session, in no guaranteed order.
   *
   * Cheap on a Map and NOT cheap on Redis, where it is a SCAN across the
   * keyspace. Fine for an admin or debug view, and for the background sweeper;
   * do not put it on a path a student hits. (A Redis implementation would drop
   * the sweeper entirely in favour of native key TTLs.)
   */
  list(): Promise<Session[]>

  /**
   * Claims a join code for a session, ATOMICALLY. Returns false if the code was
   * already taken, without disturbing the existing claim.
   *
   * Set-if-absent rather than a `has` followed by a `set`, because that pair is
   * a race: two teachers creating sessions in the same tick can both observe
   * "free" and both write, and the second silently steals the first's code —
   * sending that teacher's students into a stranger's classroom. Impossible on
   * one Node thread today, entirely possible across two instances, and this is
   * the signature that lets Redis express it as a single `SET NX`.
   */
  claimJoinCode(code: string, sessionId: string): Promise<boolean>

  /** The session id this code opens, or null. Never a scan. */
  resolveJoinCode(code: string): Promise<string | null>

  /**
   * Puts a code back in circulation, but ONLY if it still belongs to this
   * session. True if it was actually released.
   *
   * THE `sessionId` ARGUMENT IS THE GUARD, and it is not defensive tidiness.
   * The previous signature deleted unconditionally, so a second reap of the
   * same session deleted whatever claim sat under that code AT THAT MOMENT —
   * including one a DIFFERENT classroom had claimed in between. That is exactly
   * the "one teacher's students routed into a stranger's classroom" failure
   * `claimJoinCode` above is written to prevent, approached from the release
   * side, which was never guarded.
   *
   * Reclamation is now the sweeper's alone and runs inside the per-session
   * write lock, so a double reap should be unreachable by construction. This
   * guard is what makes that a property of the STORE rather than a property of
   * one caller happening to be careful — and it is the shape Redis needs
   * anyway, where an unguarded DEL is a lost race rather than a theoretical
   * one. There it becomes a value-guarded delete: a Lua compare-and-delete,
   * the same compare-and-set `claimJoinCode` gets as `SET NX`.
   */
  releaseJoinCode(code: string, sessionId: string): Promise<boolean>

  /** Indexes an issued token by its hash. The token itself never arrives here. */
  putToken(tokenHash: string, ref: TokenRef): Promise<void>

  /** Who this token belongs to, or null. Never a scan. */
  resolveToken(tokenHash: string): Promise<TokenRef | null>

  /**
   * Drops every token issued for a session.
   *
   * Housekeeping, NOT a security boundary — and it is worth being precise about
   * that, because it looks like one. A token that outlives its session resolves
   * to a `TokenRef` whose session no longer exists, and authentication fails on
   * the missing session a moment later. So forgetting to call this leaks memory
   * and grants nothing. Correctness does not depend on it, which is the
   * property to want from a cleanup routine.
   */
  dropTokensForSession(sessionId: string): Promise<void>
}
