import { PlusIcon } from 'lucide-react'

import { NotebookCell } from '@/components/NotebookCell'
import { SessionToolbar } from '@/components/SessionToolbar'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LANGUAGES } from '@/lib/languages'
import { useNotebook } from '@/state/useNotebook'

/**
 * State lives here and only here.
 *
 * `useNotebook` owns the entire session document — the language plus the ordered
 * cells — and hands down (a) the current state and (b) one stable `actions`
 * object. Cells are pure renderers of a `Cell` plus that object; none of them
 * holds notebook state of its own, and none of them knows where the state came
 * from. That is the seam phase 3 needs: a socket-backed store can replace the
 * reducer behind `useNotebook` without a single component changing.
 */
export default function App() {
  const { notebook, actions } = useNotebook('python')
  const { cells, language } = notebook
  const meta = LANGUAGES[language]

  return (
    <TooltipProvider>
      <div className="min-h-dvh">
        <SessionToolbar
          language={language}
          cellCount={cells.length}
          onLanguageChange={actions.setLanguage}
          onAddCell={() => actions.addCell(null)}
        />

        <main className="mx-auto max-w-5xl px-4 pt-5 pb-24">
          <p className="mb-4 font-mono text-[11px] text-ink-600">
            <span className="text-ink-400">session</span> · every cell runs as{' '}
            <span className="text-cyan-400">
              {meta.label} ({meta.ext})
            </span>
          </p>

          {cells.length === 0 ? (
            <div className="rounded-md border border-dashed border-ink-800 bg-card/40 px-6 py-14 text-center">
              <p className="font-mono text-[13px] text-ink-400">
                this notebook has no cells
              </p>
              <Button
                variant="secondary"
                className="mt-4"
                onClick={() => actions.addCell(null)}
              >
                <PlusIcon />
                Add the first cell
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              {cells.map((cell, index) => (
                <NotebookCell
                  key={cell.id}
                  cell={cell}
                  index={index}
                  total={cells.length}
                  language={language}
                  actions={actions}
                />
              ))}
            </div>
          )}

          {cells.length > 0 && (
            <button
              type="button"
              onClick={() => actions.addCell(null)}
              className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-ink-800 py-2.5 font-mono text-[11px] text-ink-600 transition-colors hover:border-ink-750 hover:bg-card/50 hover:text-ink-400"
            >
              <PlusIcon className="size-3" />
              add cell
            </button>
          )}
        </main>
      </div>
    </TooltipProvider>
  )
}
