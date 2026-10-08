import { LANGUAGES } from '@/lib/languages'
import { uuid } from '@/lib/uuid'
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
  /**
   * The phases of an execution.
   *
   * `cell/runSubmitted` is this client's own optimistic step, taken the instant
   * Run is clicked. Everything after it is driven by the server: the queue
   * decides whether the job waits, starts, finishes or is dropped, and this
   * client only ever reports what it was told.
   *
   * Each carries the `runId` it belongs to, so an update for a superseded run
   * cannot overwrite a newer one — the same correlation discipline the document
   * path uses for `actionId`.
   */
  | { type: 'cell/runSubmitted'; id: string; runId: string }
  | { type: 'cell/runQueued'; id: string; runId: string; position: number }
  | { type: 'cell/runStarted'; id: string; runId?: string }
  | {
      type: 'cell/runFinished'
      id: string
      runId?: string
      result: ExecutionResult
      outcome: ExecutionOutcome
    }
  | { type: 'cell/runFailed'; id: string; runId?: string; message: string }
  | { type: 'cell/revert'; id: string }
  /**
   * A whole document from the server, replacing local state.
   *
   * The only action that is not a delta, and the one every reconnect and every
   * detected gap resolves to. See `replaceCells` for what it preserves.
   */
  | {
      type: 'notebook/replace'
      cells: { id: string; code: string; originalCode: string }[]
      language: LanguageId
      /**
       * Local text to preserve, per cell, when this replace would discard it.
       *
       * Supplied by the caller rather than inferred, because only the caller
       * knows whether local text was ever successfully sent. See `replaceCells`.
       */
      rescue?: Record<string, string>
    }
  /** Puts rescued text back, as the student's own edit. */
  | { type: 'cell/restoreRescued'; id: string }
  /** Throws rescued text away without restoring it. */
  | { type: 'cell/discardRescued'; id: string }

/**
 * A cell this client authored itself: `originalCode` matches `code` so it does
 * not read as forked. (A cell synced down from the teacher gets the teacher's
 * text in `originalCode` instead.)
 */
export function createCell(language: LanguageId, code?: string): Cell {
  const initial = code ?? LANGUAGES[language].starter
  return {
    id: uuid(),
    code: initial,
    originalCode: initial,
    status: 'idle',
  }
}

/**
 * Whether this update still describes the run the cell is waiting on.
 *
 * THE STALE-UPDATE GUARD. Re-running a cell mints a fresh `runId`, and the
 * server cancels the superseded job — but its `failed: CANCELLED` update is
 * already in flight and arrives AFTER the new run's `queued`. Without this
 * check that late message would knock a perfectly healthy new run back to
 * `failed`, and the student would see their second attempt die for no visible
 * reason.
 *
 * Same problem `inFlight`/`abort` solved for the old HTTP path, where a slow
 * first response could land after a fast second one; the socket transport
 * cannot cancel a message already sent, so the correlation token does the work
 * instead.
 *
 * An update with no `runId` is accepted unconditionally, which is how a purely
 * local failure (nothing to correlate against) still reaches the cell.
 */
