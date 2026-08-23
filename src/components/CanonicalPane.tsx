import { BookOpenIcon, WifiOffIcon } from 'lucide-react'

import type { NotebookState } from '@/types'

/**
 * The teacher's notebook, live, beside the student's own copy.
 *
 * ── Why this is not Monaco ─────────────────────────────────────────────────
 * This is a security decision, not a styling one, and it is worth writing down
 * because "just reuse CodeEditor in readOnly mode" is the obvious move.
 *
 * `monaco-editor@0.56` depends on a vulnerable `dompurify` — four advisories,
 * the most serious being an `IN_PLACE` hook removal that leaves a detached
 * subtree executable, i.e. XSS. It is accepted rather than patched because the
 * only offered fix is a semver-major downgrade. What makes accepting it
 * reasonable today is a property of HOW MONACO IS USED: it is fed only the
 * local user's own document, so the DOMPurify path — hover cards and
 * suggest-widget documentation — carries nothing that came from another
 * participant.
 *
 * The security notes say in as many words that this changes in Phase 3b, "when
 * the teacher's text is pushed into every student's editor". Rendering this
 * pane outside Monaco is what stops that from becoming true: the teacher's text
 * arrives, and it reaches React text nodes, which escape it. One participant's
 * input never reaches another participant's Monaco instance.
 *
 * Two things fall out for free, both good: no second editor instance per cell
 * (Monaco is not cheap, and a class of sixty is not the place to double it),
 * and the lifecycle suite's editor count keeps meaning what it meant.
 */
export function CanonicalPane({
  canonical,
  connected,
}: {
  canonical: NotebookState
  connected: boolean
}) {
  return (
    <aside className="rounded-md border border-ink-800 bg-card/30">
      <header className="flex items-center gap-2 border-b border-ink-800 px-3 py-2">
        <BookOpenIcon className="size-3.5 text-cyan-400" />
        <span className="font-mono text-[11px] tracking-[0.14em] text-ink-400 uppercase">
          teacher
        </span>
        <span className="tnum ml-auto font-mono text-[10px] text-ink-600">
          {canonical.cells.length}{' '}
          {canonical.cells.length === 1 ? 'cell' : 'cells'}
        </span>
        {!connected && (
          <WifiOffIcon className="size-3 text-amber-400" aria-label="not connected" />
        )}
      </header>

      {canonical.cells.length === 0 ? (
        <p className="px-3 py-6 text-center font-mono text-[11px] text-ink-600">
          nothing yet
        </p>
      ) : (
        <ol className="divide-y divide-ink-800/60">
          {canonical.cells.map((cell, index) => (
            <li key={cell.id} className="px-3 py-2.5">
              <span className="tnum mb-1 block font-mono text-[10px] text-ink-700">
                [{index + 1}]
              </span>
              {/*
                A React text child, never `dangerouslySetInnerHTML` and never a
                Monaco model. This is the escape boundary, and it is the whole
                reason the pane exists in this form.
              */}
              <pre className="overflow-x-auto font-mono text-[12px] leading-relaxed whitespace-pre text-ink-300">
                {cell.code}
              </pre>
            </li>
          ))}
        </ol>
      )}
    </aside>
  )
}
