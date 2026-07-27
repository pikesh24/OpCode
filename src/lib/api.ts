import type { ExecutionOutcome, ExecutionResult } from '@/types'

const API_BASE = import.meta.env.VITE_API_URL ?? 'http://localhost:4000'

/**
 * Sits above the server's own 15s ceiling on its call to Piston, so a wedged
 * engine surfaces as the server's deliberate 503 rather than the browser giving
 * up first and showing a generic network error. This only fires if the server
 * process itself is gone.
 */
const CLIENT_TIMEOUT_MS = 20_000

/** Carries a message that is safe and useful to show a student. */
export class ExecutionError extends Error {}

export interface ExecuteOutcome {
  result: ExecutionResult
  outcome: ExecutionOutcome
}

interface ExecuteResponseBody extends ExecutionResult {
  outcome: ExecutionOutcome
}

/**
 * Runs a cell.
 *
 * Execution moved under a session in phase 3a, so this now needs an identity —
 * which is the whole point. The old unauthenticated route could only rate-limit
 * by IP address, and that meant thirty students behind one school NAT sharing a
 * single budget of twenty runs a minute.
 *
 * The request carries CODE AND NOTHING ELSE. Language is a property of the
 * session and the server reads it from there; sending it is now a 400 rather
 * than a value that gets ignored, so a student cannot run Python in a C++
 * lesson or probe which runtimes exist.
 */
export async function executeCell(
  sessionId: string,
  token: string,
  code: string,
  signal?: AbortSignal,
): Promise<ExecuteOutcome> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}/api/sessions/${sessionId}/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ code }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(CLIENT_TIMEOUT_MS)])
        : AbortSignal.timeout(CLIENT_TIMEOUT_MS),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    throw new ExecutionError('Could not reach the execution server.')
  }

  if (!response.ok) {
    if (response.status === 429) {
      throw new ExecutionError('Too many runs. Wait a moment and try again.')
    }
    if (response.status === 503) {
      throw new ExecutionError(
        'Code execution is temporarily unavailable. Please try again.',
      )
    }
    // The server does not distinguish an unknown session from an expired one or
    // from a token that is not ours, so neither can this.
    if (response.status === 404) {
      throw new ExecutionError('This session has ended. Rejoin to keep working.')
    }
    throw new ExecutionError('The execution server rejected this request.')
  }

  const body = (await response.json()) as ExecuteResponseBody
  const { outcome, ...result } = body
  return { result, outcome }
}
