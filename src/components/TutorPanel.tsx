import { useState } from 'react'
import { Loader2Icon, SendIcon, XIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  MAX_TUTOR_QUESTION_LENGTH,
  outputForTutor,
  tutorFailureMessage,
} from '@/lib/tutor'
import { cn } from '@/lib/utils'
import type { TutorActions, TutorCellState, TutorPending } from '@/state/useTutor'

/**
 * The tutor, attached to one cell.
 *
 * ── Rendering ──────────────────────────────────────────────────────────────
 * A tutor reply is model output, and the model was steered by student text, so
 * the reply is attacker-influenced (T5). It renders as a React TEXT CHILD with
 * `white-space: pre-wrap` — never markdown, never `dangerouslySetInnerHTML`,
 * and NEVER a Monaco instance, even for code: Monaco's markdown path carries
 * the DOMPurify advisory recorded under Known limitations, and the rule since
 * Phase 3 is that text from anyone else never reaches an editor.
 * `tutor-render.test.ts` and the browser suite pin both properties.
 *
 * ── What it sends ──────────────────────────────────────────────────────────
 * The question, and — only if the student ticks the box — their last output.
 * Never the code: the server reads that from the student's own fork.
 */
export function TutorPanel({
  cellId,
  state,
  pending,
  actions,
  lastOutput,
  onClose,
}: {
  cellId: string
  state: TutorCellState | undefined
  pending: TutorPending | null
  actions: TutorActions
  /** This cell's last output as text, or null if it has never produced any. */
  lastOutput: string | null
  onClose: () => void
}) {
  const [question, setQuestion] = useState('')
  const [includeOutput, setIncludeOutput] = useState(false)

  const pendingHere = pending?.cellId === cellId
  const pendingElsewhere = pending !== null && !pendingHere
  const canAsk = pending === null && question.trim() !== ''

  const submit = () => {
    if (!canAsk) return
    actions.ask(
      cellId,
      question.trim(),
      includeOutput && lastOutput !== null ? outputForTutor(lastOutput) : null,
    )
    setQuestion('')
  }

  return (
    <section
      data-testid="tutor-panel"
      aria-label="Tutor"
      className="border-t border-ink-800/70 bg-ink-850/40 px-3 py-2.5"
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="font-mono text-[10px] tracking-[0.14em] text-cyan-400 uppercase">
          tutor
        </span>
        <span className="font-mono text-[10px] text-ink-600">
          hints, not answers · one question at a time
        </span>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="Close tutor"
          onClick={onClose}
          className="text-ink-600 transition-colors hover:text-ink-400"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>

      {state && state.exchanges.length > 0 && (
        <ol className="mb-2.5 space-y-2">
          {state.exchanges.map((exchange) => (
            <li key={exchange.askId} className="space-y-1">
              <p className="font-mono text-[11px] whitespace-pre-wrap text-ink-400">
                <span className="text-ink-600">you · </span>
                {exchange.question}
              </p>
              {exchange.reply !== undefined && (
                <p
                  data-testid="tutor-reply"
                  className="rounded-sm bg-card px-2 py-1.5 font-mono text-[12px] whitespace-pre-wrap text-ink-100"
                >
                  {exchange.reply}
                </p>
              )}
              {exchange.failure !== undefined && (
                <p role="status" className="font-mono text-[11px] text-amber-300">
                  {tutorFailureMessage(exchange.failure)}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}

      {pendingHere && (
        <div role="status" className="mb-2 flex items-center gap-2 font-mono text-[11px] text-ink-400">
          <Loader2Icon className="size-3 animate-spin" />
          {pending.status === 'queued'
            ? `waiting for the tutor — ${pending.position ?? '?'} ahead of you`
            : pending.status === 'thinking'
              ? 'the tutor is thinking… (this can take half a minute)'
              : 'sending…'}
          <button
            type="button"
            onClick={actions.cancel}
            className="ml-auto rounded-sm px-2 py-0.5 text-[10px] text-ink-600 transition-colors hover:text-ink-400"
          >
            cancel
          </button>
        </div>
      )}

      {pendingElsewhere && (
        <p className="mb-2 font-mono text-[11px] text-ink-600">
          the tutor is answering your question on another cell
        </p>
      )}

      <div className="flex items-end gap-2">
        <textarea
          aria-label="Question for the tutor"
          value={question}
          maxLength={MAX_TUTOR_QUESTION_LENGTH}
          rows={2}
          placeholder="What are you stuck on?"
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
          }}
          className={cn(
            'min-w-0 flex-1 resize-y rounded-sm border border-ink-800 bg-card px-2 py-1.5',
            'font-mono text-[12px] text-ink-100 placeholder:text-ink-600',
            'focus:border-ink-750 focus:outline-none',
          )}
        />
        <Button size="sm" variant="secondary" onClick={submit} disabled={!canAsk} aria-label="Ask the tutor">
          <SendIcon />
          Ask
        </Button>
      </div>

      {lastOutput !== null && (
        <label className="mt-1.5 flex items-center gap-1.5 font-mono text-[10px] text-ink-600">
          <input
            type="checkbox"
            checked={includeOutput}
            onChange={(event) => setIncludeOutput(event.target.checked)}
          />
          include my last output (only the tutor sees it)
        </label>
      )}
    </section>
  )
}
