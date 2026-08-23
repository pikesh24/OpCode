import { useState } from 'react'
import { CheckIcon, CopyIcon, LogOutIcon, PlusIcon, TerminalIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { RosterPanel } from '@/components/RosterPanel'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { RosterEntryLive } from '@/lib/realtime'
import { LANGUAGES, LANGUAGE_ORDER, isLanguageId } from '@/lib/languages'
import type { LanguageId } from '@/types'

interface SessionToolbarProps {
  language: LanguageId
  cellCount: number
  role: 'teacher' | 'student'
  displayName: string
  /**
   * Present only for the owner, because the SERVER only sends it to the owner.
   * A student's session payload has no `joinCode` field at all — this component
   * is not choosing to hide a value it was given.
   */
  joinCode?: string
  /**
   * Empty for a student, and not because this component filtered it: the
   * SERVER sends the roster to the owner room alone, so a student's client has
   * nothing to render.
   */
  roster: RosterEntryLive[]
  onLanguageChange: (language: LanguageId) => void
  onAddCell: () => void
  onLeave: () => void
}

export function SessionToolbar({
  language,
  cellCount,
  role,
  displayName,
  joinCode,
  roster,
  onLanguageChange,
  onAddCell,
  onLeave,
}: SessionToolbarProps) {
  const isTeacher = role === 'teacher'

  return (
    <header className="sticky top-0 z-30 border-b border-ink-800 bg-ink-950/85 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-5xl items-center gap-4 px-4">
        <div className="flex items-center gap-2">
          <TerminalIcon className="size-4 text-amber-400" />
          <span className="text-[15px] font-semibold tracking-tight text-ink-050">
            OpCode
          </span>
          <span
            aria-hidden
            className="ml-0.5 h-3.5 w-[7px] animate-pulse bg-amber-400/80"
          />
        </div>

        {joinCode && <JoinCodeChip code={joinCode} />}
        {isTeacher && roster.length > 0 && <RosterPanel participants={roster} />}

        <div className="flex-1" />

        <span className="hidden font-mono text-[11px] text-ink-600 lg:inline">
          {displayName}
          <span className="ml-1.5 text-ink-700">
            {isTeacher ? '(teacher)' : '(student)'}
          </span>
        </span>

        <span className="tnum hidden font-mono text-[11px] text-ink-600 sm:inline">
          {cellCount} {cellCount === 1 ? 'cell' : 'cells'}
        </span>

        <div className="flex items-center gap-2">
          <label
            htmlFor="session-language"
            className="hidden font-mono text-[10px] tracking-[0.14em] text-ink-600 uppercase md:inline"
          >
            lang
          </label>
          <Select
            value={language}
            // Language belongs to the session, so only the owner may change it.
            // Disabling the control is a courtesy: the server refuses a
            // student's `session/setLanguage` with a 403 regardless of what
            // this component renders.
            disabled={!isTeacher}
            onValueChange={(next) => {
              // The Select can only produce our own values, but narrowing here
              // keeps the "never widen an unchecked string into state" habit.
              if (isLanguageId(next)) onLanguageChange(next)
            }}
          >
            <SelectTrigger id="session-language" className="w-[9.5rem]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {/* Radix requires SelectLabel to live inside a SelectGroup. */}
              <SelectGroup>
                <SelectLabel>session language</SelectLabel>
                {LANGUAGE_ORDER.map((id) => (
                  <SelectItem key={id} value={id}>
                    {LANGUAGES[id].label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        <Button variant="default" size="default" onClick={onAddCell}>
          <PlusIcon />
          Add cell
        </Button>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="secondary"
              size="icon"
              // An icon-only button needs a name. The tooltip provides one to a
              // sighted mouse user and to nobody else.
              aria-label={isTeacher ? 'End session for everyone' : 'Leave session'}
              onClick={onLeave}
            >
              <LogOutIcon />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {isTeacher ? 'End session for everyone' : 'Leave session'}
          </TooltipContent>
        </Tooltip>
      </div>
    </header>
  )
}

/** The teacher's copy-to-share chip. Grouped `XXXX-XXXX` for reading aloud. */
function JoinCodeChip({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  const display = `${code.slice(0, 4)}-${code.slice(4)}`

  const copy = () => {
    // Copies the DISPLAY form: it is what a teacher reads out and what the join
    // field accepts, since the client strips the grouping before sending.
    void navigator.clipboard?.writeText(display).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1_500)
      },
      () => {
        // Clipboard access can be denied. The code is on screen regardless.
      },
    )
  }

  return (
    <button
      type="button"
      onClick={copy}
      className="flex items-center gap-2 rounded-md border border-ink-800 bg-card/40 px-2.5 py-1 transition-colors hover:border-ink-750"
    >
      <span className="font-mono text-[10px] tracking-[0.14em] text-ink-600 uppercase">
        code
      </span>
      <span className="tnum font-mono text-[13px] tracking-[0.12em] text-amber-300">
        {display}
      </span>
      {copied ? (
        <CheckIcon className="size-3 text-emerald-400" />
      ) : (
        <CopyIcon className="size-3 text-ink-600" />
      )}
    </button>
  )
}
