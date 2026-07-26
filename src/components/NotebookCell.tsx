import { memo, useCallback } from 'react'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  GitBranchIcon,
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
import { LANGUAGES } from '@/lib/languages'
import { cn } from '@/lib/utils'
import type { NotebookActions } from '@/state/useNotebook'
import { isForked, type Cell, type LanguageId } from '@/types'

interface NotebookCellProps {
  cell: Cell
  index: number
  total: number
  language: LanguageId
  /** Referentially stable, which is what lets the `memo` below actually bite. */
  actions: NotebookActions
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
}: NotebookCellProps) {
  const forked = isForked(cell)
  const meta = LANGUAGES[language]

  const handleChange = useCallback(
    (code: string) => actions.editCell(cell.id, code),
    [actions, cell.id],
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
              {/* Execution is wired to Judge0 in phase 2. */}
              <Button variant="run" size="sm" aria-label="Run cell">
                <PlayIcon />
                Run
              </Button>
            </TooltipTrigger>
            <TooltipContent>Run cell — not wired up yet</TooltipContent>
          </Tooltip>
        </div>
      </header>

      <CodeEditor
        cellId={cell.id}
        value={cell.code}
        language={language}
        onChange={handleChange}
      />

      <CellOutput cell={cell} />
    </article>
  )
})
