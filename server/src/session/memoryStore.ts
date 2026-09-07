import type { Session, SessionStore, TokenRef } from './store.js'

/**
 * Sessions in one process's memory. The intended implementation for phase 3,
 * and the reason `SessionStore` exists — see the contract there, which this
 * follows to the letter precisely so that a Redis implementation can drop in
 * without any caller noticing.
 *
 * Its one real limitation is the obvious one: a second server instance has its
 * own Maps, so a student routed to the wrong instance is told their session
 * does not exist. Correct for a single instance, which is what we run.
 *
 * NOTHING HERE SURVIVES A RESTART. Restarting the server ends every live class:
 * every session, every student's work, and every issued token is gone, and
 * students see their session as simply not existing. That is a documented
 * property of this phase, not an oversight — and it is also why a rotating
 * server secret was not needed for the token scheme.
 */
export class MemorySessionStore implements SessionStore {
  readonly #sessions = new Map<string, Session>()

  /** joinCode -> sessionId. The secondary index `resolveJoinCode` promises. */
  readonly #joinCodes = new Map<string, string>()

  /** sha256(token) -> who. The secondary index `resolveToken` promises. */
  readonly #tokens = new Map<string, TokenRef>()

  /**
   * The copy that keeps this honest.
   *
   * Without it, `get` hands back the stored object and a caller that mutates it
   * has silently written to the store — which works here and quietly does
   * nothing once the store is Redis and `get` returns a fresh copy off the
   * wire. Copying on both sides means the only way to persist a change is to
   * call `set`, which is already true of Redis and is now true here too.
   *
   * `structuredClone` rather than a spread, because a spread is shallow. That
   * mattered in the abstract in phase 2 and is load-bearing now that a Session
   * contains `notebook`, `participants` and `workspaces`: a shallow copy would
   * share every one of those, so a handler mutating a student's workspace would
   * be writing straight into the store — and, worse, a handler mutating what it
   * believed was a private copy of the TEACHER'S notebook would be editing the
   * canonical document. It also throws on anything that will not survive Redis
   * anyway, turning a post-migration mystery into an error at the call site.
   */
  #copy(session: Session): Session {
    return structuredClone(session)
  }

  get(id: string): Promise<Session | null> {
    const session = this.#sessions.get(id)
    return Promise.resolve(session ? this.#copy(session) : null)
  }

  set(session: Session): Promise<void> {
    this.#sessions.set(session.id, this.#copy(session))
    return Promise.resolve()
  }

  delete(id: string): Promise<boolean> {
    return Promise.resolve(this.#sessions.delete(id))
  }

  list(): Promise<Session[]> {
    return Promise.resolve(
      [...this.#sessions.values()].map((session) => this.#copy(session)),
    )
  }

  /**
   * Set-if-absent in one step. A `has` followed by a `set` would be two steps
   * with a gap between them — see the race described on the interface. Node's
   * single thread makes the gap unreachable here, but writing it as a check-
   * then-act would make this the wrong reference for the Redis implementation
   * to copy, and that one really can lose the race.
   */
  claimJoinCode(code: string, sessionId: string): Promise<boolean> {
    if (this.#joinCodes.has(code)) return Promise.resolve(false)
    this.#joinCodes.set(code, sessionId)
    return Promise.resolve(true)
  }

  resolveJoinCode(code: string): Promise<string | null> {
    return Promise.resolve(this.#joinCodes.get(code) ?? null)
  }

  /**
   * Compare-and-delete, in one step, for the same reason `claimJoinCode` is
   * set-if-absent in one step: written as a read followed by a delete, this
   * would be the wrong reference for the Redis implementation to copy, and that
   * one really can lose the race between the two.
   *
   * Returning false rather than throwing when the code belongs to someone else.
   * A release that finds a different owner has done its job — the code is in
   * circulation and is not this session's to reclaim — and the caller is a
   * cleanup path that must not be able to fail a reap.
   */
  releaseJoinCode(code: string, sessionId: string): Promise<boolean> {
    if (this.#joinCodes.get(code) !== sessionId) return Promise.resolve(false)
    this.#joinCodes.delete(code)
    return Promise.resolve(true)
  }

  putToken(tokenHash: string, ref: TokenRef): Promise<void> {
    this.#tokens.set(tokenHash, { ...ref })
    return Promise.resolve()
  }

  resolveToken(tokenHash: string): Promise<TokenRef | null> {
    const ref = this.#tokens.get(tokenHash)
    // Copied out for the same reason sessions are: a caller that mutated this
    // would be rewriting the identity index, which is the one table where a
    // stray write is a privilege change.
    return Promise.resolve(ref ? { ...ref } : null)
  }

  /**
   * Linear over the token index. Acceptable because it runs on the sweeper and
   * on explicit session end, never on a request path — and because, as the
   * interface says, skipping it entirely would leak memory rather than grant
   * access. A Redis implementation would keep a per-session set of hashes (or
   * simply let the token keys carry the same TTL as the session).
   */
  dropTokensForSession(sessionId: string): Promise<void> {
    for (const [hash, ref] of this.#tokens) {
      if (ref.sessionId === sessionId) this.#tokens.delete(hash)
    }
    return Promise.resolve()
  }
}
