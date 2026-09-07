import { config } from '../config.js'
import {
  MAX_JOB_BUDGET_MS,
  PISTON_RUNTIMES,
  limitsFor,
  type LanguageId,
} from './languages.js'
import type { ExecuteResponse, ExecutionOutcome } from './schema.js'

/**
 * The only module that knows where Piston lives. Nothing it throws carries the
 * URL, the upstream status text, or an upstream body — callers turn this into a
 * fixed generic 503.
 */
export class PistonUnavailableError extends Error {}

/**
 * Ceiling on our own HTTP call. Deliberately greater than the largest job
 * budget any language is granted, so it can never fire on a job that is still
 * inside its own limits: tripping this always means Piston is wedged, never
 * that the student's code was slow. That is what makes mapping it to a 503
 * unambiguous. The margin absorbs Piston's own per-job overhead — writing the
 * files out, spawning isolate, tearing the sandbox down.
 */
const UPSTREAM_TIMEOUT_MS = MAX_JOB_BUDGET_MS + 5_000

/**
 * A runaway `print` loop should not be able to wedge the browser tab.
 *
 * ── A TOTAL, across all three streams. It used to be per stream ────────────
 * This was `MAX_STREAM_BYTES`, applied to stdout, stderr and compile output
 * independently, so the real per-job ceiling was three times this number. That
 * never mattered while a result was one HTTP response body read by one client.
 * It matters now: a result is a broadcast to every connection its owner holds,
 * and a class finishing together turns 192 KB per job into megabytes of socket
 * writes. The inbound side is already capped (`maxHttpBufferSize`); the
 * outbound side had no ceiling at all.
 *
 * Renamed rather than redefined in place, because a constant whose name says
 * "stream" while it bounds a whole result is exactly the sort of overstated
 * name this file already apologises for elsewhere (see the UTF-16 note under
 * Known limitations).
 *
 * The 64 KB figure itself is unchanged, and so is the mechanism that matters:
 * truncation is measured by us and reported on a field the sandbox cannot
 * write, never as a marker appended to output a program could forge.
 */
const MAX_RESULT_BYTES = 64 * 1024

interface PistonStage {
  stdout?: string
  stderr?: string
  code?: number | null
  signal?: string | null
  memory?: number | null
  cpu_time?: number | null
  /** isolate's two-letter verdict: TO, OL, EL, RE, SG, XX. */
  status?: string | null
}

interface PistonExecuteResponse {
  run?: PistonStage
  compile?: PistonStage
}

interface ClampedResult {
  stdout: string
  stderr: string
  compileOutput: string
  truncated: boolean
}

/**
 * Caps the three streams against ONE shared budget, reporting the fact that
 * anything was cut OUT OF BAND.
 *
 * Truncation previously appended `… output truncated` to the stream itself,
 * which made the marker worthless as evidence: stdout is written by the
 * student's program, so a program that simply prints that line produces a
 * byte-identical response, and a program that legitimately overflows can be
 * made to look like it didn't by what it prints. There is no way to tell the
 * two apart downstream.
 *
 * The truncation flag is ours — derived from a length we measured, carried on a
 * field the sandbox cannot write — so the UI can state it as fact. Same rule as
 * the outcome classification: never derive a fact from a channel the untrusted
 * party controls.
 *
 * ── Why the budget is shared out smallest-first ────────────────────────────
 * A flat third each would be the obvious split and is worse in the case that
 * actually happens: a program printing a megabyte to stdout while writing forty
 * bytes of stderr would get its stderr kept (it fits) and its stdout cut at
 * 21 KB, throwing away 43 KB of budget the other streams had no use for.
 *
 * So each stream is offered an equal share of what REMAINS, smallest first.
 * Small streams take what they need and hand the rest on, and the large one
 * ends up with everything left over. The practical effect is the one worth
 * having: a short error message beside enormous output always survives intact,
 * because the thing a student needs to read is almost never the big stream.
 */
function clampAll(
  stdout: string,
  stderr: string,
  compileOutput: string,
): ClampedResult {
  const streams: { key: keyof ClampedResult; text: string }[] = [
    { key: 'stdout', text: stdout },
    { key: 'stderr', text: stderr },
    { key: 'compileOutput', text: compileOutput },
  ]

  // Smallest first, so each one only ever takes what it needs.
  const order = [...streams].sort((a, b) => a.text.length - b.text.length)

  const kept: Record<string, string> = {}
  let remaining = MAX_RESULT_BYTES
  let left = order.length
  let truncated = false

  for (const stream of order) {
    const share = Math.floor(remaining / left)
    const take = Math.min(stream.text.length, share)
    if (take < stream.text.length) truncated = true
    kept[stream.key] = stream.text.slice(0, take)
    remaining -= take
    left -= 1
  }

  return {
    stdout: kept.stdout ?? '',
    stderr: kept.stderr ?? '',
    compileOutput: kept.compileOutput ?? '',
    truncated,
  }
}

function nullableNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' ? value : null
}

