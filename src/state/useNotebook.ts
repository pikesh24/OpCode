import { useCallback, useEffect, useMemo, useReducer, useRef, type Dispatch } from 'react'

import type { RunUpdate } from '@/lib/realtime'
import type { RealtimeClient } from '@/lib/realtime'
import type { ServerAction, ServerNotebook } from '@/lib/session-api'
import { uuid } from '@/lib/uuid'
import type { Cell, LanguageId, NotebookState } from '@/types'
import {
  createCell,
  fromServerAction,
  notebookReducer,
  reconcile,
  type NotebookAction,
} from './notebook'

/**
 * The only interface components have to notebook state.
 *
 * Two properties matter for phase 3b:
 *  1. It is referentially stable for the lifetime of the session, so passing it
 *     wholesale into `memo`'d cells does not defeat memoisation — with a Monaco
 *     instance per cell, re-rendering every cell on every keystroke is not
 *     something we can afford.
 *  2. Nothing here is React-specific. Swapping the `useReducer` below for a
 *     socket-backed store means rewriting this one file; no component changes.
 */
export interface NotebookActions {
  setLanguage: (language: LanguageId) => void
  addCell: (afterId: string | null) => void
  deleteCell: (id: string) => void
  moveCell: (id: string, direction: 'up' | 'down') => void
  editCell: (id: string, code: string) => void
  revertCell: (id: string) => void
  /**
   * Takes the code rather than reading it from state, so this whole object can
   * stay referentially stable — see the note above.
   */
  runCell: (id: string, code: string) => void
  /** Stops this participant's run of a cell, if they have one. */
  cancelRun: (id: string) => void
  /**
   * Puts back text a resync overwrote, as an ordinary edit.
   *
   * Takes the code for the same reason `runCell` does — reading it from state
   * here would make this object depend on the notebook and rebuild it on every
   * keystroke, defeating the memoisation every cell relies on.
   */
  restoreRescued: (id: string, code: string) => void
  /** Dismisses the offer without restoring. */
  discardRescued: (id: string) => void
}

export interface UseNotebookResult {
  notebook: NotebookState
  actions: NotebookActions
  dispatch: Dispatch<NotebookAction>
  /**
   * True while edits are being made that the server is not receiving.
   *
   * Surfaced rather than swallowed. Nothing is queued for later — see `sync` —
   * so an edit made now is an edit that will be gone after the next snapshot,
   * and the user is entitled to know that while it is happening rather than
   * afterwards.
   */
  unsaved: boolean
}

export interface NotebookSession {
  sessionId: string
  token: string
}

/**
 * A cell as it arrives from the server, given the fields this browser owns.
 *
 * Run status and output are NOT document — they are one browser's view of one
 * execution — so a cell loaded from the server always starts idle with nothing
 * to show, even if it was run a moment ago in another tab.
 */
function hydrate(cell: ServerNotebook['cells'][number]): Cell {
  return {
    id: cell.id,
    code: cell.code,
    originalCode: cell.originalCode,
    status: 'idle',
  }
}

/** How long a cell must go untouched before its text is sent. */
const EDIT_FLUSH_MS = 500

/**
 * What a student is told when a run produced no result.
 *
 * Deliberately separate from `ExecutionOutcome`, which describes a program that
 * RAN and hit a limit — that is the student's bug and their code is where the
 * fix is. Everything here is the system's problem, and the wording says so, so
 * that nobody goes off optimising a loop because the class was busy.
 */
function runFailureMessage(reason: RunUpdate['reason']): string {
  switch (reason) {
    case 'QUEUE_TIMEOUT':
      return 'The class is busy and this run was dropped. Try running it again.'
    case 'CANCELLED':
      return 'This run was cancelled.'
    case 'SESSION_ENDED':
      return 'This session ended before the run finished.'
    default:
      return 'Could not reach the execution server.'
  }
}