function isCurrentRun(cell: Cell, id: string, runId: string | undefined): boolean {
  if (cell.id !== id) return false
  if (runId === undefined) return true
  return cell.runId === runId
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

    /**
     * This client asked for a run. The only optimistic step in the cycle.
     *
     * Shown as `queued` immediately rather than waiting for the server to say
     * so, because the round trip is visible to a person and a button that does
     * nothing for 200 ms reads as broken. The server's first real update
     * replaces this with the truth — including, often, `running`, when a slot
     * was free and the job never actually waited.
     */
    case 'cell/runSubmitted': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id
            ? {
                ...c,
                status: 'queued',
                runId: action.runId,
                queuePosition: undefined,
                result: undefined,
                errorMessage: undefined,
              }
            : c,
        ),
      }
    }

    case 'cell/runQueued': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          isCurrentRun(c, action.id, action.runId)
            ? { ...c, status: 'queued', queuePosition: action.position }
            : c,
        ),
      }
    }

    case 'cell/runStarted': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          isCurrentRun(c, action.id, action.runId)
            ? {
                ...c,
                status: 'running',
                queuePosition: undefined,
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
          isCurrentRun(c, action.id, action.runId)
            ? {
                ...c,
                // Every non-`ok` outcome is spelled the same as its cell
                // status, so the reducer stays a pass-through: a limit added
                // server-side needs no branch here, only a rendering.
                status: action.outcome === 'ok' ? 'done' : action.outcome,
                result: action.result,
                errorMessage: undefined,
                queuePosition: undefined,
                runId: undefined,
              }
            : c,
        ),
      }
    }

    case 'cell/runFailed': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          isCurrentRun(c, action.id, action.runId)
            ? {
                ...c,
                status: 'failed',
                result: undefined,
                errorMessage: action.message,
                queuePosition: undefined,
                runId: undefined,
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

    case 'notebook/replace': {
      return replaceCells(state, action.cells, action.language, action.rescue)
    }

    case 'cell/restoreRescued': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id && c.rescued !== undefined
            ? {
                ...c,
                code: c.rescued,
                rescued: undefined,
                // The restored text has not been run, and any result on screen
                // describes the code that briefly replaced it.
                status: 'idle',
                result: undefined,
                errorMessage: undefined,
              }
            : c,
        ),
      }
    }

    case 'cell/discardRescued': {
      return {
        ...state,
        cells: state.cells.map((c) =>
          c.id === action.id ? { ...c, rescued: undefined } : c,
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

/**
 * A whole document, replacing whatever was here.
 *
 * This is what a resync delivers, and the merge rule is the interesting part.
 * A snapshot carries CODE ONLY — run status and program output are this
 * browser's view of this browser's executions and the server has never stored
 * them — so a naive replace would blank every result on screen the moment a
 * wifi blip caused a reconnect.
 *
 * So run state is CARRIED OVER for any cell whose id survives AND whose code is
 * unchanged, and reset for one whose code moved underneath it. That second half
 * matters as much as the first: output shown against code that has since
 * changed is worse than no output, because it looks current.
 */
function replaceCells(
  state: NotebookState,
  incoming: { id: string; code: string; originalCode: string }[],
  language: LanguageId,
  rescue?: Record<string, string>,
): NotebookState {
  const previous = new Map(state.cells.map((cell) => [cell.id, cell]))

  return {
    language,
    cells: incoming.map((cell) => {
      const existing = previous.get(cell.id)

      // Same cell, same text: whatever this browser knows about running it is
      // still true, so it is kept. `originalCode` still comes from the server,
      // which is what keeps "has this student diverged" the server's answer.
      // Any rescued text rides along untouched — it stays offered until the
      // student answers it.
      if (existing && existing.code === cell.code) {
        return { ...existing, originalCode: cell.originalCode }
      }

      /**
       * The text is being replaced. If the caller handed us a version it could
       * not send, keep it.
       *
       * `rescue` is supplied rather than inferred from `existing.code`, and the
       * difference matters: local text differing from the server's does NOT by
       * itself mean lost work. The commonest cause is this participant's OTHER
       * TAB having edited the cell, in which case the local copy is simply
       * stale and offering to "restore" it would invite the student to undo
       * something they deliberately did a moment ago somewhere else. Only the
       * caller knows which is which — see `unsentEdits` in `useNotebook`.
       */
      const salvaged = rescue?.[cell.id]
      const rescued =
        salvaged !== undefined && salvaged !== cell.code
          ? salvaged
          : // No new salvage: an earlier one is still unanswered and must not
            // be dropped by an unrelated resync.
            existing?.rescued

      return {
        id: cell.id,
        code: cell.code,
        originalCode: cell.originalCode,
        status: 'idle' as const,
        ...(rescued !== undefined ? { rescued } : {}),
      }
    }),
  }
}

/**
 * What to do with an incoming change, given where this client has got to.
 *
 * A pure function on two numbers, extracted so it can be tested exhaustively
 * without a socket, a server or a browser — the three things that make the
 * interesting cases hard to produce on purpose.
 *
 *   apply   the expected next revision; patch and move on
 *   drop    already seen — a replay after a reconnect, or a duplicate delivery.
 *           Dropping rather than re-applying is what makes redelivery harmless
 *   resync  A GAP. Something was missed, so this client's document is no longer
 *           a document the server ever had. It must NOT patch: applying a
 *           change on top of an unknown base produces a plausible-looking
 *           document that is quietly wrong, which is worse than a visible
 *           refetch
 */
export type Reconciliation = 'apply' | 'drop' | 'resync'

export function reconcile(localRev: number, incomingRev: number): Reconciliation {
  if (incomingRev === localRev + 1) return 'apply'
  if (incomingRev <= localRev) return 'drop'
  return 'resync'
}

/**
 * A server action as this client's reducer wants it.
 *
 * The two vocabularies differ in exactly one place: the server's `cell/insert`
 * carries `{ id, code }`, because run state is not document and the server has
 * never stored any, while the client's carries a full `Cell`. Everything else
 * passes through untouched — which is what the shared, id-addressed action
 * vocabulary was for in the first place.
 *
 * Lives here rather than in either hook because BOTH documents need it: the
 * editable notebook applies its own echoes and its other tabs' changes, and the
 * canonical pane applies the teacher's. Two copies of a translation table is
 * how the two documents would eventually start disagreeing about what an
 * insert means.
 */
export function fromServerAction(
  action: import('@/lib/session-api').ServerAction,
): NotebookAction {
  if (action.type === 'cell/insert') {
    return {
      type: 'cell/insert',
      afterId: action.afterId,
      cell: {
        id: action.cell.id,
        code: action.cell.code,
        // A cell authored in the document it lands in is not a fork of
        // anything, so it must not read as diverged.
        originalCode: action.cell.code,
        status: 'idle',
      },
    }
  }
  return action
}
