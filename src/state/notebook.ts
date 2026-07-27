import { LANGUAGES } from '@/lib/languages'
import type {
  Cell,
  ExecutionOutcome,
  ExecutionResult,
  LanguageId,
  NotebookState,
} from '@/types'

/**
 * Every mutation of the notebook is one of these, and every one is a plain
 * serialisable object identifying cells BY ID, never by array index.
 *
 * That is the whole phase-3 preparation. In phase 3 this union becomes the
 * socket message payload: local intent is dispatched *and* emitted, remote
 * events are dispatched through the identical reducer. Index-based actions
 * could not survive that, because a remote reorder and a local edit can
 * interleave and an index would already mean something else by the time the
 * message lands.
 */
export type NotebookAction =
  | { type: 'session/setLanguage'; language: LanguageId }
  | { type: 'cell/insert'; cell: Cell; afterId: string | null }
  | { type: 'cell/delete'; id: string }
  | { type: 'cell/move'; id: string; direction: 'up' | 'down' }
  | { type: 'cell/edit'; id: string; code: string }
  /** The three phases of an execution against the Piston-backed server. */
  | { type: 'cell/runStarted'; id: string }
  | {
      type: 'cell/runFinished'
      id: string
      result: ExecutionResult
      outcome: ExecutionOutcome
    }
  | { type: 'cell/runFailed'; id: string; message: string }
  | { type: 'cell/revert'; id: string }

/**
 * A cell this client authored itself: `originalCode` matches `code` so it does
 * not read as forked. (A cell synced down from the teacher gets the teacher's
 * text in `originalCode` instead.)
 */
export function createCell(language: LanguageId, code?: string): Cell {
  const initial = code ?? LANGUAGES[language].starter
  return {
    id: crypto.randomUUID(),
    code: initial,
    originalCode: initial,
    status: 'idle',
  }
}

export function notebookReducer(
  state: NotebookState,
  action: NotebookAction,
): NotebookState {
  switch (action.type) {
    case 'session/setLanguage': {
      if (action.language === state.language) return state
      return { ...state, language: action.language }
    }

    case 'cell/insert': {
      const cells = [...state.cells]
      const at =
        action.afterId === null
          ? -1
          : cells.findIndex((c) => c.id === action.afterId)
      // Unknown anchor (e.g. a cell deleted by someone else) appends rather
      // than throwing — a dropped position is recoverable, a crash is not.
      if (at === -1) cells.push(action.cell)
      else cells.splice(at + 1, 0, action.cell)
      return { ...state, cells }
    }

    case 'cell/delete': {
      const cells = state.cells.filter((c) => c.id !== action.id)
      if (cells.length === state.cells.length) return state
      return { ...state, cells }
    }

    case 'cell/move': {
      const from = state.cells.findIndex((c) => c.id === action.id)
      if (from === -1) return state
      const to = action.direction === 'up' ? from - 1 : from + 1
      if (to < 0 || to >= state.cells.length) return state
      const cells = [...state.cells]
      const moved = cells[from]
      cells[from] = cells[to]
      cells[to] = moved
      return { ...state, cells }
    }

    case 'cell/edit': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id ? { ...c, code: action.code } : c,
        ),
      }
    }

    case 'cell/runStarted': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id
            ? {
                ...c,
                status: 'running',
                result: undefined,
                errorMessage: undefined,
              }
            : c,
        ),
      }
    }

    case 'cell/runFinished': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id
            ? {
                ...c,
                // Every non-`ok` outcome is spelled the same as its cell
                // status, so the reducer stays a pass-through: a limit added
                // server-side needs no branch here, only a rendering.
                status: action.outcome === 'ok' ? 'done' : action.outcome,
                result: action.result,
                errorMessage: undefined,
              }
            : c,
        ),
      }
    }

    case 'cell/runFailed': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id
            ? {
                ...c,
                status: 'failed',
                result: undefined,
                errorMessage: action.message,
              }
            : c,
        ),
      }
    }

    case 'cell/revert': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id
            ? {
                ...c,
                code: c.originalCode,
                status: 'idle',
                result: undefined,
                errorMessage: undefined,
              }
            : c,
        ),
      }
    }
  }
}

export function createInitialNotebook(language: LanguageId): NotebookState {
  return {
    language,
    cells: [createCell(language), createCell(language, '')],
  }
}
