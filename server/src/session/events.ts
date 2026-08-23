import type { LanguageId } from '../execution/languages.js'
import type { DocAction } from './notebook.js'

/**
 * What happened to a session, announced to anyone who cares.
 *
 * ── Why this exists at all ─────────────────────────────────────────────────
 * Phase 3b adds sockets, and every socket broadcast has to be triggered by a
 * mutation. The obvious place to put that trigger is the socket handler that
 * called `applyAction` — and it is the wrong place, because it is not the only
 * caller. The HTTP action route is still there, still tested, and still the
 * path a client falls back to. A broadcast fired from the socket handler means
 * a teacher whose socket dropped while their POST landed pushes NOTHING to the
 * class: two write paths, one of them silent, differing in a way no test
 * naturally catches.
 *
 * So the announcement is made where the write is made. Both transports call
 * `applyAction`, `applyAction` publishes here, and `realtime/` translates. The
 * broadcast becomes a property of the mutation rather than of the caller.
 *
 * ── Why it lives in `session/` and not in `realtime/` ──────────────────────
 * Because the service publishes to it, and the service must not import
 * anything transport-shaped. A callback registry is not a transport: nothing
 * here knows what a socket, a room or a client is, and this file's imports are
 * the proof — two types, both already used by the store.
 *
 * ── What it becomes ────────────────────────────────────────────────────────
 * This is the seam that turns into Redis pub/sub when the store turns into
 * Redis. `store.ts` names "pub-sub between instances" as a deliberate omission
 * from the store contract; this is where it lands, and the call sites do not
 * change shape when it does.
 */
export type SessionEvent =
  | {
      type: 'doc/changed'
      sessionId: string
      /** Whose document moved. Not necessarily who is being told about it. */
      participantId: string
      /** True when the document is the session's canonical notebook. */
      canonical: boolean
      /** The document's revision AFTER the action. See `NotebookDoc.rev`. */
      rev: number
      action: DocAction
      /**
       * The client-minted correlation token from the emit that caused this, or
       * null when the mutation came in over HTTP.
       *
       * ECHOED, NEVER READ. The server makes no decision of any kind from this
       * value — it exists so that the tab which sent an action can recognise
       * the resulting broadcast as its own acknowledgement instead of applying
       * it a second time, while that participant's OTHER tabs apply it as an
       * ordinary remote change. Treating it as an identifier for anything would
       * be handing a client a say in an authorization outcome.
       */
      actionId: string | null
    }
  | { type: 'session/language'; sessionId: string; language: LanguageId }
  /**
   * The participant list changed. Carries no roster.
   *
   * Deliberately just a signal: the roster is owner-only, and building it here
   * would mean a privileged payload travelling through a bus with no idea who
   * is listening. The subscriber re-reads it through the same owner-gated path
   * the HTTP route uses.
   */
  | { type: 'roster/changed'; sessionId: string }
  | { type: 'session/ended'; sessionId: string }

type Subscriber = (event: SessionEvent) => void

const subscribers = new Set<Subscriber>()

/** Registers a listener. The returned function removes it. */
export function subscribeToSessions(subscriber: Subscriber): () => void {
  subscribers.add(subscriber)
  return () => {
    subscribers.delete(subscriber)
  }
}

/**
 * Announces an event. NEVER THROWS.
 *
 * That guarantee is the whole reason this is a function rather than a bare
 * `EventEmitter.emit`. Every call site is inside the per-session write lock,
 * immediately after the store write has already succeeded — so an exception
 * escaping here would turn a committed mutation into a failed response, and
 * would do it for a reason that has nothing to do with the mutation. A student
 * would see their edit rejected because a socket listener had a bad day, while
 * the edit was in fact saved.
 *
 * A broadcast must never be able to fail a write. Subscribers are isolated from
 * each other for the same reason: one throwing does not stop the next.
 */
export function publishSessionEvent(event: SessionEvent): void {
  for (const subscriber of subscribers) {
    try {
      subscriber(event)
    } catch (err) {
      console.error('[sessions] event subscriber failed:', err)
    }
  }
}

/** Drops every subscriber. For tests — production has exactly one. */
export function resetSessionSubscribers(): void {
  subscribers.clear()
}
