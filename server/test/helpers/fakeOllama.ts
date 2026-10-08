import { createServer, type IncomingMessage, type Server } from 'node:http'

import { TUTOR_MODEL, TUTOR_MODEL_DIGEST } from '../../src/tutor/config.js'

/**
 * A stand-in model server, on the loopback port the suite's OLLAMA_URL names.
 *
 * Injected at the NETWORK boundary rather than by swapping a function inside
 * the tutor, for the same reason `execute-unavailable.test.ts` stops a real
 * Piston rather than mocking `execute()`: production code carries no test
 * hook, and the HTTP client — the allowlist, the digest check, the error
 * hiding — is exercised for real.
 *
 * Every chat request body is recorded, which is what lets a test assert what
 * the MODEL was shown: whose code, which exercise, where the student's text
 * landed relative to the rules.
 */

export const FAKE_OLLAMA_PORT = 11_435

export interface ChatRequestBody {
  model: string
  messages: { role: string; content: string }[]
  stream: boolean
  think: boolean
  options: Record<string, unknown>
}

export interface Responder {
  /** The reply text, or a full response object to send verbatim. */
  (body: ChatRequestBody, index: number): string | { raw: unknown; status?: number }
}

export interface FakeOllama {
  requests: ChatRequestBody[]
  /** How many chat requests the client abandoned before the reply was sent. */
  aborted: () => number
  respond: (responder: Responder) => void
  /** Milliseconds to hold each chat request before answering. */
  delay: (ms: number) => void
  /** Overrides the `/api/tags` listing. */
  tags: (models: unknown[]) => void
  close: () => Promise<void>
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => (data += chunk))
    req.on('end', () => resolve(data))
  })
}

export const PINNED_TAGS = [{ name: TUTOR_MODEL, model: TUTOR_MODEL, digest: TUTOR_MODEL_DIGEST }]

export async function startFakeOllama(): Promise<FakeOllama> {
  const requests: ChatRequestBody[] = []
  let responder: Responder = () => 'Look at the first line of your function.'
  let holdMs = 0
  let tagList: unknown[] = PINNED_TAGS
  let abandoned = 0

  const server: Server = createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ models: tagList }))
      return
    }

    if (req.url === '/api/chat' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as ChatRequestBody
      const index = requests.length
      requests.push(body)

      let gone = false
      res.on('close', () => {
        if (!res.writableEnded) {
          gone = true
          abandoned += 1
        }
      })

      if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs))
      if (gone) return

      const answer = responder(body, index)
      res.setHeader('Content-Type', 'application/json')
      if (typeof answer === 'string') {
        res.end(
          JSON.stringify({
            model: TUTOR_MODEL,
            message: { role: 'assistant', content: answer, thinking: 'SECRET-REASONING-TRACE' },
            done: true,
            prompt_eval_count: 300,
            eval_count: 40,
            total_duration: 1_000_000,
          }),
        )
      } else {
        res.statusCode = answer.status ?? 200
        res.end(JSON.stringify(answer.raw))
      }
      return
    }

    res.statusCode = 404
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(FAKE_OLLAMA_PORT, '127.0.0.1', resolve))

  return {
    requests,
    aborted: () => abandoned,
    respond: (next) => {
      responder = next
    },
    delay: (ms) => {
      holdMs = ms
    },
    tags: (models) => {
      tagList = models
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
