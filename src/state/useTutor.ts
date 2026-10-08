import { useEffect, useMemo, useReducer } from 'react'

import type { RealtimeClient, TutorUpdate } from '@/lib/realtime'
import { uuid } from '@/lib/uuid'

/**
 * The tutor, as this tab sees it.
 *
 * ── Retention ──────────────────────────────────────────────────────────────
 * The conversation lives HERE, in this tab's memory, and nowhere else: the
 * server keeps no question or reply text, there is no history sent back to it
 * (one question at a time), and a reload clears it. That is the Phase 4
 * retention decision, not an omission.
 *
 * ── No retries, anywhere ───────────────────────────────────────────────────
 * Nothing in this hook sends a second `tutor:ask` in response to anything the
 * server says. A refusal is shown and left for the student to act on — T9's
 * rule, which this tab has broken twice in other places (the resync flood,
 * Q13's refused run). Tutor refusals also arrive on their own event, so they
 * never reach `useNotebook`'s rejection handler and cannot provoke a resync.
 */

export interface TutorExchange {
  askId: string
  question: string
  reply?: string
  failure?: string
}

export interface TutorCellState {
  exchanges: TutorExchange[]
}

export interface TutorPending {
  askId: string
  cellId: string
  status: 'sending' | 'queued' | 'thinking'
  position?: number
}

interface TutorState {
  /** At most one: the server allows one outstanding ask per participant. */
  pending: TutorPending | null
  byCell: Record<string, TutorCellState>
}

export interface TutorActions {
  ask: (cellId: string, question: string, output: string | null) => void
  cancel: () => void
}

/** Kept per cell. Old exchanges fall off rather than growing for a whole lesson. */
const MAX_EXCHANGES = 10

type Action =
  | { type: 'asked'; askId: string; cellId: string; question: string }
  | { type: 'update'; update: TutorUpdate }
  | { type: 'failedLocally'; askId: string; cellId: string; reason: string }

function append(state: TutorState, cellId: string, exchange: TutorExchange): TutorState {
  const prior = state.byCell[cellId]?.exchanges ?? []
  return {
    ...state,
    byCell: {
      ...state.byCell,
      [cellId]: { exchanges: [...prior, exchange].slice(-MAX_EXCHANGES) },
    },
  }
}

function patch(
  state: TutorState,
  cellId: string,
  askId: string,
  change: Partial<TutorExchange>,
): TutorState {
  const cell = state.byCell[cellId]
  if (!cell) return state
  return {
    ...state,
    byCell: {
      ...state.byCell,
      [cellId]: {
        exchanges: cell.exchanges.map((e) => (e.askId === askId ? { ...e, ...change } : e)),
      },
    },
  }
}

function reducer(state: TutorState, action: Action): TutorState {
  switch (action.type) {
    case 'asked':
      return {
        ...append(state, action.cellId, { askId: action.askId, question: action.question }),
        pending: { askId: action.askId, cellId: action.cellId, status: 'sending' },
      }

    case 'failedLocally':
      return {
        ...patch(state, action.cellId, action.askId, { failure: action.reason }),
        pending: state.pending?.askId === action.askId ? null : state.pending,
      }

    case 'update': {
      const { update } = action
      // Only updates for the ask this tab is waiting on. Another tab of the
      // same participant asking is a separate conversation this tab never saw.
      const pending = state.pending
      if (!pending || update.askId !== pending.askId) return state

      if (update.status === 'queued' || update.status === 'thinking') {
        return {
          ...state,
          pending: { ...pending, status: update.status, position: update.position },
        }
      }
      if (update.status === 'done') {
        return { ...patch(state, pending.cellId, pending.askId, { reply: update.reply ?? '' }), pending: null }
      }
      return {
        ...patch(state, pending.cellId, pending.askId, { failure: update.reason ?? 'UNKNOWN' }),
        pending: null,
      }
    }
  }
}

export function useTutor(realtime: RealtimeClient): {
  pending: TutorPending | null
  byCell: Record<string, TutorCellState>
  actions: TutorActions
} {
  const [state, dispatch] = useReducer(reducer, { pending: null, byCell: {} })

  useEffect(
    () =>
      realtime.on('tutor:update', (update) => {
        dispatch({ type: 'update', update })
      }),
    [realtime],
  )

  // Stable for the life of the connection, so memoised cells do not re-render
  // on every tutor update elsewhere in the notebook.
  const actions = useMemo<TutorActions>(
    () => ({
      ask: (cellId, question, output) => {
        const askId = uuid()
        dispatch({ type: 'asked', askId, cellId, question })
        if (!realtime.askTutor(askId, cellId, question, output)) {
          dispatch({ type: 'failedLocally', askId, cellId, reason: 'OFFLINE' })
        }
      },
      cancel: () => {
        realtime.cancelTutor()
      },
    }),
    [realtime],
  )

  return { pending: state.pending, byCell: state.byCell, actions }
}
