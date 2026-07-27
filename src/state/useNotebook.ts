import { useCallback, useEffect, useMemo, useReducer, useRef, type Dispatch } from 'react'

import { ExecutionError, executeCell } from '@/lib/api'
import { SessionError, sendAction, type ServerAction, type ServerNotebook } from '@/lib/session-api'
import type { Cell, LanguageId, NotebookState } from '@/types'
import { createCell, notebookReducer, type NotebookAction } from './notebook'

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
}

export interface UseNotebookResult {
  notebook: NotebookState
  actions: NotebookActions
  /** Escape hatch for phase 3b: remote socket events dispatch straight in. */
  dispatch: Dispatch<NotebookAction>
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

export function useNotebook(
  session: NotebookSession,
  initial: ServerNotebook,
  language: LanguageId,
  /** Called when the server says this session no longer exists. */
  onSessionLost: (message: string) => void,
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
    const { sessionId, token } = sessionRef.current
    void sendAction(sessionId, token, action).catch((err: unknown) => {
      if (err instanceof SessionError && err.message.includes('ended')) {
        lostRef.current('This session has ended.')
        return
      }
      console.warn('[notebook] change was not saved:', err)
    })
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

  // One in-flight run per cell. Re-running aborts the previous attempt, so a
  // slow first response can never overwrite a fast second one.
  const inFlight = useRef(new Map<string, AbortController>())

  useEffect(() => {
    const pending = inFlight.current
    const edits = pendingEdits.current
    return () => {
      for (const controller of pending.values()) controller.abort()
      pending.clear()
      // Deliberately dropped rather than flushed: unmount means the session is
      // being left, and firing requests on the way out would race the teardown.
      for (const timer of edits.values()) clearTimeout(timer)
      edits.clear()
    }
  }, [])

  // `dispatch`, the refs and the callbacks are all stable, so this is built once.
  const actions = useMemo<NotebookActions>(() => {
    const abort = (id: string) => {
      inFlight.current.get(id)?.abort()
      inFlight.current.delete(id)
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
        abort(id)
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
        abort(id)
        const timer = pendingEdits.current.get(id)
        if (timer) {
          clearTimeout(timer)
          pendingEdits.current.delete(id)
        }
        dispatch({ type: 'cell/revert', id })
        sync({ type: 'cell/revert', id })
      },

      runCell: (id, code) => {
        // The code about to run must be what the server has, or a student would
        // see results for text the server never received.
        flushEdit(id, code)

        // Aborting the previous attempt is what stops a slow first response
        // from landing after a fast second one and overwriting it.
        abort(id)
        const controller = new AbortController()
        inFlight.current.set(id, controller)

        dispatch({ type: 'cell/runStarted', id })

        // `code` is the snapshot taken at click time: the student may keep
        // typing while it runs, and the result describes what actually ran.
        const { sessionId, token } = sessionRef.current
        executeCell(sessionId, token, code, controller.signal)
          .then(({ result, outcome }) => {
            if (controller.signal.aborted) return
            dispatch({ type: 'cell/runFinished', id, result, outcome })
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) return
            dispatch({
              type: 'cell/runFailed',
              id,
              message:
                err instanceof ExecutionError
                  ? err.message
                  : 'Something went wrong running this cell.',
            })
          })
          .finally(() => {
            if (inFlight.current.get(id) === controller) {
              inFlight.current.delete(id)
            }
          })
      },
    }
  }, [sync, queueEdit, flushEdit])

  return { notebook, actions, dispatch }
}
