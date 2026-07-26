import { PlusIcon, TerminalIcon } from 'lucide-react'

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
import { LANGUAGES, LANGUAGE_ORDER, isLanguageId } from '@/lib/languages'
import type { LanguageId } from '@/types'

interface SessionToolbarProps {
  language: LanguageId
  cellCount: number
  onLanguageChange: (language: LanguageId) => void
  onAddCell: () => void
}

export function SessionToolbar({
  language,
  cellCount,
  onLanguageChange,
  onAddCell,
}: SessionToolbarProps) {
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

        <div className="flex-1" />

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
      </div>
    </header>
  )
}
