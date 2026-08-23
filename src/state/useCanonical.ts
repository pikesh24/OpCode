import { useEffect, useReducer, useRef } from 'react'

import type { RealtimeClient } from '@/lib/realtime'
import type { LanguageId, NotebookState } from '@/types'
import { fromServerAction, notebookReducer, reconcile } from './notebook'

/**
 * The teacher's document, as a student sees it: live, and read-only.
 *
 * ── Why this is a separate document and not a merge into the fork ──────────
 * Because the student's fork is theirs. A teacher's edit does not reach into it
 * — not for untouched cells, not for anything — so a student who has diverged
 * keeps their divergence by construction rather than by a rule that has to be
 * got right for every action type. The alternative, merging teacher edits into
 * sixty forks, needs answers to questions nobody has asked yet (what happens
 * when the teacher deletes a cell a student has been working in?) and rewrites
 * every fork on every keystroke flush.
 *
 * ── One reducer, two documents ─────────────────────────────────────────────
 * This holds a `NotebookState` and feeds it through the SAME `notebookReducer`
 * the editable notebook uses. No second patching implementation to keep in
 * agreement, and the reducer's existing tests already cover the behaviour. The
 * cells here are simply never run, so their status stays idle forever.
 */
export function useCanonical(
  client: RealtimeClient,
  language: LanguageId,
): NotebookState {
  /**
   * Starts EMPTY rather than null.
   *
   * A nullable document would mean every consumer — and the reducer itself —
   * needing a branch for "not hydrated yet", and a reducer that can be handed
   * null is one dropped guard away from a crashed tab. An empty notebook is a
   * valid notebook: it renders as "nothing yet", which is exactly what is true
   * in the moment before the first snapshot lands.
   */
  const [state, dispatch] = useReducer(notebookReducer, { language, cells: [] })

  /**
   * The revision this view has applied. A ref rather than state because it is
   * read inside event handlers and must be current at the moment one runs —
   * a state value captured in a closure would be the revision as of the last
   * render, which is exactly the stale number that would make gap detection
   * report gaps that are not there.
   */
  const revRef = useRef(-1)
  useEffect(() => {
    const unsubscribers = [
      client.on('session:snapshot', (payload) => {
        // Null for the teacher, whose own document IS the canonical one. This
        // hook is only mounted for students, but the guard keeps the contract
        // honest rather than relying on where it happens to be used.
        if (!payload.canonical) return
        revRef.current = payload.canonical.rev
        dispatch({
          type: 'notebook/replace',
          cells: payload.canonical.cells,
          language: payload.language,
        })
      }),

      client.on('canonical:changed', (payload) => {
        switch (reconcile(revRef.current, payload.rev)) {
          case 'apply':
            revRef.current = payload.rev
            dispatch(fromServerAction(payload.action))
            return
          case 'drop':
            // Already seen. Redelivery is harmless precisely because this
            // branch exists.
            return
          case 'resync':
            // A gap. Do not patch an unknown base — ask for the whole thing.
            // Coalesced in the client, so this and the notebook hook noticing
            // the same missed message cost one request, not two.
            client.resync()
        }
      }),
    ]

    /**
     * NO RESYNC ON CONNECT HERE.
     *
     * That belongs to `useRealtime`, which owns the connection. When both this
     * hook and `useNotebook` asked on every connect, one reconnection cost two
     * units of a per-minute budget — which is how ordinary reconnection churn
     * reached a ceiling meant for scripts. One connection, one request, one
     * snapshot carrying both documents.
     */
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [client])

  return state
}
