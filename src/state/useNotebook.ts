import { useMemo, useReducer, useRef, type Dispatch } from 'react'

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
  const languageRef = useRef(notebook.language)
  languageRef.current = notebook.language

  // `dispatch` and `languageRef` are stable, so this is built exactly once.
  const actions = useMemo<NotebookActions>(
    () => ({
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

      deleteCell: (id) => dispatch({ type: 'cell/delete', id }),
      moveCell: (id, direction) =>
        dispatch({ type: 'cell/move', id, direction }),
      editCell: (id, code) => dispatch({ type: 'cell/edit', id, code }),
      revertCell: (id) => dispatch({ type: 'cell/revert', id }),
    }),
    [],
  )

  return { notebook, actions, dispatch }
}
