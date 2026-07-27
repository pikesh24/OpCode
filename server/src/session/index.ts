import { MemorySessionStore } from './memoryStore.js'
import type { SessionStore } from './store.js'

export type {
  Participant,
  Role,
  Session,
  SessionStore,
  TokenRef,
} from './store.js'
export { MemorySessionStore } from './memoryStore.js'

/**
 * The session store the app uses. Import THIS, never `MemorySessionStore`.
 *
 * This line is the whole point of the exercise: it is the one place that says
 * which implementation is live, so moving to Redis is a change to this file and
 * nothing else. Every handler that goes through `sessionStore` is already
 * written against the interface and does not need to know or change.
 *
 * Annotated as `SessionStore` deliberately. Without the annotation the inferred
 * type is `MemorySessionStore`, and a caller could come to depend on a member
 * the interface does not promise — which compiles today and breaks on the day
 * of the swap, when it is most expensive to discover.
 */
export const sessionStore: SessionStore = new MemorySessionStore()