/**
 * Piston's compile scripts are shell wrappers, and their own housekeeping
 * commands report failures onto the same stderr as the compiler. The gcc
 * script ends with an unconditional `chmod +x a.out`, so a failed compile —
 * which produced no binary — always trails its real diagnostics with:
 *
 *   chmod: cannot access 'a.out': No such file or directory
 *
 * The student never wrote anything called `a.out`, and this lands at the exact
 * moment they are trying to find their own mistake.
 *
 * Only trailing lines are stripped, and only ones naming a wrapper command, so
 * a diagnostic that merely mentions chmod mid-output survives. This is applied
 * to compile output alone: the compile stage runs the toolchain, never the
 * student's program, so nothing here can be their own printed text. Runtime
 * stderr is left completely untouched.
 */
const WRAPPER_NOISE = /^(chmod|rename|mv|cp|rm):\s/

/**
 * The final line `java` prints when single-file source launch fails to
 * compile. Anchored to end-of-output so a program that merely prints this text
 * mid-run is not mistaken for a compile failure.
 */
const JAVA_COMPILE_FAILURE = /(^|\n)error: compilation failed\s*$/

/**
 * Exit code bash reports for a child killed by SIGKILL: 128 + 9.
 *
 * This is how an out-of-memory kill reaches us, and why it cannot be detected
 * the way a timeout is. On a timeout isolate kills the *sandbox*, so Piston
 * reports `signal: SIGKILL` with a null exit code. On a memory-limit violation
 * the cgroup OOM killer instead kills the interpreter or binary from under
 * Piston's bash wrapper script; the wrapper survives, exits 137 of its own
 * accord, and Piston sees nothing but an ordinary non-zero exit — `signal` is
 * null and `status` is plain `RE`.
 */
const OOM_EXIT_CODE = 137

/**
 * Which limit stopped this stage, if any.
 *
 * `SG` (killed by a signal — a segfault, an abort) is deliberately NOT a
 * limit: that is the student's program crashing on its own, already described
 * by stderr and the exit code.
 */
function classifyStage(stage: PistonStage | undefined): ExecutionOutcome {
  if (!stage) return 'ok'
  switch (stage.status) {
    case 'TO':
      return 'timeout'
    // Piston uses a separate code per stream; both mean the same thing to a
    // student, who does not think of stdout and stderr as separate budgets.
    case 'OL':
    case 'EL':
      return 'outputLimit'
    case 'RE':
      return stage.code === OOM_EXIT_CODE ? 'memoryLimit' : 'ok'
    default:
      return 'ok'
  }
}

/**
 * The job-control line bash prints when the kernel kills the process it
 * launched:
 *
 *   /piston/packages/python/3.12.0/run: line 3:  3 Killed  python3.12 "$@"
 *
 * Two problems with showing this to a student. It names a path inside the
 * execution container and a wrapper script they did not write, which is an
 * internal detail leaking outward. And the part that carries any meaning — a
 * one-word reason like `Killed` or `Segmentation fault` — is buried in it.
 *
 * So the path prefix goes, always. The whole line goes when the outcome is
 * already a memory limit, because there the UI renders an explicit notice that
 * says the same thing in words the student can act on.
 */
const WRAPPER_KILL_LINE = /^\/piston\/packages\/\S+: line \d+:\s+\d+\s+(.*)$/

/**
 * What isolate itself prints onto the job's stderr when it aborts the sandbox,
 * which is how it stops a program that has printed past the output cap:
 *
 *   Sandbox keeper received fatal signal 6
 *
 * The student's own stderr can be sitting right next to this, so the line is
 * removed rather than the stream being discarded.
 */
const SANDBOX_KEEPER_LINE = /^Sandbox keeper received fatal signal \d+$/

/**
 * Removes the sandbox's own voice from a stream that is presented to the
 * student as their program's output.
 *
 * Only lines that no student program could have produced are touched, and only
 * when the outcome already explains what happened in the UI — so a program
 * that crashes on its own keeps every word of its diagnostics.
 */
function stripSandboxNoise(
  output: string,
  outcome: ExecutionOutcome,
): string {
  const kept: string[] = []
  for (const line of output.split('\n')) {
    if (outcome === 'outputLimit' && SANDBOX_KEEPER_LINE.test(line)) continue

    const match = WRAPPER_KILL_LINE.exec(line)
    if (match === null) {
      kept.push(line)
    } else if (outcome !== 'memoryLimit') {
      // Keep the reason ("Segmentation fault"), drop the container path and
      // the wrapper script the student never wrote.
      kept.push((match[1] ?? '').trim())
    }
  }
  return kept.join('\n')
}

function stripToolchainNoise(output: string): string {
  const lines = output.split('\n')
  let end = lines.length
  while (end > 0) {
    const line = lines[end - 1] ?? ''
    if (line.trim() === '' || WRAPPER_NOISE.test(line)) end--
    else break
  }
  const trimmed = lines.slice(0, end).join('\n')
  return trimmed.length > 0 ? `${trimmed}\n` : ''
}

