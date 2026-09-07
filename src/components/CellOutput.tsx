import { cn } from '@/lib/utils'
import type { AppliedLimits, Cell, CellStatus } from '@/types'

/**
 * Program output is attacker-controlled text: a student can make their program
 * print anything at all, and every other student in the session may end up
 * looking at it.
 *
 * So it renders as TEXT and only ever as text — a React text child inside
 * <pre>, which escapes on the way in. No dangerouslySetInnerHTML, no ANSI-to-
 * HTML pass, no markdown, no linkification. If output ever needs colour, it
 * gets parsed into a structure first and each span rendered as a text child.
 * This holds for compile output too: a compiler echoes the student's source
 * back inside its diagnostics.
 */

type OutputTone = 'stdout' | 'stderr' | 'compile' | 'warn'

const TONE_TEXT: Record<OutputTone, string> = {
  stdout: 'text-ink-100',
  stderr: 'text-coral-400',
  compile: 'text-coral-400',
  warn: 'text-amber-400',
}

const TONE_LABEL: Record<OutputTone, string> = {
  stdout: 'text-ink-400',
  stderr: 'text-coral-400',
  compile: 'text-coral-400',
  warn: 'text-amber-400',
}

const TONE_DOT: Record<OutputTone, string> = {
  stdout: 'bg-green-400',
  stderr: 'bg-coral-400',
  compile: 'bg-coral-400',
  warn: 'bg-amber-400',
}

function Stream({
  label,
  tone,
  children,
}: {
  label: string
  tone: OutputTone
  children: string
}) {
  return (
    <div>
      <div className="flex items-center gap-1.5 px-3 pt-1.5">
        <span aria-hidden className={cn('size-1.5 rounded-full', TONE_DOT[tone])} />
        <span
          className={cn(
            'font-mono text-[10px] uppercase tracking-[0.14em]',
            TONE_LABEL[tone],
          )}
        >
          {label}
        </span>
      </div>
      <pre
        className={cn(
          'max-h-72 overflow-auto px-3 pt-1 pb-2.5',
          'font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words',
          TONE_TEXT[tone],
        )}
      >
        {children}
      </pre>
    </div>
  )
}

function Notice({ tone, children }: { tone: OutputTone; children: string }) {
  return (
    <div className="flex items-center gap-1.5 px-3 py-1.5">
      <span aria-hidden className={cn('size-1.5 rounded-full', TONE_DOT[tone])} />
      <span className={cn('font-mono text-[11px] tracking-wide', TONE_LABEL[tone])}>
        {children}
      </span>
    </div>
  )
}

