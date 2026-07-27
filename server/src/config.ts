import 'dotenv/config'
import { z } from 'zod'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  PISTON_URL: z.url().default('http://localhost:2000'),
  CLIENT_ORIGIN: z.url().default('http://localhost:5173'),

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
} as const
