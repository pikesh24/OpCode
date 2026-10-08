import { fileURLToPath } from 'node:url'

import dotenv from 'dotenv'

// `server/.env`, located from this file rather than from the working directory
// — the same reasoning, and the same failure if it is not, as `src/config.ts`.
dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) })

/**
 * Distinguishes "this environment cannot run these tests" from "these tests
 * found a bug".
 *
 * Some of what this suite asserts can only be checked against a real execution
 * engine — you cannot verify that an OOM kill is classified as `memoryLimit`
 * without actually running out of memory. Those tests need the Piston container
 * up, and when it is not, the resulting failure would be a lie: it looks like
 * the classifier broke when in fact Docker is off.
 *
 * So they skip, loudly, with the reason printed. A skip is reported as a skip
 * rather than folded into a green run, which keeps `npm test` from overstating
 * what it checked.
 *
 * CI should not be allowed to quietly skip its way to green, so setting
 * REQUIRE_PISTON=1 converts an unavailable engine from a skip into a failure.
 */
export const REQUIRE_PISTON = process.env.REQUIRE_PISTON === '1'

export interface Preflight {
  ok: boolean
  reason: string
}

/** The URL the server itself would use, `.env` included. */
export const PISTON_URL = (
  process.env.PISTON_URL ?? 'http://localhost:2000'
).replace(/\/+$/, '')

export async function probePiston(): Promise<Preflight> {
  let response: Response
  try {
    response = await fetch(`${PISTON_URL}/api/v2/runtimes`, {
      signal: AbortSignal.timeout(3_000),
    })
  } catch {
    return {
      ok: false,
      reason: `Cannot reach Piston at ${PISTON_URL}. Is the Docker container running?`,
    }
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: `Piston at ${PISTON_URL} answered HTTP ${response.status}.`,
    }
  }

  const runtimes = (await response.json().catch(() => null)) as
    | { language: string }[]
    | null

  if (!Array.isArray(runtimes) || runtimes.length === 0) {
    return {
      ok: false,
      reason: `Piston at ${PISTON_URL} is up but has no language runtimes installed.`,
    }
  }

  return {
    ok: true,
    reason: `Piston at ${PISTON_URL} — ${runtimes.length} runtimes installed.`,
  }
}

const RULE = '─'.repeat(74)

/** Prints why a suite is being skipped, so a skip is never mistaken for a pass. */
export function reportPreflight(suite: string, pre: Preflight): void {
  if (pre.ok) return
  console.warn(
    [
      '',
      RULE,
      `SKIPPED (environment, not a regression): ${suite}`,
      `  ${pre.reason}`,
      '',
      '  These tests execute real code and need the Piston container.',
      '  Start it, or re-run with REQUIRE_PISTON=1 to turn this into a failure.',
      RULE,
      '',
    ].join('\n'),
  )
}
