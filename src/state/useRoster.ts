import { useEffect, useState } from 'react'

import type { RealtimeClient, RosterEntryLive } from '@/lib/realtime'

/**
 * The class list, live.
 *
 * `enabled` is the teacher check, and it is a courtesy rather than the control:
 * the server broadcasts the roster to the owner room only and refuses a
 * student's `roster:resync` with FORBIDDEN, so a student's client is never
 * given this to withhold. Passing `enabled: false` for a student simply avoids
 * asking a question that would be refused.
 *
 * Like every other document here, it resyncs on EVERY connect rather than
 * assuming it can pick up where it left off — a teacher whose laptop slept must
 * not come back to a roster from before the class arrived.
 */
export function useRoster(
  client: RealtimeClient,
  enabled: boolean,
): RosterEntryLive[] {
  const [participants, setParticipants] = useState<RosterEntryLive[]>([])

  useEffect(() => {
    if (!enabled) return

    const ask = () => {
      client.resyncRoster()
    }

    const unsubscribers = [
      client.on('roster:changed', (payload) => {
        setParticipants(payload.participants)
      }),
      client.onStatus((status) => {
        if (status === 'connected') ask()
      }),
    ]

    if (client.status() === 'connected') ask()

    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [client, enabled])

  return participants
}
