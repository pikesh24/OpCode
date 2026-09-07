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
  /**
   * Accepted by the server and waiting for a slot. NEW IN PHASE 3B-II.
   *
   * Distinct from `running` because they are different facts and a student
   * debugging a slow loop needs to know which one they are in: `queued` means
   * other people are ahead of you, `running` means your code is executing and
   * anything slow about it is yours. A single spinner covering both is the
   * failure T9 warns about in another form — a UI that looks identical whether
   * something is happening or not.
   */
  | 'queued'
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
 * `originalCode` is the teacher's canonical text for this cell AS IT WAS WHEN
 * THIS DOCUMENT WAS FORKED. `code` is what this client currently shows, and
 * while the two are equal the cell has not been touched since the fork. Fork
 * state is therefore derived, never stored — one less field that can drift out
 * of sync with reality.
 *
 * NOTE, because an earlier version of this comment promised otherwise: a
 * teacher's edit does NOT reach into a student's fork at all — not for
 * untouched cells, not for anything. Phase 3b-i settled that by giving students
 * a separate live view of the canonical notebook (`CanonicalPane`) rather than
 * merging teacher edits into sixty private documents. So there is no rule about
 * a diverged cell "refusing" teacher updates; there are no teacher updates to
 * refuse, and a student keeps their divergence by construction rather than by a
 * rule that has to be applied correctly for every action type.
 *
 * The consequence is that `originalCode` is a snapshot from join time and does
 * not track the teacher afterwards, which is what `cell/revert` reverts to.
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
  /**
   * Place in the execution queue, 1-based. Set only while `queued`.
   *
   * Shown so that waiting is legible rather than indistinguishable from being
   * stuck. The server sends it only when it changes for this participant, so a
   * number that stops moving means the class is genuinely busy — not that an
   * update was lost.
   */
  queuePosition?: number
  /**
   * The run this cell is currently waiting on, minted here and echoed by the
   * server.
   *
   * Its only job is to let this client ignore updates for a run it has already
   * superseded: re-running a cell mints a new token, so a late update carrying
   * the old one is dropped rather than overwriting the newer run's state. Same
   * role `actionId` plays on the document path, and the same rule — the server
   * decides nothing from it.
   */
  runId?: string
  /**
   * Text this browser had and the server replaced, kept so it can be offered
   * back.
   *
   * The server is authoritative, so a resync overwrites local text — and until
   * this field existed, that overwrite was unrecoverable: the reducer dropped
   * it, and Monaco's `setValue` destroys the undo stack along with the content,
   * so even Ctrl+Z could not reach it. A student who typed while their wifi was
   * down lost the work with an amber banner as the only warning.
   *
   * BOUNDED BY CONSTRUCTION: one slot per cell, overwritten by the most recent
   * rescue, and cleared as soon as the text is restored, dismissed, or
   * superseded by an acknowledged edit. It is a rescue buffer, not history.
   *
   * Populated only from text this client can prove it failed to send (see
   * `unsentEdits` in `useNotebook`), so a sibling tab's newer version replacing
   * this tab's older one does not masquerade as lost work.
   */
  rescued?: string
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
