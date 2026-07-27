/**
 * Says whether the API server is up, in the same shape as the browser and
 * Piston preflights.
 *
 * The browser suite needs this as of phase 3a, and that is a genuine change to
 * what it depends on rather than an accident: the notebook is now reached
 * THROUGH a session, so there is no notebook to mount without a server to
 * create one. Driving the real gate is also worth something on its own — it is
 * the only test that exercises the create flow the way a teacher does.
 *
 * As everywhere else in this repo, an unavailable dependency is a loud skip and
 * never a quiet pass, and REQUIRE_API=1 turns the skip into a failure so CI
 * cannot skip its way to green.
 */

export const REQUIRE_API = process.env.REQUIRE_API === '1'

export const API_URL = (process.env.VITE_API_URL ?? 'http://localhost:4000').replace(
  /\/+$/,
  '',
)

export interface Preflight {
  ok: boolean
  reason: string
}

export async function probeApi(): Promise<Preflight> {
  let response: Response
  try {
    response = await fetch(`${API_URL}/api/health`, {
      signal: AbortSignal.timeout(3_000),
    })
  } catch {
    return {
      ok: false,
      reason: `Cannot reach the API server at ${API_URL}. Start it with \`npm run dev\` in server/.`,
    }
  }

  if (!response.ok) {
    return { ok: false, reason: `API server at ${API_URL} answered HTTP ${response.status}.` }
  }

  return { ok: true, reason: `API server at ${API_URL} is up.` }
}
