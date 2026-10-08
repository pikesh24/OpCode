import { io, type Socket } from 'socket.io-client'

import type { ExecutionOutcome, ExecutionResult, LanguageId } from '@/types'
import type { ServerAction, ServerNotebook } from '@/lib/session-api'

const API_BASE = import.meta.env.VITE_API_URL ?? 'http://localhost:4000'

/**
 * The socket, and the one place anything subscribes to it.
 *
 * ── Why this is a wrapper and not `io()` used directly ─────────────────────
 * Because of the bug class the lifecycle suite cannot currently see. A
 * component that registers a listener on mount and fails to remove it on
 * unmount does not crash and does not change any count the existing tests
 * assert — it just quietly accumulates, and under StrictMode's double-invoked
 * effects it accumulates twice as fast. `notebook-lifecycle.test.ts` says as
 * much: it catches cleanups that CRASH, not cleanups that silently pile up.
 *
 * So subscription goes through `on()`, which returns its own unsubscribe, and
 * the total is observable via `listenerCount()`. The closing assertion — mount,
 * unmount, expect zero — is only writable because the number exists.
 *
 * ── Where a leak can actually hide ─────────────────────────────────────────
 * In TWO places, which is why the count covers both. It can hide in the fan-out
 * map below (a handler added and never deleted), and it can hide in Socket.IO's
 * own emitter (a bridge registered twice for one event). A counter that watched
 * only one of them would report a healthy zero while the other filled up.
 */

/* ── The wire protocol, as this trust domain declares it ───────────────────
 *
 * Declared here rather than imported from the server, matching how `LanguageId`
 * and `ExecutionOutcome` are already handled in this repo: two declarations,
 * one per trust domain, so a client-side type change cannot silently redefine
 * what the server accepts. The Zod schemas in `server/src/realtime/events.ts`
 * are the actual contract.
 */

export interface NotebookChanged {
  rev: number
  action: ServerAction
  /** This client's own correlation token, or null when the change came over HTTP. */
  actionId: string | null
}

export interface CanonicalChanged {
  rev: number
  action: ServerAction
}

export interface Snapshot {
  /** This participant's own document — their fork, or the canonical notebook. */
  notebook: ServerNotebook
  /** The teacher's live notebook. Null for the teacher: `notebook` already is it. */
  canonical: ServerNotebook | null
  language: LanguageId
}

export interface RosterEntryLive {
  participantId: string
  displayName: string
  role: 'teacher' | 'student'
  joinedAt: number
  online: boolean
}

export interface ActionRejected {
  actionId: string | null
  reason: string
}

/** Why a job ended without a result. Mirrors the server's `JobFailureReason`. */
export type JobFailureReason =
  | 'QUEUE_TIMEOUT'
  | 'CANCELLED'
  | 'SESSION_ENDED'
  | 'BACKEND_UNAVAILABLE'

/**
 * One update about one of THIS participant's runs.
 *
 * Note what the server does not send: no participant id and no job id. Whose
 * run this is, is implied by the fact that it arrived here at all — the server
 * fans job updates to one participant's room and nowhere else. `runId` is this
 * client's own token coming back.
 */
export interface RunUpdate {
  runId: string
  cellId: string
  status: 'queued' | 'running' | 'done' | 'failed'
  /** 1-based place in the queue. Present only on `queued`. */
  position?: number
  /** Present only on `done`. */
  result?: ExecutionResult & { outcome: ExecutionOutcome }
  /** Present only on `failed`. */
  reason?: JobFailureReason
}

/**
 * One update about THIS participant's tutor ask. Mirrors the server's
 * `TutorUpdate`. `reply` is plain text and is rendered as a React text child —
 * it is model output shaped by student input, so it is untrusted (T5).
 */
export interface TutorUpdate {
  askId: string | null
  cellId: string | null
  status: 'queued' | 'thinking' | 'done' | 'failed'
  position?: number
  reply?: string
  reason?: string
}

