import { config } from '../config.js'
import {
  TUTOR_GENERATION_TIMEOUT_MS,
  TUTOR_KEEP_ALIVE,
  TUTOR_MODEL,
  TUTOR_MODEL_DIGEST,
  TUTOR_OPTIONS,
} from './config.js'

/**
 * The one module that talks to the model server.
 *
 * Same contract as `execution/piston.ts`: nothing thrown from here carries the
 * upstream URL, status text or body outward. Ollama's own errors are specific
 * and internal — step 0 saw "model requires more system memory (5.5 GiB) than
 * is available (3.3 GiB)" — and a student is told only that the tutor is
 * unavailable. The detail goes to the server log.
 */
export class TutorUnavailableError extends Error {}

export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

/**
 * What a generation produces, and ALL it produces.
 *
 * An allowlist, built field by field from the response. Ollama's message can
 * carry more than `content` — a model that "thinks" returns a `thinking` field,
 * which is the model working the problem out in full before it answers. That
 * field is never read, so it can never be forwarded: a reasoning trace is
 * precisely where a complete solution would sit.
 */
export interface Generation {
  content: string
  promptTokens: number
  replyTokens: number
  durationMs: number
}

const url = (path: string): string => `${config.OLLAMA_URL}${path}`

/**
 * Whether the tag resolves to the pinned, local weights.
 *
 * `/api/tags` lists only models with local weights plus any cloud stubs, so the
 * check is: the tag exists, its digest is the one every measurement was taken
 * against, and it carries no remote host. A failure names the reason for the
 * LOG; callers turn it into a generic unavailability.
 */
export async function verifyModel(
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let body: unknown
  try {
    const response = await fetch(url('/api/tags'), {
      signal: signal ?? AbortSignal.timeout(5_000),
    })
    if (!response.ok) return { ok: false, reason: `tags answered HTTP ${response.status}` }
    body = await response.json()
  } catch (err) {
    return { ok: false, reason: `model server unreachable: ${(err as Error).message}` }
  }

  const models = (body as { models?: unknown }).models
  if (!Array.isArray(models)) return { ok: false, reason: 'tags response has no model list' }

  const entry = models.find(
    (m): m is Record<string, unknown> =>
      typeof m === 'object' && m !== null && (m as { name?: unknown }).name === TUTOR_MODEL,
  )
  if (!entry) return { ok: false, reason: `${TUTOR_MODEL} is not installed` }
  if (entry.remote_host !== undefined || entry.remote_model !== undefined) {
    return { ok: false, reason: `${TUTOR_MODEL} resolves to a remote (cloud) model` }
  }
  if (entry.digest !== TUTOR_MODEL_DIGEST) {
    return {
      ok: false,
      reason: `${TUTOR_MODEL} digest is ${String(entry.digest)}, pinned ${TUTOR_MODEL_DIGEST}`,
    }
  }
  return { ok: true }
}

/**
 * One generation. Non-streaming, on purpose.
 *
 * A streamed reply reaches the student a token at a time, which means it
 * reaches them before anything has checked it. The output check is the only
 * guarantee the withholding rule has (see `check.ts`), so the reply is held
 * whole, checked, and only then released.
 */
export async function generate(
  messages: ChatMessage[],
  signal: AbortSignal,
): Promise<Generation> {
  const started = Date.now()
  let response: Response
  try {
    response = await fetch(url('/api/chat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: TUTOR_MODEL,
        messages,
        stream: false,
        // Asked for explicitly: a thinking model would otherwise spend its
        // budget reasoning, and produce a field nothing here may forward.
        think: false,
        keep_alive: TUTOR_KEEP_ALIVE,
        options: TUTOR_OPTIONS,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TUTOR_GENERATION_TIMEOUT_MS)]),
    })
  } catch (err) {
    if (signal.aborted) throw err
    throw new TutorUnavailableError(`chat request failed: ${(err as Error).message}`)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new TutorUnavailableError(`chat answered HTTP ${response.status}: ${detail.slice(0, 200)}`)
  }

  let body: Record<string, unknown>
  try {
    body = (await response.json()) as Record<string, unknown>
  } catch {
    throw new TutorUnavailableError('chat response was not JSON')
  }

  const message = body.message as { content?: unknown } | undefined
  const content = message?.content
  const promptTokens = body.prompt_eval_count
  const replyTokens = body.eval_count

  if (typeof content !== 'string' || content.trim() === '') {
    // An empty reply is a failure, not a very short answer. Treating it as a
    // reply would let a broken model read as a perfectly withholding one.
    throw new TutorUnavailableError('chat returned an empty reply')
  }
  if (typeof promptTokens !== 'number' || typeof replyTokens !== 'number') {
    throw new TutorUnavailableError('chat response has no token counts')
  }
  /**
   * A tripwire, not the guarantee. If a prompt overflowed the context window,
   * Ollama would cut it — from the front, where the rules are — and say
   * nothing. The guarantee is `MAX_TUTOR_PROMPT_BYTES` in `prompt.ts`, which
   * makes overflow impossible by construction; this only makes it loud if that
   * arithmetic is ever broken.
   */
  if (promptTokens + replyTokens >= TUTOR_OPTIONS.num_ctx) {
    throw new TutorUnavailableError(
      `prompt reached the context window (${promptTokens} + ${replyTokens} tokens)`,
    )
  }

  return { content, promptTokens, replyTokens, durationMs: Date.now() - started }
}
