import type { LanguageId } from '../execution/languages.js'

/**
 * A live classroom session.
 *
 * Deliberately minimal: phase 3 owns what a session actually contains (the cell
 * document, who is connected, who is the teacher) and adding those fields is a
 * change to this interface, not to the store around it. What is here is only
 * what is already true — a session has an identity, and `language` is a
 * property of the session rather than of a cell.
 */
export interface Session {
  id: string
  language: LanguageId
  /** Epoch millis. Plain numbers, not Date objects — see the note in `SessionStore`. */
  createdAt: number
  updatedAt: number
}

/**
 * The one way anything reaches session state.
 *
 * This exists now, before there is any session state to reach, because it is
 * the single thing that blocks running more than one server instance. Execution
 * scales by adding Piston instances behind the server; the server itself cannot
 * be scaled the same way while a session lives in one process's memory, because
 * a second instance has its own memory and a student routed to it gets told
 * their session does not exist. The fix is a shared store (Redis). This
 * interface is what makes that fix a one-file change instead of a rewrite.
 *
 * Three properties are load-bearing, and all three exist to make the in-memory
 * implementation behave like a remote one rather than merely satisfy the types:
 *
 *  1. EVERY METHOD IS ASYNC, even though a Map needs none of it. Redis is a
 *     socket round-trip. If these returned values directly, swapping the
 *     implementation would change every signature and force every caller that
 *     touches a session to become async — which is exactly the sweeping change
 *     this interface is here to prevent. The cost of the promise today is one
 *     `await`; the cost of omitting it is the migration.
 *
 *  2. NOTHING HANDS OUT A LIVE REFERENCE. A Map returns the stored object
 *     itself, so a caller can mutate a session and have it "persist" without
 *     ever calling `set`. Redis returns a fresh deserialised copy, so the same
 *     code silently loses the write. That is a bug that appears only after the
 *     swap, in whichever handler happened to take the shortcut. The in-memory
 *     implementation therefore copies on the way in and on the way out, so the
 *     shortcut is broken from day one, while it is cheap to find.
 *
 *  3. SESSIONS MUST BE PLAIN JSON-SHAPED DATA. Redis stores bytes; anything
 *     that does not survive serialise/deserialise (a Date, a Map, a Set, a
 *     socket handle, a class instance) works in memory and breaks after the
 *     swap. Hence `createdAt` as epoch millis rather than a Date.
 *
 * Not included, and deliberately: TTL/expiry, pub-sub between instances, and
 * atomic read-modify-write. Each is real, and each belongs to the phase that
 * first needs it — an unbounded Map is not a leak while nothing creates
 * sessions, and guessing at those signatures now would be building the
 * multi-instance support this is explicitly not the time for.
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
   * keyspace. Fine for an admin or debug view; do not put it on a path a
   * student hits.
   */
  list(): Promise<Session[]>
}