/** Every event this client listens for. Named so a typo is a compile error. */
export interface ServerEvents {
  'notebook:changed': NotebookChanged
  /** ONE snapshot carrying both documents — see `resync`. */
  'session:snapshot': Snapshot
  'canonical:changed': CanonicalChanged
  'session:language': { language: LanguageId }
  'roster:changed': { participants: RosterEntryLive[] }
  'session:ended': Record<string, never>
  'action:rejected': ActionRejected
  'run:update': RunUpdate
  'tutor:update': TutorUpdate
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'refused'

export interface RealtimeClient {
  on: <K extends keyof ServerEvents>(
    event: K,
    handler: (payload: ServerEvents[K]) => void,
  ) => () => void
  onStatus: (handler: (status: ConnectionStatus) => void) => () => void
  status: () => ConnectionStatus
  /**
   * Opens the connection. Separate from construction ON PURPOSE.
   *
   * StrictMode double-invokes render, so anything built in a `useState`
   * initialiser is built twice and one copy is discarded. If construction
   * connected, that discarded copy would be a live socket with nothing left
   * holding a reference to close it — a leak, in the exact shape this phase is
   * meant to be able to detect rather than commit. An unconnected client is an
   * inert object; the orphan simply gets collected.
   */
  connect: () => void
  emitAction: (actionId: string, action: ServerAction) => boolean
  /** Asks for a cell to be run. False when there is no connection. */
  submitRun: (runId: string, cellId: string, code: string) => boolean
  /** Asks for this participant's run of a cell to stop. */
  cancelRun: (cellId: string) => void
  /** Asks the tutor about one of this participant's cells. False when offline. */
  askTutor: (askId: string, cellId: string, question: string, output: string | null) => boolean
  /** Stops this participant's tutor ask, if any. */
  cancelTutor: () => void
  /**
   * Asks for a full snapshot of both documents.
   *
   * Coalesced: while one request is outstanding, further calls are dropped.
   * Two consumers (the notebook and the canonical pane) can each detect a gap
   * from the same missed message, and without this they would each spend a unit
   * of a budget that exists to bound exactly this.
   */
  resync: () => void
  resyncRoster: () => void
  /**
   * True when this client knows it is behind and could not ask for a snapshot —
   * throttled, or disconnected with a request outstanding.
   *
   * Exposed because the alternative is a client that is silently stale: showing
   * a notebook it knows is out of date with no indication that it is.
   */
  stale: () => boolean
  onStale: (handler: (stale: boolean) => void) => () => void
  /**
   * Every listener this client is currently holding, across BOTH places one can
   * hide. Zero after teardown is the assertion this whole wrapper exists for.
   */
  listenerCount: () => number
  close: () => void
}

export function createRealtime(session: {
  sessionId: string
  token: string
}): RealtimeClient {
  /**
   * The credential goes in `auth`, which Socket.IO sends in the CONNECT packet
   * body — not in the URL.
   *
   * That is the same rule `session-api.ts` follows for the bearer header and
   * for the same reasons: a query string is written to access logs, kept in
   * browser history, and forwarded in `Referer` to any third-party resource the
   * page loads. Three durable copies of a live credential.
   *
   * The polling-then-websocket upgrade is deliberately NOT disabled. Forcing
   * websocket would be choosing a path where the question does not arise
   * instead of answering it, and would drop the fallback that makes this work
   * on networks that block upgrades.
   */
  const socket: Socket = io(API_BASE, {
    auth: { sessionId: session.sessionId, token: session.token },
    autoConnect: false,
    /**
     * Reconnection stays ON, and it is safe precisely because the handshake
     * runs again every time: a session that ended while a laptop was asleep
     * refuses the reconnection rather than letting the client retry forever
     * into a classroom that no longer exists.
     */
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 5_000,
  })

  /**
   * Our fan-out. One entry per event name, many subscriptions per entry.
   *
   * Subscriptions are wrapped in a fresh object rather than stored as bare
   * functions, and that is not ceremony — a `Set` of functions DEDUPLICATES BY
   * IDENTITY. Two components subscribing with the same handler (trivially easy
   * with a stable `useCallback`) would collapse into one entry, and then the
   * first unsubscribe would silently cancel the second component's
   * subscription: it stops receiving events, nothing throws, and no count looks
   * wrong. A unique wrapper per `on()` call makes each subscription its own
   * thing, so each unsubscribe removes exactly the one it was handed back for.
   */
  interface Subscription {
    fn: (payload: unknown) => void
  }
  const handlers = new Map<string, Set<Subscription>>()
  /** The bridges we have registered on the socket itself, by event name. */
  const bridges = new Map<string, (payload: unknown) => void>()

  const statusHandlers = new Set<(status: ConnectionStatus) => void>()
  let status: ConnectionStatus = 'connecting'

  function setStatus(next: ConnectionStatus): void {
    status = next
    for (const handler of statusHandlers) handler(next)
  }

  /* ── Resync coalescing and staleness ────────────────────────────────────── */

  const staleHandlers = new Set<(stale: boolean) => void>()
  /** One request outstanding at a time. */
  let resyncInFlight = false
  /** Known to be behind, and unable to say so to the server. */
  let stale = false
  /** At most ONE pending retry. A timer, never a loop. */
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * How long to wait before asking again after being throttled.
   *
   * The budget is per minute, so this retries roughly six times across a window
   * of sixty — enough to recover promptly, nowhere near enough to be the flood
   * that answering a refusal with an immediate retry produced.
   */
  const RETRY_MS = 10_000

  function setStale(next: boolean): void {
    if (stale === next) return
    stale = next
    for (const handler of staleHandlers) handler(next)
  }

  function requestResync(): void {
    if (resyncInFlight) return

    if (!socket.connected) {
      // Nothing to send it down. Reconnecting will resync, so this is a
      // statement about the present, not a queued request.
      setStale(true)
      return
    }

    resyncInFlight = true
    socket.emit('session:resync')
  }

  function scheduleRetry(): void {
    if (retryTimer !== null) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      requestResync()
    }, RETRY_MS)
  }

  function clearRetry(): void {
    if (retryTimer === null) return
    clearTimeout(retryTimer)
    retryTimer = null
  }

  function on<K extends keyof ServerEvents>(
    event: K,
    handler: (payload: ServerEvents[K]) => void,
  ): () => void {
    const name = event as string
    let set = handlers.get(name)

    if (!set) {
      set = new Set()
      handlers.set(name, set)

      /**
       * ONE bridge per event name, however many handlers subscribe.
       *
       * Registering a socket listener per handler would work and would make the
       * leak harder to see: two subscriptions to the same event would look like
       * two socket listeners, which is indistinguishable from the bug. One
       * bridge means the socket-side count is exactly the number of event names
       * in use, and anything else is wrong.
       */
      const bridge = (payload: unknown) => {
        // Copied before iterating: a handler is allowed to unsubscribe itself,
        // and mutating the set mid-iteration would skip the next subscriber.
        for (const entry of [...set!]) entry.fn(payload)
      }
      bridges.set(name, bridge)
      socket.on(name, bridge)
    }

    const entry: Subscription = { fn: handler as (payload: unknown) => void }
    set.add(entry)

    return () => {
      const current = handlers.get(name)
      if (!current) return

      // Removes THIS subscription, not "one whose function looks like this".
      if (!current.delete(entry)) return
      if (current.size > 0) return

      // Last handler gone: take the bridge down too, so an idle event name does
      // not leave a socket listener behind that nothing will ever remove.
      const bridge = bridges.get(name)
      if (bridge) socket.off(name, bridge)
      bridges.delete(name)
      handlers.delete(name)
    }
  }

  /* ── Connection lifecycle ───────────────────────────────────────────────── */

  const onConnect = () => {
    // A fresh connection: any outstanding request died with the old socket.
    resyncInFlight = false
    setStatus('connected')
  }
  const onDisconnect = () => {
    resyncInFlight = false
    clearRetry()
    setStatus('disconnected')
  }

  /**
   * The two internal listeners that make staleness observable.
   *
   * A snapshot arriving is the definition of no longer being behind. A
   * throttled resync is the definition of being behind and unable to say so —
   * and `actionId === null` is what distinguishes a refused RESYNC from a
   * refused action, since actions always carry one.
   */
  const onSnapshot = () => {
    resyncInFlight = false
    clearRetry()
    setStale(false)
  }
  const onRejected = (payload: { actionId: string | null; reason: string }) => {
    if (payload.actionId !== null || payload.reason !== 'RATE_LIMITED') return
    resyncInFlight = false
    setStale(true)
    scheduleRetry()
  }
  const onConnectError = () => {
    /**
     * The server refuses every handshake failure identically, so this client
     * cannot tell an expired session from a revoked token from a typo — and
     * deliberately does not try. `refused` is the honest name for all of them,
     * and the UI turns it into "this session has ended", which is true of every
     * case a user can actually be in.
     */
    setStatus(socket.active ? 'connecting' : 'refused')
  }

  socket.on('connect', onConnect)
  socket.on('disconnect', onDisconnect)
  socket.on('connect_error', onConnectError)
  socket.on('session:snapshot', onSnapshot)
  socket.on('action:rejected', onRejected)

  const client: RealtimeClient = {
    on,

    /**
     * A development-only handle, for driving this transport by hand.
     *
     * ── Why it exists ─────────────────────────────────────────────────────────
     * The attacks this phase has to survive are attacks a student runs from their
     * own DevTools console, and they are only worth running if they can actually
     * be run. Without a handle, reaching a raw socket from the console means
     * guessing at Vite's internal module paths — which makes the difference
     * between a threat model verified by execution and one verified by reading
     * the code, and this project's security document exists precisely to be the
     * former.
     *
     * ── Why it grants nothing ─────────────────────────────────────────────────
     * `connect()` takes an auth payload the caller must already possess. A
     * student's token is readable from `sessionStorage` by design — see
     * `session-token.ts`, which accepts that exposure explicitly — so this hands
     * over no capability its holder did not already have. It is a shortcut to the
     * console, not a privilege.
     *
     * ── Why it is published on connect() and not at construction ─────────────
     * Because `close()` removes it, and StrictMode runs mount, unmount, mount. A
     * handle installed once at construction is deleted by that cycle's cleanup
     * and never reinstated — the console ends up with no handle at all, which is
     * how this was found. Publishing it from `connect()` pairs it with the thing
     * that actually removes it. It also means the copy StrictMode constructs and
     * throws away never publishes, so the handle always refers to the live
     * client rather than to an orphan.
     *
     * ── Why it cannot ship ────────────────────────────────────────────────────
     * Guarded on `__OPCODE_DEVTOOLS__`, which vite.config.ts derives from
     * `command === 'serve'` — deliberately NOT from Vite's own DEV flag. That
     * one is derived from NODE_ENV, so a build run with NODE_ENV unset or set
     * to `test` keeps it TRUE and ships this block, with nothing in the source
     * looking wrong. Not hypothetical: it is how `no-dev-globals.test.ts` first
     * failed, against a bundle that genuinely contained the handle.
     *
     * That test reads the built bundle to prove the block was eliminated. The
     * lifecycle suite already runs against the dev server (StrictMode's
     * double-invocation is development-only), so the guard costs it nothing.
     */
  // `typeof window` as well as the devtools guard: this module is imported by
  // Node-side unit tests, where the subscription layer is exercised without a
  // browser at all.
    connect: () => {
      if (!socket.connected) socket.connect()
      if (__OPCODE_DEVTOOLS__ && typeof window !== 'undefined') {
        window.__opcodeRealtime = {
          listenerCount: () => client.listenerCount(),
          status: () => client.status(),
          stale: () => client.stale(),
          socket,
          connect: (auth: unknown) =>
            io(API_BASE, {
              auth: auth as Record<string, unknown>,
              forceNew: true,
              reconnection: false,
            }),
        }
      }
    },

    onStatus: (handler) => {
      statusHandlers.add(handler)
      return () => {
        statusHandlers.delete(handler)
      }
    },

    status: () => status,

    /**
     * Sends one action. Returns false when there is no connection to send it
     * down, so the caller can tell the user rather than pretending.
     *
     * Nothing is queued. An action held while offline and replayed later would
     * be applied to a document that has moved underneath it — producing
     * rejections for changes the user made minutes ago and has forgotten about.
     * Losing the edit and SAYING SO is the honest behaviour; a real offline
     * story is a different piece of work with a different design.
     */
    emitAction: (actionId, action) => {
      if (!socket.connected) return false
      socket.emit('notebook:action', { actionId, action })
      return true
    },

    /**
     * Asks for a cell to be run. Returns false when there is nothing to send it
     * down, exactly as `emitAction` does and for the same reason: the caller
     * has to be able to tell the user rather than showing a spinner forever.
     *
     * Nothing is queued client-side. A run held while offline and replayed on
     * reconnect would execute code the student may have changed or abandoned
     * minutes ago, and would deliver its answer to a question nobody is asking
     * any more.
     */
    submitRun: (runId, cellId, code) => {
      if (!socket.connected) return false
      socket.emit('run:submit', { runId, cellId, code })
      return true
    },

    /**
     * Asks for this participant's run of a cell to stop.
     *
     * Names a CELL and never a job, which is the whole ownership model: the
     * server finds the job from this connection's participant plus this cell,
     * so there is no identifier here that could reach anyone else's work.
     */
    cancelRun: (cellId) => {
      if (!socket.connected) return
      socket.emit('run:cancel', { cellId })
    },

    /**
     * Asks the tutor. Sends a cell id, never the code: the server reads the
     * student's code from their own fork, so this client cannot show the model
     * anything it does not own. Nothing is queued while offline, and nothing is
     * ever re-sent on a refusal — see `useTutor`.
     */
    askTutor: (askId, cellId, question, output) => {
      if (!socket.connected) return false
      socket.emit(
        'tutor:ask',
        output === null ? { askId, cellId, question } : { askId, cellId, question, output },
      )
      return true
    },

    cancelTutor: () => {
      if (!socket.connected) return
      socket.emit('tutor:cancel')
    },

    resync: requestResync,

    resyncRoster: () => {
      if (!socket.connected) return
      socket.emit('roster:resync')
    },

    stale: () => stale,

    onStale: (handler) => {
      staleHandlers.add(handler)
      return () => {
        staleHandlers.delete(handler)
      }
    },

    /**
     * Both halves, summed.
     *
     * `handlers` is our fan-out; the second term counts what is actually
     * registered on Socket.IO's emitter for the event names we bridge. If a
     * bridge were ever registered twice the two numbers would disagree, and the
     * sum is what makes that visible instead of averaging it away.
     *
     * Status handlers are counted too — they are subscriptions with the same
     * lifecycle and the same way of going wrong.
     */
    listenerCount: () => {
      let fanout = 0
      for (const set of handlers.values()) fanout += set.size

      let onSocket = 0
      for (const name of bridges.keys()) onSocket += socket.listeners(name).length

      return fanout + onSocket + statusHandlers.size + staleHandlers.size
    },

    close: () => {
      for (const [name, bridge] of bridges) socket.off(name, bridge)
      bridges.clear()
      handlers.clear()
      statusHandlers.clear()
      staleHandlers.clear()
      // A pending retry must not outlive the client that scheduled it.
      clearRetry()

      /**
       * The five internal listeners above are deliberately NOT removed.
       *
       * They belong to this client for its whole life, and a client must
       * survive close-then-connect: StrictMode runs mount, unmount, mount on
       * the same instance, so `useRealtime`'s cleanup closes exactly the client
       * its next setup will reopen. Removing them here meant the socket
       * reconnected with nothing left to observe that it had — `status()` sat
       * on 'connecting' forever while the connection was in fact live.
       *
       * That is the same failure this repo already hit once, in
       * @monaco-editor/react: disposed on cleanup, refs left populated, and the
       * next setup silently refusing to rebuild. Teardown has to leave an
       * object that can be started again, or it is not teardown, it is a
       * one-way destruction wearing teardown's name.
       *
       * They are also outside the leak accounting on purpose: `listenerCount()`
       * counts app subscriptions and the bridges registered for them, and these
       * three are neither — they are fixed, there are exactly three of them,
       * and they cannot accumulate.
       */
      socket.close()
      if (__OPCODE_DEVTOOLS__ && typeof window !== 'undefined') {
        delete window.__opcodeRealtime
      }
    },
  }

  return client
}

declare global {
  interface Window {
    __opcodeRealtime?: {
      listenerCount: () => number
      status: () => ConnectionStatus
      stale: () => boolean
      socket: Socket
      connect: (auth: unknown) => Socket
    }
  }
}
