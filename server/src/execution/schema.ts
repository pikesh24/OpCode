import { z } from 'zod'

/**
 * `.strict()` is load-bearing, not tidiness: it rejects a body that smuggles in
 * `version`, `run_timeout` or `files`, so an attempt to steer the runtime fails
 * at the edge with a 400 instead of being silently dropped. A silent drop would
 * work fine today and become a vulnerability the day someone spreads the body
 * into the Piston payload.
 *
 * `language` was removed in phase 3a and is now REJECTED rather than ignored.
 * Language is a property of the session, so the server reads it from the stored
 * session and the client has nothing to say about it. Accepting the field and
 * discarding it would have been the quiet option, and quietly discarding an
 * authorization-relevant input is how a field comes back to life later — some
 * refactor spreads the body, and suddenly a student in a C++ lesson can pick
 * their own runtime again. A 400 says plainly that this is not the client's to
 * set.
 */
export const executeRequestSchema = z
  .object({
    code: z.string().max(100_000),
  })
  .strict()

export type ExecuteRequest = z.infer<typeof executeRequestSchema>

/**
 * Why a job stopped, when it did not simply finish.
 *
 * These are the three limits we impose, and they are three genuinely different
 * things to tell a student: their program looped forever, it allocated too
 * much, or it printed too much. `ok` covers running to completion — including
 * exiting non-zero, which is the student's own bug and already fully described
 * by stderr and the exit code.
 *
 * Deliberately NOT derived on the client: the raw evidence for these is Piston
 * status codes and a bash exit code, which is exactly the sort of upstream
 * detail this response shape exists to keep out of the browser.
 */
export type ExecutionOutcome = 'ok' | 'timeout' | 'memoryLimit' | 'outputLimit'

/**
 * The limits this job actually ran under. Sent so the UI can say "killed at
 * 128 MB" without keeping its own copy of a number the server owns — the
 * duplicate-constant drift that hid the missing limits in the first place.
 */
export interface AppliedLimits {
  runTimeoutMs: number
  runMemoryBytes: number
}

/**
 * Why a job ended without producing a result.
 *
 * Distinct from `ExecutionOutcome`, and the difference is who is at fault. An
 * outcome describes a program that RAN — it finished, or it hit one of the
 * three limits, and either way the student has something to act on. These
 * describe a job that never produced an answer at all, which is the system's
 * problem and not the student's, and they are named separately so the UI can
 * never blame a student's code for a queue that was busy.
 */
export type JobFailureReason =
  | 'QUEUE_TIMEOUT'
  | 'CANCELLED'
  | 'SESSION_ENDED'
  | 'BACKEND_UNAVAILABLE'

/**
 * One update about one job, delivered to its owner and to nobody else.
 *
 * ── What is deliberately absent ────────────────────────────────────────────
 * There is no `participantId` and no `jobId` on this payload. The participant
 * is implied by the room it is delivered to, and the server's job id never
 * leaves the server at all — the client correlates on `runId`, which it minted
 * itself and which the server echoes without ever reading. So there is no
 * identifier here that a client could collect, guess, or replay at anything:
 * knowing every field of somebody else's update would not let you name their
 * job, because naming a job is not an operation this protocol has.
 */
export interface JobUpdate {
  /** The client's own correlation token, echoed back untouched. */
  runId: string
  /** Which cell this run belongs to, so a client can route it to a cell. */
  cellId: string
  status: 'queued' | 'running' | 'done' | 'failed'
  /** 1-based place in the queue. Present only on `queued`. */
  position?: number
  /** Present only on `done`. */
  result?: ExecuteResponse
  /** Present only on `failed`. */
  reason?: JobFailureReason
}

/** What we return. Deliberately not Piston's shape. */
export interface ExecuteResponse {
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
   * Derived server-side so the client never has to pattern-match on signal
   * names or status codes to decide what to render.
   */
  outcome: ExecutionOutcome
  limits: AppliedLimits
  compileFailed: boolean
  /**
   * True when we cut a stream at our own forwarding cap.
   *
   * A separate field rather than a marker appended to stdout, because stdout is
   * written by the student's program: a marker inside it can be forged by
   * printing it and hidden by not overflowing, so it proves nothing. This is
   * measured server-side and travels on a field no sandbox can reach.
   *
   * Distinct from `outcome: 'outputLimit'`, which is the sandbox KILLING a
   * program for printing too much. This is the program surviving while we
   * forward only part of what it said. Both can be true at once.
   */
  truncated: boolean
}
