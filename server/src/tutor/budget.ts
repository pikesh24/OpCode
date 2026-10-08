/**
 * The tutor's budgets — fixed windows, kept HERE and not in a transport.
 *
 * `realtime/limits.ts` exists because the socket transport bypassed Express's
 * limiters, and the execute budget is still two counters (one per door) as a
 * result — a recorded limitation. The tutor does not repeat it: the budget is
 * consumed inside `askTutor`, below every transport, so a second door added
 * later would share this counter rather than get its own. Today there is only
 * one door; this is what keeps that from mattering.
 */

interface Window {
  count: number
  resetAt: number
}

const windows = new Map<string, Window>()

/** Above this many live windows, expired ones are swept on the next consume. */
const SWEEP_AT = 1_000

function sweep(now: number): void {
  for (const [key, window] of windows) {
    if (now >= window.resetAt) windows.delete(key)
  }
}

/**
 * Takes `amount` from every key's window, ALL OR NOTHING: if any key would go
 * over, nothing is taken. Unlike the action budget (which charges the session
 * tier even on a refused attempt), a refused ask produced no generation, so it
 * has cost the server nothing worth charging for.
 */
export function tryConsume(
  keys: { key: string; limit: number }[],
  windowMs: number,
  amount = 1,
  now = Date.now(),
): boolean {
  if (windows.size > SWEEP_AT) sweep(now)

  const current = keys.map(({ key, limit }) => {
    let window = windows.get(key)
    if (!window || now >= window.resetAt) {
      window = { count: 0, resetAt: now + windowMs }
      windows.set(key, window)
    }
    return { window, limit }
  })

  if (current.some(({ window, limit }) => window.count + amount > limit)) return false
  for (const { window } of current) window.count += amount
  return true
}

/** For tests, which must not inherit each other's counts. */
export function resetTutorBudgets(): void {
  windows.clear()
}