export async function execute(
  code: string,
  language: LanguageId,
  /**
   * Cancels this call. Supplied by the queue when a student re-runs a cell that
   * is already running, or when their session ends underneath them.
   *
   * COMBINED with the upstream timeout rather than replacing it, so a cancel
   * cannot extend a job past the ceiling and a missing signal cannot remove it.
   * Aborting here frees the slot on our side; the sandbox is still bounded by
   * its own limits, which is what stops a cancelled job from running on unseen
   * inside Piston for longer than `MAX_JOB_BUDGET_MS`.
   *
   * Named `cancelSignal` rather than `signal` because this function already has
   * a `signal` — the kill signal Piston reports for the student's process. Two
   * unrelated meanings of the word in one scope is how a refactor picks the
   * wrong one.
   */
  cancelSignal?: AbortSignal,
): Promise<ExecuteResponse> {
  const runtime = PISTON_RUNTIMES[language]
  const limits = limitsFor(language)

  const deadline = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
  const abort = cancelSignal
    ? AbortSignal.any([cancelSignal, deadline])
    : deadline

  let response: Response
  try {
    response = await fetch(`${config.PISTON_URL}/api/v2/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: abort,
      body: JSON.stringify({
        language: runtime.language,
        version: runtime.version,
        files: [{ name: runtime.fileName, content: code }],
        run_timeout: limits.runTimeoutMs,
        run_memory_limit: limits.runMemoryBytes,
        compile_timeout: limits.compileTimeoutMs,
        compile_memory_limit: limits.compileMemoryBytes,
      }),
    })
  } catch (cause) {
    throw new PistonUnavailableError('Piston request failed', { cause })
  }

  if (!response.ok) {
    // Covers an uninstalled runtime too: Piston 400s on an unknown
    // language/version pair, which from the browser's side is the same class of
    // problem as Piston being down — the backend cannot run this right now.
    const detail = await response.text().catch(() => '<unreadable>')
    throw new PistonUnavailableError(
      `Piston responded ${response.status}: ${detail.slice(0, 500)}`,
    )
  }

  let payload: PistonExecuteResponse
  try {
    payload = (await response.json()) as PistonExecuteResponse
  } catch (cause) {
    throw new PistonUnavailableError('Piston returned malformed JSON', { cause })
  }

  const run = payload.run ?? {}
  const compile = payload.compile

  const signal = compile?.signal ?? run.signal ?? null

  // Which limit, if any, stopped this. Classified from Piston's own status
  // code rather than from `signal`, because the three limits do not all
  // present as a signal: only a timeout kills the sandbox and reports SIGKILL.
  // Reading SIGKILL as "timed out" therefore mislabelled an output-limit kill
  // as a timeout, and missed memory kills entirely (see OOM_EXIT_CODE).
  //
  // Compile is checked first: if compiling blew a limit, the run stage never
  // had a program to execute, so its verdict describes nothing.
  const compileOutcome = classifyStage(compile)
  const outcome =
    compileOutcome === 'ok' ? classifyStage(run) : compileOutcome

  const runCpu = nullableNumber(run.cpu_time)
  const compileCpu = nullableNumber(compile?.cpu_time)
  const cpuTime =
    runCpu === null && compileCpu === null ? null : (runCpu ?? 0) + (compileCpu ?? 0)

  let compileFailed = compile !== undefined && compile.code !== 0
  let compileOutput = compile
    ? stripToolchainNoise(`${compile.stdout ?? ''}${compile.stderr ?? ''}`)
    : ''
  // A failed compile produces no program, so there is no runtime error to
  // report. Piston still runs the (missing) binary and echoes the compiler's
  // diagnostics into run.stderr — forwarding that would show the student the
  // same error twice, the second time under a heading blaming their program
  // instead of their syntax.
  let stderr = compileFailed ? '' : stripSandboxNoise(run.stderr ?? '', outcome)

  // Java is the exception: Piston ships no compile script for it, because
  // `java Main.java` compiles at run time (single-file source launch, JEP 330).
  // So javac's diagnostics arrive as *runtime* stderr with no compile stage at
  // all, and a student whose code does not compile would be shown a syntax
  // error labelled as a crash in their program. Exit code alone cannot separate
  // the two — it is 1 for a compile failure and a thrown exception alike — but
  // the launcher ends a failed compilation with a marker line no stack trace
  // produces. The non-zero check guards the remaining false positive: a program
  // that merely prints the marker and then exits cleanly did in fact compile.
  if (
    language === 'java' &&
    run.code !== 0 &&
    JAVA_COMPILE_FAILURE.test(stderr)
  ) {
    compileFailed = true
    compileOutput = stderr
    stderr = ''
  }

  const clamped = clampAll(run.stdout ?? '', stderr, compileOutput)

  return {
    stdout: clamped.stdout,
    stderr: clamped.stderr,
    compileOutput: clamped.compileOutput,
    exitCode: nullableNumber(run.code),
    signal,
    cpuTime,
    memory: nullableNumber(run.memory),
    outcome,
    limits: {
      runTimeoutMs: limits.runTimeoutMs,
      runMemoryBytes: limits.runMemoryBytes,
    },
    compileFailed,
    // One flag for all three streams: the student is told their output was cut,
    // and which stream it was is visible from the output itself.
    truncated: clamped.truncated,
  }
}
