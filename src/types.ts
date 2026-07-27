/** Language is a property of the SESSION, not of an individual cell. */
export type LanguageId = 'python' | 'c' | 'cpp' | 'java' | 'javascript'

/**
 * Which limit stopped a job, as decided by the server. Mirrors the server's
 * `ExecutionOutcome`; every value other than `ok` is also a `CellStatus`, so a
 * finished run maps straight across without a lookup table.
 */
export type ExecutionOutcome = 'ok' | 'timeout' | 'memoryLimit' | 'outputLimit'

/**
 * Where a cell is in the execute cycle.
 *
 * The three limit states and `failed` are separate on purpose, because they
 * are separate problems. `timeout`, `memoryLimit` and `outputLimit` all mean
 * the student's program was killed — their bug — but for three different
 * reasons that need three different fixes, and telling someone who printed a
 * megabyte that they "timed out" sends them optimising a loop that is fine.
 * `failed` means we never got an answer out of the backend: our problem, not
 * theirs. A single "error" state would tell the student to go debug working
 * code.
 */
export type CellStatus =
  | 'idle'
  | 'running'
  | 'done'
  | 'timeout'
  | 'memoryLimit'
  | 'outputLimit'
  | 'failed'

/** The limits the server actually applied to this run. */
export interface AppliedLimits {
  /** Milliseconds. */
  runTimeoutMs: number
  /** Bytes. */
  runMemoryBytes: number
}

/** The server's normalised execution result. Never Piston's raw payload. */
export interface ExecutionResult {
  stdout: string
  stderr: string
  compileOutput: string
  exitCode: number | null
  signal: string | null
  /** Milliseconds. */
  cpuTime: number | null
  /** Bytes. */
  memory: number | null
  /**
   * What this run was allowed. Comes down the wire rather than being a
   * constant here, so the numbers a student is shown cannot drift away from
   * the ones actually enforced.
   */
  limits: AppliedLimits
  compileFailed: boolean
  /**
   * True when the server cut the output at its forwarding cap. Mirrors the
   * server's `truncated`.
   *
   * Rendered as a Notice, never as part of the output text — the whole point of
   * this field is that it is the server's word and not the program's, so it
   * must not be shown in a way a program could imitate.
   */
  truncated: boolean
}

/**
 * A single notebook cell.
 *
 * `originalCode` is the teacher's canonical text for this cell. `code` is what
 * this client currently shows. While they are equal the cell is still tracking
 * the teacher; once they diverge the cell is a PRIVATE FORK and (from phase 3)
 * must stop accepting teacher updates so the student's work is never
 * overwritten. Fork state is therefore derived, never stored — one less field
 * that can drift out of sync with reality.
 */
export interface Cell {
  id: string
  code: string
  originalCode: string
  status: CellStatus
  /**
   * Present for `done` and for all three limit states — a killed program still
   * reports whatever it managed to produce before it was stopped.
   */
  result?: ExecutionResult
  /** Set only for `failed`. Our own copy, never a message from the server. */
  errorMessage?: string
}

/**
 * The whole replicated document. Phase 3 replaces the local reducer that owns
 * this with one fed by socket events; the shape does not change.
 */
export interface NotebookState {
  language: LanguageId
  cells: Cell[]
}

/** True once this client has diverged from the teacher's version of the cell. */
export function isForked(cell: Cell): boolean {
  return cell.code !== cell.originalCode
}
