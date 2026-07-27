import type { ExecutionOutcome, ExecutionResult, LanguageId } from '@/types'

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

export async function executeCell(
  code: string,
  language: LanguageId,
  signal?: AbortSignal,
): Promise<ExecuteOutcome> {
  // The request carries a friendly language id and nothing else. Runtime,
  // version and timeouts are the server's to decide.
  let response: Response
  try {
    response = await fetch(`${API_BASE}/api/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, language }),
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
    throw new ExecutionError('The execution server rejected this request.')
  }

  const body = (await response.json()) as ExecuteResponseBody
  const { outcome, ...result } = body
  return { result, outcome }
}
