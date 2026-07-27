import type { Session, SessionStore } from './store.js'

/**
 * Sessions in one process's memory. The intended implementation for phase 3,
 * and the reason `SessionStore` exists — see the contract there, which this
 * follows to the letter precisely so that a Redis implementation can drop in
 * without any caller noticing.
 *
 * Its one real limitation is the obvious one: a second server instance has its
 * own Map, so a student routed to the wrong instance is told their session does
 * not exist. Correct for a single instance, which is what we run.
 */
export class MemorySessionStore implements SessionStore {
  readonly #sessions = new Map<string, Session>()

  /**
   * The copy that keeps this honest.
   *
   * Without it, `get` hands back the stored object and a caller that mutates it
   * has silently written to the store — which works here and quietly does
   * nothing once the store is Redis and `get` returns a fresh copy off the
   * wire. Copying on both sides means the only way to persist a change is to
   * call `set`, which is already true of Redis and is now true here too.
   *
   * `structuredClone` rather than a spread, because a spread is shallow: it
   * would still share the nested objects phase 3 adds (the cell array), leaving
   * exactly the same trap one level down. It also throws on anything that will
   * not survive Redis anyway — a function, a socket handle — turning a
   * post-migration mystery into an error at the call that caused it.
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
}
