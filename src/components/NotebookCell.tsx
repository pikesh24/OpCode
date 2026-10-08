import { memo, useCallback, useState } from 'react'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  GitBranchIcon,
  GraduationCapIcon,
  Loader2Icon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { CellOutput } from '@/components/CellOutput'
import { CodeEditor } from '@/components/CodeEditor'
import { TutorPanel } from '@/components/TutorPanel'
import { LANGUAGES } from '@/lib/languages'
import { cn } from '@/lib/utils'
import type { NotebookActions } from '@/state/useNotebook'
import type { TutorActions, TutorCellState, TutorPending } from '@/state/useTutor'
import { isForked, type Cell, type LanguageId } from '@/types'

interface NotebookCellProps {
  cell: Cell
  index: number
  total: number
  language: LanguageId
  /** Referentially stable, which is what lets the `memo` below actually bite. */
  actions: NotebookActions
  /** This cell's tutor conversation, if any. Changes only when THIS cell's does. */
  tutor: TutorCellState | undefined
  tutorPending: TutorPending | null
  /** Referentially stable, like `actions`. */
  tutorActions: TutorActions
}

function IconAction({
  label,
  onClick,
  disabled,
  variant = 'ghost',
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  variant?: 'ghost' | 'destructive'
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={variant}
          size="icon-sm"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export const NotebookCell = memo(function NotebookCell({
  cell,
  index,
  total,
  language,
  actions,
  tutor,
  tutorPending,
  tutorActions,
}: NotebookCellProps) {
  const [tutorOpen, setTutorOpen] = useState(false)
  const forked = isForked(cell)
  const meta = LANGUAGES[language]
  // Both states disable Run for the same reason — this cell already has a job
  // with the server — even though they say different things to the student.
  const running = cell.status === 'running' || cell.status === 'queued'

  const handleChange = useCallback(
    (code: string) => actions.editCell(cell.id, code),
    [actions, cell.id],
  )

  const handleRun = useCallback(
    () => actions.runCell(cell.id, cell.code),
    [actions, cell.id, cell.code],
  )

  return (
    <article
      className={cn(
        'group overflow-hidden rounded-md border border-l-2 border-ink-800',
        'bg-card shadow-panel transition-colors',
        'focus-within:border-ink-750',
        // The left edge is the fork indicator: ambient, always visible, and
        // needs no space of its own.
        forked
          ? 'border-l-violet-300/70 focus-within:border-l-violet-300'
          : 'border-l-ink-750 focus-within:border-l-amber-500/70',
      )}
    >
      <header className="flex h-8 items-center gap-2 border-b border-ink-800/70 bg-ink-850/60 pr-1.5 pl-2.5">
        <span className="tnum font-mono text-[11px] text-ink-600 select-none">
          {String(index + 1).padStart(2, '0')}
        </span>
        <span className="font-mono text-[10px] tracking-[0.14em] text-ink-600 uppercase select-none">
          {meta.short}
        </span>

        {forked && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className={cn(
                  'flex items-center gap-1 rounded-sm px-1.5 py-0.5',
                  'bg-violet-300/10 font-mono text-[10px] tracking-wide text-violet-300',
                )}
              >
                <GitBranchIcon className="size-2.5" />
                forked
              </span>
            </TooltipTrigger>
            <TooltipContent>
              Private fork — your edits stay yours
            </TooltipContent>
          </Tooltip>
        )}

        <div className="flex-1" />

        <div className="flex items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          {forked && (
            <IconAction
              label="Restore original code"
              onClick={() => actions.revertCell(cell.id)}
            >
              <RotateCcwIcon />
            </IconAction>
          )}
          <IconAction
            label="Move cell up"
            onClick={() => actions.moveCell(cell.id, 'up')}
            disabled={index === 0}
          >
            <ArrowUpIcon />
          </IconAction>
          <IconAction
            label="Move cell down"
            onClick={() => actions.moveCell(cell.id, 'down')}
            disabled={index === total - 1}
          >
            <ArrowDownIcon />
          </IconAction>
          <IconAction
            label={tutorOpen ? 'Hide the tutor' : 'Ask the tutor about this cell'}
            onClick={() => setTutorOpen((open) => !open)}
          >
            <GraduationCapIcon />
          </IconAction>
          <IconAction
            label="Insert cell below"
            onClick={() => actions.addCell(cell.id)}
          >
            <PlusIcon />
          </IconAction>
          <IconAction
            label="Delete cell"
            variant="destructive"
            onClick={() => actions.deleteCell(cell.id)}
          >
            <Trash2Icon />
          </IconAction>

          <span aria-hidden className="mx-1 h-4 w-px bg-ink-800" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="run"
                size="sm"
                aria-label="Run cell"
                onClick={handleRun}
                disabled={running}
              >
                {running ? (
                  <Loader2Icon className="animate-spin" />
                ) : (
                  <PlayIcon />
                )}
                {running ? 'Running' : 'Run'}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {running ? 'Running…' : `Run this cell as ${meta.label}`}
            </TooltipContent>
          </Tooltip>
        </div>
      </header>

      {cell.rescued !== undefined && (
        <RescueBar
          text={cell.rescued}
          onRestore={() => actions.restoreRescued(cell.id, cell.rescued!)}
          onDiscard={() => actions.discardRescued(cell.id)}
        />
      )}

      <CodeEditor
        cellId={cell.id}
        value={cell.code}
        language={language}
        onChange={handleChange}
      />

      <CellOutput cell={cell} />

      {tutorOpen && (
        <TutorPanel
          cellId={cell.id}
          state={tutor}
          pending={tutorPending}
          actions={tutorActions}
          lastOutput={lastOutputOf(cell)}
          onClose={() => setTutorOpen(false)}
        />
      )}
    </article>
  )
})

/** Everything the last run printed, as one string, or null if it never ran. */
function lastOutputOf(cell: Cell): string | null {
  const result = cell.result
  if (!result) return null
  return [result.compileOutput, result.stdout, result.stderr].filter(Boolean).join('\n')
}

/**
 * The offer to put back text a resync overwrote.
 *
 * ── Why this is a bar and not a toast ──────────────────────────────────────
 * It is attached to the cell it concerns and it does not disappear on its own.
 * A toast for "we replaced your work" is a notification the student can miss by
 * looking away, and the thing being announced is unrecoverable once dismissed.
 * This stays until they answer it.
 *
 * ── Why the text is shown ──────────────────────────────────────────────────
 * So the choice can be made without taking it. "Restore what you typed" with no
 * preview asks someone to gamble their current cell contents on a description.
 * Rendered as a React text node in a `<pre>`, never into Monaco — the same
 * reason `CanonicalPane` does: this string came off the wire.
 */
function RescueBar({
  text,
  onRestore,
  onDiscard,
}: {
  text: string
  onRestore: () => void
  onDiscard: () => void
}) {
  return (
    <div
      role="status"
      className="border-b border-amber-500/25 bg-amber-500/5 px-3 py-2"
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-[11px] text-amber-300">
          your unsaved text was replaced by the server
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onRestore}
          className="rounded-sm border border-amber-400/40 px-2 py-0.5 font-mono text-[10px] text-amber-200 transition-colors hover:bg-amber-400/10"
        >
          restore
        </button>
        <button
          type="button"
          onClick={onDiscard}
          className="rounded-sm px-2 py-0.5 font-mono text-[10px] text-ink-600 transition-colors hover:text-ink-400"
        >
          discard
        </button>
      </div>
      <pre className="mt-1.5 max-h-24 overflow-auto font-mono text-[11px] whitespace-pre text-ink-400">
        {text}
      </pre>
    </div>
  )
}
