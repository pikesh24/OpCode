/**
 * The trust boundary of this phase.
 *
 * The client is trusted with exactly one execution-related value: a friendly
 * language id. Everything Piston actually needs — runtime name, pinned version,
 * file name — is decided here and only here. A client that could send
 * `{ language, version }` directly could pin any installed runtime, probe which
 * runtimes exist, or fish for versions we have deliberately not upgraded to.
 *
 * Note that the friendly ids are NOT Piston's names: `cpp` is Piston's `c++`,
 * and Piston's `gcc` *package* installs runtimes called `c` and `c++`. Package
 * names, runtime names and our ids are three separate namespaces.
 */

export const LANGUAGE_IDS = [
  'python',
  'c',
  'cpp',
  'java',
  'javascript',
] as const

export type LanguageId = (typeof LANGUAGE_IDS)[number]

export interface PistonRuntime {
  language: string
  version: string
  /**
   * The name we send, which is NOT always the name the file ends up with.
   *
   * Piston names an unnamed file `file0.code`, so we always send something —
   * but three of these runtimes then append an extension themselves, and they
   * append it to whatever we sent rather than replacing what is there:
   *
   *   c    compile: `rename 's/$/\.c/'`     → we send `main`, becomes main.c
   *   c++  compile: `rename 's/$/\.cpp/'`   → we send `main`, becomes main.cpp
   *   java run:     `mv $1 $1.java`         → we send `Main`, becomes Main.java
   *
   * Sending `main.cpp` therefore produced `main.cpp.cpp`, which is the name
   * that shows up in every g++ diagnostic — the first thing a student reads
   * when their code will not compile.
   *
   * python and javascript pass the file straight to the interpreter with no
   * rename, so those two carry their real extension.
   */
  fileName: string
}

export const PISTON_RUNTIMES: Record<LanguageId, PistonRuntime> = {
  python: { language: 'python', version: '3.12.0', fileName: 'main.py' },
  c: { language: 'c', version: '10.2.0', fileName: 'main' },
  cpp: { language: 'c++', version: '10.2.0', fileName: 'main' },
  java: { language: 'java', version: '15.0.2', fileName: 'Main' },
  javascript: { language: 'javascript', version: '20.11.1', fileName: 'main.js' },
}

const MiB = 1024 * 1024

/**
 * The four budgets Piston accepts per request. Memory is in BYTES, time in ms.
 *
 * These live here, in version control, rather than in the container's
 * environment because container env survives nothing: recreating the container
 * silently drops whatever was not on that particular `docker run` line, and a
 * dropped memory limit fails open — Piston's own default is -1, unlimited.
 *
 * The container env vars are still worth setting, but as a *backstop* for
 * anything that reaches Piston without going through this server. Note the
 * direction of the interaction: a container-level limit is a CEILING, and
 * Piston rejects a request asking for more than it with a 400. So every value
 * below must stay at or under its container counterpart.
 */
export interface ExecutionLimits {
  runTimeoutMs: number
  runMemoryBytes: number
  compileTimeoutMs: number
  compileMemoryBytes: number
}

const DEFAULT_LIMITS: ExecutionLimits = {
  runTimeoutMs: 5_000,
  runMemoryBytes: 128 * MiB, // 134217728
  compileTimeoutMs: 10_000,
  compileMemoryBytes: 256 * MiB, // 268435456
}

/**
 * Per-language relaxations of the defaults. Empty today; this is where a
 * toolchain that genuinely needs a bigger budget than the rest goes — the JVM
 * being the expected first entry.
 *
 * Raising a value here is not sufficient on its own: if the matching container
 * env var is set to a lower number, Piston 400s the request rather than
 * clamping it. Raise the container ceiling first, then the entry here.
 */
const LIMIT_OVERRIDES: Partial<Record<LanguageId, Partial<ExecutionLimits>>> = {}

export function limitsFor(language: LanguageId): ExecutionLimits {
  return { ...DEFAULT_LIMITS, ...LIMIT_OVERRIDES[language] }
}

/**
 * The longest a single job can legitimately occupy Piston: the worst-case
 * compile plus the worst-case run, across every language. Derived rather than
 * written down so that adding an override above cannot leave the caller's
 * upstream timeout quietly cutting into a budget we ourselves granted.
 */
export const MAX_JOB_BUDGET_MS = Math.max(
  ...LANGUAGE_IDS.map(id => {
    const limits = limitsFor(id)
    return limits.compileTimeoutMs + limits.runTimeoutMs
  }),
)
