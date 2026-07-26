import { cn } from '@/lib/utils'
import type { Cell } from '@/types'

/**
 * Program output is attacker-controlled text: a student can make their program
 * print anything at all, and every other student in the session may end up
 * looking at it.
 *
 * So it renders as TEXT and only ever as text — a React text child inside
 * <pre>, which escapes on the way in. No dangerouslySetInnerHTML, no ANSI-to-
 * HTML pass, no markdown, no linkification. If output ever needs colour, it
 * gets parsed into a structure first and each span rendered as a text child.
 */
export function CellOutput({ cell }: { cell: Pick<Cell, 'output' | 'error'> }) {
  const hasError = typeof cell.error === 'string' && cell.error.length > 0
  const hasOutput = typeof cell.output === 'string' && cell.output.length > 0

  if (!hasError && !hasOutput) {
    return (
      <div className="border-t border-ink-800/70 bg-ink-950/40 px-3 py-1.5">
        <span className="font-mono text-[11px] tracking-wide text-ink-600 select-none">
          no output
        </span>
      </div>
    )
  }

  return (
    <div className="border-t border-ink-800/70 bg-ink-950/60">
      <div className="flex items-center gap-1.5 px-3 pt-1.5">
        <span
          aria-hidden
          className={cn(
            'size-1.5 rounded-full',
            hasError ? 'bg-coral-400' : 'bg-green-400',
          )}
        />
        <span
          className={cn(
            'font-mono text-[10px] uppercase tracking-[0.14em]',
            hasError ? 'text-coral-400' : 'text-ink-400',
          )}
        >
          {hasError ? 'stderr' : 'stdout'}
        </span>
      </div>
      <pre
        className={cn(
          'max-h-72 overflow-auto px-3 pt-1 pb-2.5',
          'font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words',
          hasError ? 'text-coral-400' : 'text-ink-100',
        )}
      >
        {hasError ? cell.error : cell.output}
      </pre>
    </div>
  )
}