function formatMemory(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * What to say when a limit stopped the program, phrased so the next thing the
 * student does is the right one. The numbers come from the result rather than
 * from constants here: this file has no business knowing what the limits are,
 * and a hardcoded "5s" quietly becomes a lie the day the server changes.
 *
 * `outputLimit` names no number because the output cap is enforced by the
 * container, not by the per-request budget the server sends, so it is not
 * ours to quote.
 */
function limitNotice(
  status: CellStatus,
  limits: AppliedLimits,
): string | null {
  switch (status) {
    case 'timeout':
      return `Timed out — killed after ${limits.runTimeoutMs / 1000}s of running.`
    case 'memoryLimit':
      return `Ran out of memory — killed at the ${formatMemory(limits.runMemoryBytes)} limit.`
    case 'outputLimit':
      return 'Printed too much output — stopped before it finished.'
    default:
      return null
  }
}

function Metrics({
  exitCode,
  cpuTime,
  memory,
}: {
  exitCode: number | null
  cpuTime: number | null
  memory: number | null
}) {
  const parts: string[] = []
  if (exitCode !== null) parts.push(`exit ${exitCode}`)
  if (cpuTime !== null) parts.push(`${cpuTime} ms cpu`)
  if (memory !== null && memory > 0) parts.push(formatMemory(memory))
  if (parts.length === 0) return null

  return (
    <div className="border-t border-ink-800/50 px-3 py-1">
      <span className="font-mono text-[10px] tracking-wide text-ink-600 select-none">
        {parts.join('  ·  ')}
      </span>
    </div>
  )
}

const SHELL = 'border-t border-ink-800/70 bg-ink-950/60'

export function CellOutput({
  cell,
}: {
  cell: Pick<Cell, 'status' | 'result' | 'errorMessage' | 'queuePosition'>
}) {
  if (cell.status === 'idle') {
    return (
      <div className="border-t border-ink-800/70 bg-ink-950/40 px-3 py-1.5">
        <span className="font-mono text-[11px] tracking-wide text-ink-600 select-none">
          no output
        </span>
      </div>
    )
  }

  /**
   * WAITING, and said in words rather than shown as a spinner.
   *
   * A queued run and a running one look identical if both are "a thing is
   * happening"; they are different facts and the student can act on the
   * difference. Being told how many people are ahead is also what keeps a slow
   * queue from reading as a broken one — a number that moves is evidence the
   * system is alive, and a number that stops is evidence the class is busy
   * rather than that an update went missing.
   */
  if (cell.status === 'queued') {
    return (
      <div className="border-t border-ink-800/70 bg-ink-950/40 px-3 py-1.5">
        <span className="font-mono text-[11px] tracking-wide text-ink-400 select-none">
          {cell.queuePosition && cell.queuePosition > 1
            ? `queued — ${cell.queuePosition - 1} ahead of you…`
            : 'queued…'}
        </span>
      </div>
    )
  }

  if (cell.status === 'running') {
    return (
      <div className="border-t border-ink-800/70 bg-ink-950/40 px-3 py-1.5">
        <span className="font-mono text-[11px] tracking-wide text-ink-400 select-none">
          running…
        </span>
      </div>
    )
  }

  // The backend never answered. Not the student's bug — say so plainly rather
  // than dressing it up as program output.
  if (cell.status === 'failed') {
    return (
      <div className={SHELL}>
        <Notice tone="stderr">
          {cell.errorMessage ?? 'Something went wrong running this cell.'}
        </Notice>
      </div>
    )
  }

  const result = cell.result
  if (!result) return null

  const notice = limitNotice(cell.status, result.limits)
  const hasCompileOutput = result.compileOutput.length > 0
  const hasStdout = result.stdout.length > 0
  const hasStderr = result.stderr.length > 0

  return (
    <div className={SHELL}>
      {notice !== null && <Notice tone="warn">{notice}</Notice>}

      {hasCompileOutput && (
        <Stream
          label={result.compileFailed ? 'compile error' : 'compile'}
          tone={result.compileFailed ? 'compile' : 'stdout'}
        >
          {result.compileOutput}
        </Stream>
      )}

      {hasStdout && (
        <Stream label="stdout" tone="stdout">
          {result.stdout}
        </Stream>
      )}

      {hasStderr && (
        <Stream label="stderr" tone="stderr">
          {result.stderr}
        </Stream>
      )}

      {/*
        After the streams, because it describes where they stop. Its own Notice
        rather than a line appended to the text: this is the server's statement
        that it cut the output, and a student's program must not be able to
        produce something indistinguishable from it by printing the same words.

        Names no size for the same reason limitNotice doesn't — the forwarding
        cap is the server's number and is not sent down, so quoting one here
        would be a guess that silently becomes wrong.
      */}
      {result.truncated && (
        <Notice tone="warn">
          Output was too long — only the first part is shown.
        </Notice>
      )}

      {notice === null && !hasCompileOutput && !hasStdout && !hasStderr && (
        <Notice tone="stdout">no output</Notice>
      )}

      <Metrics
        exitCode={result.exitCode}
        cpuTime={result.cpuTime}
        memory={result.memory}
      />
    </div>
  )
}
