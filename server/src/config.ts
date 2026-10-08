import { fileURLToPath } from 'node:url'

import dotenv from 'dotenv'
import { z } from 'zod'

/**
 * `server/.env`, located from this file rather than from the working directory.
 *
 * `dotenv/config` reads `.env` from `process.cwd()`, so the same server started
 * from the repo root instead of `server/` found no file, raised no error, and
 * quietly took every default below — a LAN test then saw
 * `Access-Control-Allow-Origin: http://localhost:5173` with the right value
 * sitting in `server/.env`. `../.env` holds from both `src/` and `dist/`. A
 * missing file is still not an error: a deployment injects real environment
 * variables, and those win over the file either way.
 */
dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) })

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * True when a URL names this machine and nothing else.
 *
 * Exported so the rule can be tested without booting a process that would
 * `exit(1)` on failure. See `OLLAMA_URL` for why it exists.
 */
export function isLoopbackUrl(value: string): boolean {
  let host: string
  try {
    host = new URL(value).hostname
  } catch {
    return false
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  PISTON_URL: z.url().default('http://localhost:2000'),
  CLIENT_ORIGIN: z.url().default('http://localhost:5173'),

  /**
   * The local model server the AI tutor talks to. MUST BE LOOPBACK.
   *
   * Ollama's API has no authentication. Anything that can reach this port can
   * generate text with none of the tutor's controls in the way, pull models
   * until the disk fills, delete them, or replace the model behind the tag the
   * tutor uses (T7). With no API key in this design, the only credential is
   * being able to connect — so the defence is that only this machine can, and
   * the tutor runs on the same host as this server for exactly that reason.
   *
   * Validated rather than documented, because the failure is silent: a
   * `0.0.0.0` binding and a LAN address here would work perfectly and expose
   * the model to every laptop in the room. A non-loopback value refuses to
   * boot. This checks OUR side of the connection only; Ollama's own binding
   * (`OLLAMA_HOST`) and `OLLAMA_NO_CLOUD=1` live on the Ollama process and are
   * set by `scripts/start-ollama.ps1`, not readable from here.
   */
  OLLAMA_URL: z
    .url()
    .default('http://127.0.0.1:11434')
    .refine(isLoopbackUrl, {
      message: 'OLLAMA_URL must be a loopback address (127.0.0.1, localhost or [::1]).',
    }),

  /**
   * How many proxy hops to trust in front of this server, as Express's
   * `trust proxy` number. DEFAULT 0 — trust nothing.
   *
   * This value is a rate-limiting control, not a plumbing detail, and it fails
   * badly in both directions:
   *
   *   too low  — behind a reverse proxy, `req.ip` is the proxy for every
   *              request, so every per-IP limit collapses to one shared bucket
   *              and the first busy classroom locks out everyone else.
   *   too high — Express walks further up `X-Forwarded-For` than there are real
   *              proxies, into the part of the header the CLIENT wrote. An
   *              attacker then picks a fresh `req.ip` per request by prepending
   *              a made-up address, and every per-IP limit becomes decorative.
   *
   * There is no safe guess, which is why this is required configuration with
   * the paranoid default rather than `true`. Set it to the exact number of
   * proxies you actually run.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

  /**
   * Idle timeout. A session dies this long after its last activity — the clock
   * is `updatedAt`, so an active classroom never expires under its own users.
   */
  SESSION_IDLE_TTL_MS: z.coerce.number().int().positive().default(4 * HOUR),

  /**
   * Absolute ceiling regardless of activity, so a session left open by a script
   * cannot live forever and hold its join code out of circulation.
   */
  SESSION_MAX_LIFETIME_MS: z.coerce.number().int().positive().default(12 * HOUR),

  /** How often the sweeper reaps expired sessions. See `session/service.ts`. */
  SESSION_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(MINUTE),

  /**
   * How many execution jobs this application will let run at once.
   *
   * ── This is NOT `PISTON_MAX_CONCURRENT_JOBS`, and the distinction matters ──
   * That one is the Piston container's own env var, and it defaults to 64. This
   * one is the ceiling THIS server enforces before a job is ever sent upstream.
   * They are two different numbers with a relationship — this must stay at or
   * under the container's — and giving them one name is the drift bug that
   * `ACTION_LIMIT_PER_PARTICIPANT` and `JOIN_FAILURE_LIMIT` are both structured
   * to prevent. No test can assert the relationship, because the container's
   * value is not readable from here; `.env.example` carries it in prose, which
   * is the weakest link in this argument and is worth knowing about.
   *
   * ── Why 8 ──────────────────────────────────────────────────────────────────
   * The binding constraint is memory, and the worst case is compiling: 256 MiB
   * per job (`languages.ts`), against a WSL2 VM holding 4 GB in the development
   * environment. 4 GB / 256 MiB = 16 jobs before the VM is exhausted, so 8 is
   * half of the hard ceiling — leaving room for Piston itself, this process, and
   * the OS. Left at Piston's default of 64 the arithmetic is 64 x 256 MiB = 16
   * GB against a 4 GB VM, which is the gap recorded under T2 in `security.md`.
   *
   * It is not merely conservative: 30 students each running one job at 8-way
   * concurrency is four job-slots of waiting, a handful of seconds. The queue in
   * front of this makes the wait fair; this number makes it survivable.
   */
  MAX_CONCURRENT_JOBS: z.coerce.number().int().positive().max(64).default(8),

  /**
   * How many jobs one participant may have WAITING, on top of the one they may
   * have running.
   *
   * Small on purpose, and it is not the control that protects the honest
   * student. A re-run of a cell that is already queued REPLACES that queued job
   * rather than consuming another slot (see `execution/queue.ts`), so the
   * mistyped-and-fix-it case — the one a submit cap would otherwise strand —
   * never reaches this limit at all. Getting here requires four different cells
   * pending at once, which is a script or a misunderstanding, not a person
   * correcting a typo.
   *
   * It also bounds memory: each waiting job holds a snapshot of the cell's code,
   * up to `MAX_CELL_CODE_LENGTH`. Sixty seats x four held jobs x 100 KB is about
   * 24 MB of worst-case queue, which is a number worth being able to state.
   */
  MAX_QUEUED_PER_PARTICIPANT: z.coerce.number().int().positive().default(3),

  /**
   * How long a job may WAIT before it is dropped unrun.
   *
   * A job that outlives the student's attention is worse than no job: it
   * occupies a slot, runs code nobody is looking at any more, and delivers an
   * answer to a question that was asked minutes ago. Thirty seconds is far
   * beyond the expected wait (four job-slots, a few seconds) and well short of
   * the point where a result stops meaning anything.
   *
   * Dropping is reported to the student as a distinct outcome inviting them to
   * run it again. That invitation is safe — and does NOT repeat T9 — because
   * the retry is a person clicking a button, bounded by human speed and by the
   * execute budget that is consumed before admission. The CLIENT never retries
   * on its own; see `useNotebook`.
   */
  MAX_QUEUE_WAIT_MS: z.coerce.number().int().positive().default(30_000),
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  // Refusing to boot beats booting with a bad PISTON_URL and turning every
  // execution into a 503 that looks like Piston is down.
  console.error('Invalid environment:', z.flattenError(parsed.error).fieldErrors)
  process.exit(1)
}

export const config = {
  ...parsed.data,
  PISTON_URL: parsed.data.PISTON_URL.replace(/\/+$/, ''),
  OLLAMA_URL: parsed.data.OLLAMA_URL.replace(/\/+$/, ''),
} as const
