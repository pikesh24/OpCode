import { useEffect, useState } from 'react'

import {
  createRealtime,
  type ConnectionStatus,
  type RealtimeClient,
} from '@/lib/realtime'

/**
 * Owns the socket's lifetime, and nothing else.
 *
 * Separated from `useNotebook` because the connection outlives any one document
 * and has three consumers — the notebook, the canonical pane and the roster.
 * Folding it into the notebook hook would have made "who closes this" a
 * question with three plausible answers.
 *
 * ── Why construction and connection are separate ───────────────────────────
 * The client is built in a `useState` initialiser, which StrictMode invokes
 * twice while keeping one result. That is only safe because construction opens
 * nothing: `connect()` is called from the effect, so the discarded copy is an
 * inert object rather than an unreferenced live socket.
 *
 * And it is why there is no `setState` in the effect body. Putting the client
 * in state from inside an effect would be a cascading render — the pattern
 * `useSession` already goes out of its way to avoid — so the initial status is
 * read in the initialiser instead, and `setStatus` is only ever called from the
 * subscription callback, which is exactly what effects are for.
 *
 * ── The identity assumption ────────────────────────────────────────────────
 * A `useState` initialiser does not re-run, so this hook does not react to
 * `sessionId` or `token` changing. Neither can, within one mounted session: the
 * token is fixed for a participant, and `App` keys the notebook tree on the
 * session id, so joining a different session builds a fresh component tree and
 * therefore a fresh client.
 */
export function useRealtime(session: { sessionId: string; token: string }): {
  client: RealtimeClient
  status: ConnectionStatus
  /** Known to be behind and unable to ask for a snapshot. See `RealtimeClient`. */
  stale: boolean
} {
  const [client] = useState(() =>
    createRealtime({ sessionId: session.sessionId, token: session.token }),
  )
  const [status, setStatus] = useState<ConnectionStatus>(() => client.status())
  const [stale, setStale] = useState(() => client.stale())

  useEffect(() => {
    /**
     * THE ONE PLACE A CONNECTION ASKS FOR A SNAPSHOT.
     *
     * Every connect resyncs — the first and every reconnection — because there
     * is deliberately no resume path to get wrong. But it happens HERE, in the
     * hook that owns the connection, rather than in each consumer. The notebook
     * and the canonical pane both used to ask, so one reconnection spent two
     * units of a per-minute budget and ordinary churn reached a ceiling meant
     * for scripts. One connection, one request, one snapshot carrying both
     * documents.
     */
    const unsubscribers = [
      client.onStatus((next) => {
        setStatus(next)
        if (next === 'connected') client.resync()
      }),
      client.onStale(setStale),
    ]

    client.connect()

    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
      client.close()
    }
  }, [client])

  return { client, status, stale }
}
