import { useEffect, useMemo, useReducer, useRef, type Dispatch } from 'react'

import { ExecutionError, executeCell } from '@/lib/api'
import type { LanguageId, NotebookState } from '@/types'
import {
  createCell,
  createInitialNotebook,
  notebookReducer,
  type NotebookAction,
} from './notebook'

/**
 * The only interface components have to notebook state.
 *
 * Two properties matter for phase 3:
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
  /** Escape hatch for phase 3: remote socket events dispatch straight in. */
  dispatch: Dispatch<NotebookAction>
}

export function useNotebook(initialLanguage: LanguageId): UseNotebookResult {
  const [notebook, dispatch] = useReducer(
    notebookReducer,
    initialLanguage,
    createInitialNotebook,
  )

  // Lets `addCell` read the current language without taking it as a dependency,
  // which would rebuild the actions object and defeat the stable identity above.
  //
  // Synced from an effect rather than during render: writing a ref while
  // rendering is a tearing hazard under concurrent React, which can render a
  // component without ever committing it — that would leave the ref describing
  // a state the user never saw. Only `addCell` reads it, from an event handler,
  // which always runs after the commit that ran this effect.
  const languageRef = useRef(notebook.language)
  useEffect(() => {
    languageRef.current = notebook.language
  }, [notebook.language])

  // One in-flight run per cell. Re-running aborts the previous attempt, so a
  // slow first response can never overwrite a fast second one.
  const inFlight = useRef(new Map<string, AbortController>())

  useEffect(() => {
    const pending = inFlight.current
    return () => {
      for (const controller of pending.values()) controller.abort()
      pending.clear()
    }
  }, [])

  // `dispatch` and the refs are stable, so this is built exactly once.
  const actions = useMemo<NotebookActions>(() => {
    const abort = (id: string) => {
      inFlight.current.get(id)?.abort()
      inFlight.current.delete(id)
    }

    return {
      setLanguage: (language) =>
        dispatch({ type: 'session/setLanguage', language }),

      // The id is minted by the client that initiates the insert and travels
      // with the action, so replaying it remotely produces the same cell.
      addCell: (afterId) =>
        dispatch({
          type: 'cell/insert',
          afterId,
          cell: createCell(languageRef.current),
        }),

      deleteCell: (id) => {
        abort(id)
        dispatch({ type: 'cell/delete', id })
      },
      moveCell: (id, direction) =>
        dispatch({ type: 'cell/move', id, direction }),
      editCell: (id, code) => dispatch({ type: 'cell/edit', id, code }),

      // Reverting clears the output, so a run still in flight for the old code
      // must not be allowed to land afterwards and repopulate it.
      revertCell: (id) => {
        abort(id)
        dispatch({ type: 'cell/revert', id })
      },

      runCell: (id, code) => {
        // Aborting the previous attempt is what stops a slow first response
        // from landing after a fast second one and overwriting it.
        abort(id)
        const controller = new AbortController()
        inFlight.current.set(id, controller)

        dispatch({ type: 'cell/runStarted', id })

        // `code` is the snapshot taken at click time: the student may keep
        // typing while it runs, and the result describes what actually ran.
        executeCell(code, languageRef.current, controller.signal)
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
  }, [])

  return { notebook, actions, dispatch }
}
