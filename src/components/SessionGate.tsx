import { useState } from 'react'
import { TerminalIcon } from 'lucide-react'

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

/**
 * The door. Create a classroom, or join one with a code.
 *
 * The join code field is formatted as the student types — uppercased and
 * grouped `XXXX-XXXX` — and stripped back to the bare eight characters before
 * it is sent. That split is deliberate: the hyphen exists so eight characters
 * can be read off a projector and copied in two chunks, and the server rejects
 * anything other than the canonical form rather than normalising it, because a
 * server deciding what a client "meant" is exactly the coercion this project's
 * validation rules forbid.
 */

interface SessionGateProps {
  busy: boolean
  error?: string
  onCreate: (displayName: string, language: LanguageId) => void
  onJoin: (joinCode: string, displayName: string) => void
}

const CODE_CHARS = /[^23456789ABCDEFGHJKMNPQRSTVWXYZ]/g

/** Uppercase, drop anything not in the alphabet, then group in fours. */
function formatCodeInput(raw: string): string {
  const bare = raw.toUpperCase().replace(CODE_CHARS, '').slice(0, 8)
  return bare.length > 4 ? `${bare.slice(0, 4)}-${bare.slice(4)}` : bare
}

export function SessionGate({ busy, error, onCreate, onJoin }: SessionGateProps) {
  const [mode, setMode] = useState<'join' | 'create'>('join')
  const [displayName, setDisplayName] = useState('')
  const [joinCode, setJoinCode] = useState('')
  const [language, setLanguage] = useState<LanguageId>('python')

  const bareCode = joinCode.replace('-', '')
  const nameOk = displayName.trim().length > 0
  const canSubmit = nameOk && (mode === 'create' || bareCode.length === 8)

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit || busy) return
    if (mode === 'create') onCreate(displayName.trim(), language)
    else onJoin(bareCode, displayName.trim())
  }

  return (
    <div className="flex min-h-dvh items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center justify-center gap-2">
          <TerminalIcon className="size-5 text-amber-400" />
          <span className="text-lg font-semibold tracking-tight text-ink-050">OpCode</span>
          <span aria-hidden className="ml-0.5 h-4 w-[7px] animate-pulse bg-amber-400/80" />
        </div>

        <div className="mb-5 grid grid-cols-2 gap-1 rounded-md border border-ink-800 p-1">
          {(['join', 'create'] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              className={`rounded py-1.5 font-mono text-[11px] tracking-wide transition-colors ${
                mode === value
                  ? 'bg-ink-800 text-ink-050'
                  : 'text-ink-600 hover:text-ink-400'
              }`}
            >
              {value === 'join' ? 'join a session' : 'start a session'}
            </button>
          ))}
        </div>

        <form onSubmit={submit} className="space-y-4">
          <label className="block">
            <span className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-ink-600 uppercase">
              your name
            </span>
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={40}
              autoComplete="off"
              placeholder="Ada Lovelace"
              className="w-full rounded-md border border-ink-800 bg-card/40 px-3 py-2 text-[13px] text-ink-050 outline-none placeholder:text-ink-700 focus:border-ink-750"
            />
          </label>

          {mode === 'join' ? (
            <label className="block">
              <span className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-ink-600 uppercase">
                join code
              </span>
              <input
                value={joinCode}
                onChange={(e) => setJoinCode(formatCodeInput(e.target.value))}
                autoComplete="off"
                spellCheck={false}
                placeholder="ABCD-EFGH"
                className="tnum w-full rounded-md border border-ink-800 bg-card/40 px-3 py-2 text-center font-mono text-[15px] tracking-[0.2em] text-ink-050 outline-none placeholder:tracking-[0.2em] placeholder:text-ink-700 focus:border-ink-750"
              />
            </label>
          ) : (
            <div>
              <span className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-ink-600 uppercase">
                session language
              </span>
              <Select
                value={language}
                onValueChange={(next) => {
                  if (isLanguageId(next)) setLanguage(next)
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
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
          )}

          {error && (
            <p
              role="alert"
              className="rounded-md border border-red-900/60 bg-red-950/30 px-3 py-2 font-mono text-[11px] text-red-300"
            >
              {error}
            </p>
          )}

          <Button type="submit" disabled={!canSubmit || busy} className="w-full">
            {busy ? 'working…' : mode === 'create' ? 'Start session' : 'Join session'}
          </Button>
        </form>

        <p className="mt-6 text-center font-mono text-[10px] leading-relaxed text-ink-700">
          sessions live in memory and end when the server restarts
        </p>
      </div>
    </div>
  )
}
