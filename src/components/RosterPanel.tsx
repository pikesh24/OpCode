import { useState } from 'react'
import { UsersIcon } from 'lucide-react'

import type { RosterEntryLive } from '@/lib/realtime'

/**
 * Who is in the class, updated live.
 *
 * Rendered ONLY for the teacher, and that is a courtesy rather than the
 * control: the server sends `roster:changed` to the owner room alone, and
 * refuses a student's `roster:resync` outright. A student's client never
 * receives this data to hide.
 *
 * ── "online" is a presence flag, not a departure ───────────────────────────
 * There is no leave endpoint, deliberately: a closed laptop lid must not delete
 * a student's work. So a disconnected participant stays on the roster, dimmed,
 * and comes back with the same token to the same fork.
 */
export function RosterPanel({ participants }: { participants: RosterEntryLive[] }) {
  const [open, setOpen] = useState(false)
  const online = participants.filter((p) => p.online).length

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        aria-label="Class roster"
        className="flex items-center gap-1.5 rounded-md border border-ink-800 bg-card/40 px-2.5 py-1 font-mono text-[11px] text-ink-400 transition-colors hover:border-ink-750"
      >
        <UsersIcon className="size-3 text-ink-600" />
        <span className="tnum">{online}</span>
        <span className="text-ink-700">/ {participants.length}</span>
      </button>

      {open && (
        <ul className="absolute right-0 z-40 mt-1 max-h-72 w-56 overflow-y-auto rounded-md border border-ink-800 bg-ink-950/95 py-1 shadow-lg backdrop-blur-md">
          {participants.map((entry) => (
            <li
              key={entry.participantId}
              className="flex items-center gap-2 px-3 py-1.5 font-mono text-[11px]"
            >
              <span
                aria-hidden
                className={
                  entry.online
                    ? 'size-1.5 rounded-full bg-emerald-400'
                    : 'size-1.5 rounded-full bg-ink-700'
                }
              />
              <span className={entry.online ? 'text-ink-200' : 'text-ink-600'}>
                {entry.displayName}
              </span>
              {entry.role === 'teacher' && (
                <span className="ml-auto text-[10px] text-amber-400/70">teacher</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