export function useNotebook(
  session: NotebookSession,
  initial: ServerNotebook,
  language: LanguageId,
  /** Called when the server says this session no longer exists. */
  onSessionLost: (message: string) => void,
  realtime: RealtimeClient,
): UseNotebookResult {
  const [notebook, dispatch] = useReducer(
    notebookReducer,
    { language, cells: initial.cells.map(hydrate) },
    (state) => state,
  )

  // Lets the action handlers read current values without taking them as
  // dependencies, which would rebuild the actions object and defeat the stable
  // identity above.
  //
  // Synced from an effect rather than during render: writing a ref while
  // rendering is a tearing hazard under concurrent React, which can render a
  // component without ever committing it — that would leave the ref describing
  // a state the user never saw. Only event handlers read these, and those
  // always run after the commit that ran this effect.
  const languageRef = useRef(notebook.language)
  useEffect(() => {
    languageRef.current = notebook.language
  }, [notebook.language])

  const sessionRef = useRef(session)
  useEffect(() => {
    sessionRef.current = session
  }, [session])

  const lostRef = useRef(onSessionLost)
  useEffect(() => {
    lostRef.current = onSessionLost
  }, [onSessionLost])

  const realtimeRef = useRef(realtime)
  useEffect(() => {
    realtimeRef.current = realtime
  }, [realtime])

  /**
   * The revision this client has applied.
   *
   * A ref, not state: it is read inside socket handlers, and a value captured
   * from a render closure would be the revision as of that render — precisely
   * the stale number that would make gap detection report gaps that are not
   * there and miss the ones that are.
   */
  const revRef = useRef(initial.rev)

  /**
   * Action ids this client has emitted and not yet seen come back.
   *
   * THIS IS THE TWO-TAB MECHANISM'S CLIENT HALF. Every connection a participant
   * holds receives every change to that participant's document, so this tab
   * gets its own edits back as well as its sibling's. An id in this set means
   * "I already applied this optimistically" and the echo is an acknowledgement;
   * an id not in it came from somewhere else and is applied like any other
   * remote change. The server never reads the value — it only carries it.
   */
  const pending = useRef(new Set<string>())

  const [unsaved, setUnsaved] = useReducer(
    (_: boolean, next: boolean) => next,
    false,
  )

  /**
   * Text this client tried to send and could not, keyed by cell.
   *
   * The evidence behind the rescue buffer. A resync replaces local text with
   * the server's, and until this existed that overwrite was unrecoverable —
   * gone from the reducer, and gone from Monaco, whose `setValue` destroys the
   * undo stack along with the content.
   *
   * It records only FAILED SENDS, which is what keeps the feature honest. Local
   * text simply differing from the server's is not evidence of loss: the
   * commonest cause is this participant's other tab having edited the cell, and
   * offering to restore the stale copy would invite them to undo their own
   * deliberate work. A failed emit is unambiguous.
   *
   * Scoped to `cell/edit`, because that is the only action carrying text a
   * person typed. A lost insert or move is a lost structural change, and
   * "restore this text" is not the right offer for it.
   *
   * Bounded: one entry per cell, dropped the moment that cell's text is
   * successfully sent or acknowledged.
   */
  const unsentEdits = useRef(new Map<string, string>())

  /**
   * Sends one action to the server.
   *
   * Fire and forget, on purpose. The local reducer has already applied the
   * change, so the user's editor never waits on a round trip — and phase 3b
   * replaces this whole function with a socket emit whose authoritative echo
   * comes back as a dispatch. What it must NOT do is swallow the one failure
   * that matters: a 404 means the session is gone, and continuing to let
   * someone type into a notebook that no longer exists is worse than telling
   * them.
   *
   * A rejected action leaves this client's copy ahead of the server's. That is
   * a real limitation of 3a and it is the thing 3b's authoritative echo fixes;
   * it is not papered over here with a partial reconciliation that would then
   * have to be unpicked.
   */
  const sync = useCallback((action: ServerAction) => {
    const client = realtimeRef.current
    const actionId = uuid()

    // Remembered BEFORE the emit: the echo can in principle be delivered
    // before this line runs otherwise, and an echo that arrives before its own
    // id is recorded would be applied a second time.
    pending.current.add(actionId)

    if (client?.emitAction(actionId, action)) {
      // In flight. Whatever this cell was carrying is no longer unsent — the
      // ack, or the next snapshot, is now the authority on it.
      if (action.type === 'cell/edit') unsentEdits.current.delete(action.id)
      setUnsaved(false)
      return
    }

    /**
     * Nowhere to send it.
     *
     * Deliberately NOT queued. A queued action replayed on reconnect is applied
     * to a document that has moved underneath it — the cell it names may be
     * gone, the id it mints may now be taken — so the replay produces
     * rejections for edits the user made minutes ago and has stopped thinking
     * about. The next snapshot is authoritative and this change will not be in
     * it, which is a loss; saying so while it is happening is the honest
     * version, and it is what `unsaved` drives.
     */
    pending.current.delete(actionId)
    // Kept so the resync that is about to overwrite it can hand it back.
    if (action.type === 'cell/edit') unsentEdits.current.set(action.id, action.code)
    setUnsaved(true)
  }, [])

  /**
   * Per-cell debounce for text.
   *
   * Every other action is one deliberate click and goes immediately. Typing is
   * not: sending a `cell/edit` per keystroke would be several requests a second
   * per student, which exhausts the 240-per-minute action budget in about a
   * minute of ordinary typing and would make the rate limiter — a control meant
   * to stop scripts — fire on someone doing their homework.
   *
   * Keyed per cell so that editing two cells in turn does not have the second
   * cancel the first's pending send.
   */
  const pendingEdits = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  const queueEdit = useCallback(
    (id: string, code: string) => {
      const pending = pendingEdits.current
      const existing = pending.get(id)
      if (existing) clearTimeout(existing)

      pending.set(
        id,
        setTimeout(() => {
          pending.delete(id)
          sync({ type: 'cell/edit', id, code })
        }, EDIT_FLUSH_MS),
      )
    },
    [sync],
  )

  /** Sends a cell's pending text NOW, so a later action cannot overtake it. */
  const flushEdit = useCallback(
    (id: string, code: string) => {
      const timer = pendingEdits.current.get(id)
      if (!timer) return
      clearTimeout(timer)
      pendingEdits.current.delete(id)
      sync({ type: 'cell/edit', id, code })
    },
    [sync],
  )

  /**
   * Cells this client currently has a run outstanding for.
   *
   * Replaces the map of `AbortController`s the HTTP path needed. Execution is
   * now a server-side job, so cancelling is a message rather than a local
   * abort, and the thing worth remembering is which cells to cancel on the way
   * out rather than which requests to tear down.
   *
   * A slow first response can no longer overwrite a fast second one either —
   * that is handled by the `runId` correlation in the reducer, which is
   * strictly stronger than aborting, because it also covers an update that was
   * already on the wire when the second run was submitted.
   */
  const running = useRef(new Set<string>())

  useEffect(() => {
    const active = running.current
    const edits = pendingEdits.current
    const client = realtimeRef.current
    return () => {
      // Tell the server to stop what it is doing for us. Best-effort: if the
      // socket has already gone, the session teardown drops these jobs anyway.
      for (const id of active) client?.cancelRun(id)
      active.clear()
      // Deliberately dropped rather than flushed: unmount means the session is
      // being left, and firing requests on the way out would race the teardown.
      for (const timer of edits.values()) clearTimeout(timer)
      edits.clear()
    }
  }, [])

  /**
   * Everything arriving from the server, subscribed in ONE effect with ONE
   * cleanup.
   *
   * One effect rather than several because the failure this arrangement is
   * guarding against is a subscription whose cleanup was forgotten, and the way
   * that happens is a fifth `useEffect` added later by someone who copied four
   * that were fine. A single list makes an unsubscribed handler a visibly
   * missing line rather than a missing function.
   */
  useEffect(() => {
    const unsubscribers = [
      realtime.on('session:snapshot', (payload) => {
        revRef.current = payload.notebook.rev
        // Anything still pending was emitted into a connection that is gone.
        // The snapshot is the truth about whether it landed.
        pending.current.clear()

        /**
         * The ledger is handed over at the moment of the overwrite, which is
         * the only moment both versions exist. After this dispatch the server's
         * text is on screen and the student's is in `cell.rescued`, offered
         * back rather than silently discarded.
         *
         * Emptied immediately: the reducer now owns those strings, and leaving
         * a second copy here would let a later, unrelated resync re-offer text
         * the student already answered.
         */
        const rescue = Object.fromEntries(unsentEdits.current)
        unsentEdits.current.clear()

        dispatch({
          type: 'notebook/replace',
          cells: payload.notebook.cells,
          language: payload.language,
          rescue,
        })
        setUnsaved(false)
      }),

      realtime.on('notebook:changed', (payload) => {
        // Mine, or a sibling tab's? The set answers it, and the answer decides
        // only whether to APPLY — never whether it was allowed.
        const mine =
          payload.actionId !== null && pending.current.delete(payload.actionId)

        switch (reconcile(revRef.current, payload.rev)) {
          case 'resync':
            // A gap, even on one of my own echoes: a sibling tab changed
            // something I never saw. Patching from here would build a document
            // the server has never had.
            realtime.resync()
            return
          case 'drop':
            return
          case 'apply':
            revRef.current = payload.rev
            // Acknowledged: the server has this cell's text, so there is
            // nothing left to rescue for it.
            if (payload.action.type === 'cell/edit') {
              unsentEdits.current.delete(payload.action.id)
            }
            // My own change is already on screen — this echo is the
            // acknowledgement, not a second instruction.
            if (!mine) dispatch(fromServerAction(payload.action))
        }
      }),

      realtime.on('session:language', (payload) => {
        dispatch({ type: 'session/setLanguage', language: payload.language })
      }),

      realtime.on('session:ended', () => {
        lostRef.current('This session has ended.')
      }),

      realtime.on('action:rejected', (payload) => {
        /**
         * Was this a refusal of a DOCUMENT action this client sent?
         *
         * Read before the delete below, because the delete is what would make
         * the answer no. `pending` holds the `actionId` of every document
         * mutation awaiting its echo, and nothing else is ever put in it — a
         * run submission is correlated by `runId`, which was never registered
         * here.
         *
         * This distinction did not exist when the handler was written, because
         * every rejection WAS a document action. Phase 3b-ii added two that are
         * not (`QUEUE_FULL`, and `RATE_LIMITED` against a run), and a hand-run
         * attack caught the consequence: sixteen `QUEUE_FULL` refusals sent
         * this client off to fetch a whole document that had not changed. It
         * was bounded — resync coalescing made it one request, not sixteen —
         * so it was not the T9 flood, but it is the same shape, and the fix is
         * the structural one rather than another reason code in the list below.
         * A future run-only refusal is now handled correctly by default.
         */
        const wasOurDocumentAction =
          payload.actionId !== null && pending.current.has(payload.actionId)

        if (payload.actionId) pending.current.delete(payload.actionId)

        if (payload.reason === 'SESSION_GONE') {
          lostRef.current('This session has ended.')
          return
        }

        /**
         * A REFUSAL FOR BEING TOO BUSY MUST NEVER BE ANSWERED WITH MORE TRAFFIC.
         *
         * Without this branch the handler below turns one throttled message
         * into an unbounded flood: the resync is refused as RATE_LIMITED, the
         * refusal lands here, this asks for another resync, that is refused
         * too, and the loop runs at whatever rate the network allows. Entirely
         * silent — no exception, nothing logged, and the only symptom is a
         * client that has stopped updating.
         *
         * Found by the churn test: twenty reconnections spend two resyncs each
         * against a twelve-per-minute budget, so an ordinary flapping laptop
         * reaches the ceiling and then hammers the server it was throttled to
         * protect.
         *
         * Doing nothing is correct. The client is stale, and the next
         * reconnection or the next detected revision gap will resync it —
         * both of which are events, not retries.
         */
        if (payload.reason === 'RATE_LIMITED') return

        /**
         * The server refused something this client already applied locally, so
         * the two now disagree. Resyncing is the only honest response —
         * anything cleverer would be this client deciding what the document
         * ought to look like, which is the server's job.
         *
         * Gated on it having actually been a document action. A refused RUN
         * leaves the document exactly as it was, so fetching it again answers a
         * question nobody asked and spends a budget that exists to bound
         * precisely that (an empty message answered with a whole document).
         */
        if (wasOurDocumentAction) realtime.resync()
      }),

      /**
       * EXECUTION RESULTS, and this is the only place they arrive.
       *
       * Delivered to every connection this participant holds, so a run started
       * in one tab shows its output in both — the same property the document
       * echo has, for the same reason: a run belongs to a person, not to a
       * connection.
       *
       * Every branch carries the `runId` through to the reducer, which drops
       * updates for a run this cell has already superseded.
       */
      realtime.on('run:update', (update: RunUpdate) => {
        const { cellId: id, runId } = update

        switch (update.status) {
          case 'queued':
            dispatch({
              type: 'cell/runQueued',
              id,
              runId,
              position: update.position ?? 1,
            })
            return

          case 'running':
            dispatch({ type: 'cell/runStarted', id, runId })
            return

          case 'done': {
            running.current.delete(id)
            if (!update.result) return
            const { outcome, ...result } = update.result
            dispatch({ type: 'cell/runFinished', id, runId, result, outcome })
            return
          }

          case 'failed':
            running.current.delete(id)
            dispatch({
              type: 'cell/runFailed',
              id,
              runId,
              /**
               * OUR words, never the server's.
               *
               * The server sends a reason code, not a sentence, and this is
               * where it becomes something a student can act on. A queue
               * timeout in particular has to invite a retry — the run never
               * happened and their code is not at fault — while being a message
               * A PERSON acts on. Nothing here retries on its own, which is the
               * rule T9 left behind: a refusal is never answered with more
               * traffic.
               */
              message: runFailureMessage(update.reason),
            })
            return
        }
      }),

      realtime.onStatus((status) => {
        /**
         * Connecting no longer resyncs HERE.
         *
         * `useRealtime` owns the connection and asks once on its behalf. Both
         * this hook and the canonical pane asking on every connect is what made
         * one reconnection cost two units of the resync budget.
         */
        if (status === 'connected') setUnsaved(false)
        if (status === 'refused') lostRef.current('This session has ended.')
      }),
    ]

    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [realtime])

  // `dispatch`, the refs and the callbacks are all stable, so this is built once.
  const actions = useMemo<NotebookActions>(() => {
    /**
     * Stops whatever run this cell has, if any.
     *
     * Called before any action that makes an outstanding run meaningless —
     * deleting the cell, reverting it, restoring rescued text. The server
     * ignores a cancel for a cell with no job, so this is safe to call
     * unconditionally and there is nothing to check first.
     */
    const cancel = (id: string) => {
      if (!running.current.delete(id)) return
      realtimeRef.current?.cancelRun(id)
    }

    return {
      setLanguage: (language) => {
        dispatch({ type: 'session/setLanguage', language })
        sync({ type: 'session/setLanguage', language })
      },

      // The id is minted by the client that initiates the insert and travels
      // with the action, so replaying it remotely produces the same cell.
      addCell: (afterId) => {
        const cell = createCell(languageRef.current)
        dispatch({ type: 'cell/insert', afterId, cell })
        sync({
          type: 'cell/insert',
          afterId,
          cell: { id: cell.id, code: cell.code },
        })
      },

      deleteCell: (id) => {
        cancel(id)
        // Drop any queued text for a cell that is about to stop existing —
        // sending it after the delete would be a 409 for a cell the server has
        // already removed.
        const timer = pendingEdits.current.get(id)
        if (timer) {
          clearTimeout(timer)
          pendingEdits.current.delete(id)
        }
        dispatch({ type: 'cell/delete', id })
        sync({ type: 'cell/delete', id })
      },

      moveCell: (id, direction) => {
        dispatch({ type: 'cell/move', id, direction })
        sync({ type: 'cell/move', id, direction })
      },

      editCell: (id, code) => {
        dispatch({ type: 'cell/edit', id, code })
        queueEdit(id, code)
      },

      // Reverting clears the output, so a run still in flight for the old code
      // must not be allowed to land afterwards and repopulate it.
      revertCell: (id) => {
        cancel(id)
        const timer = pendingEdits.current.get(id)
        if (timer) {
          clearTimeout(timer)
          pendingEdits.current.delete(id)
        }
        dispatch({ type: 'cell/revert', id })
        sync({ type: 'cell/revert', id })
      },

      /**
       * The student says "keep what I typed". That makes it their edit, so it
       * goes through the ordinary write path — same action, same authorization,
       * same chokepoint. Nothing about recovering lost text is privileged.
       */
      restoreRescued: (id, code) => {
        cancel(id)
        dispatch({ type: 'cell/restoreRescued', id })
        sync({ type: 'cell/edit', id, code })
      },

      discardRescued: (id) => {
        dispatch({ type: 'cell/discardRescued', id })
      },

      /**
       * Asks the server to run a cell.
       *
       * ── Why this is an emit and no longer a fetch ─────────────────────────
       * Execution is a queued, server-owned job as of phase 3b-ii. The old
       * `POST` returned the result in its own response, which meant the request
       * had to stay open for the whole wait — and once there is a queue, "the
       * whole wait" includes however long the class is ahead of you. A run is
       * now submitted and answered by `run:update`, so waiting costs no open
       * request and the student can be told where they are in the queue while
       * it happens.
       *
       * The HTTP route still exists and still works; it goes through the same
       * queue, so it is a fallback rather than a second way to run code.
       */
      runCell: (id, code) => {
        // The code about to run must be what the server has, or a student would
        // see results for text the server never received.
        flushEdit(id, code)

        const runId = uuid()

        /**
         * Optimistically `queued`, before the server has said anything.
         *
         * This also supersedes any earlier run of this cell: the reducer stores
         * the new `runId`, and every update carrying the old one is ignored
         * from here on. That is what stops the cancellation of the previous
         * attempt — which the server is about to send — from landing on this
         * one and showing it as failed.
         */
        dispatch({ type: 'cell/runSubmitted', id, runId })
        running.current.add(id)

        // `code` is the snapshot taken at click time: the student may keep
        // typing while it runs, and the result describes what actually ran.
        if (realtimeRef.current?.submitRun(runId, id, code)) return

        /**
         * Nowhere to send it, so say so rather than spinning.
         *
         * Not queued for later, for the reason `sync` gives about actions: a
         * run replayed on reconnect executes code the student may have changed
         * or abandoned, and answers a question nobody is still asking.
         */
        running.current.delete(id)
        dispatch({
          type: 'cell/runFailed',
          id,
          runId,
          message: 'Not connected. Reconnect to run this cell.',
        })
      },

      cancelRun: (id) => {
        cancel(id)
      },
    }
  }, [sync, queueEdit, flushEdit])

  return { notebook, actions, dispatch, unsaved }
}
