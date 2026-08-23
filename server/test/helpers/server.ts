import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Express } from 'express'

import type { ExecuteResponse } from '../../src/execution/schema.js'
import { attachRealtime } from '../../src/realtime/index.js'

export interface TestServer {
  url: string
  close: () => Promise<void>
}

/**
 * Binds the real app on an ephemeral port.
 *
 * Port 0 rather than a fixed one so a suite never collides with the dev server
 * the developer already has running — a test that fails because port 4000 was
 * taken is exactly the kind of misleading red this suite is trying to avoid.
 */
export function listen(app: Express, options: { realtime?: boolean } = {}): Promise<TestServer> {
  return new Promise((resolve) => {
    const server = createServer(app)

    /**
     * Socket.IO is attached to the SAME http.Server the API is on, exactly as
     * production does it — not to a second server on a second port. A suite
     * that ran the two transports on different listeners would be testing a
     * deployment nobody has, and would in particular never notice a handshake
     * that only worked because it had a port to itself.
     *
     * Opt-in so the Phase 3a suites keep binding a plain HTTP server and are
     * not quietly given a websocket endpoint they never asked for.
     */
    const realtime = options.realtime ? attachRealtime(server) : null

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: async () => {
          /**
           * Exactly ONE of these, never both.
           *
           * `realtime.close()` closes the http server too — Socket.IO's
           * `close()` does that by documented design. Calling `server.close()`
           * afterwards waits on a callback that will never fire, and the suite
           * hangs for the full hook timeout with no useful error. This cost a
           * real debugging session; the comment is here so it costs one once.
           */
          if (realtime) {
            await realtime.close()
            return
          }
          await new Promise<void>((done) => {
            server.close(() => done())
          })
        },
      })
    })
  })
}

export interface ExecuteResult {
  status: number
  body: ExecuteResponse & { error?: string; message?: string }
}

/** Who is running the code. Execution requires an identity as of phase 3a. */
export interface Runner {
  sessionId: string
  token: string
}

/**
 * Posts to the real route, so authentication, validation, all three rate
 * limiters and the error handler run.
 *
 * The body carries CODE ONLY. Language moved onto the session in phase 3a and
 * is rejected here rather than ignored, so a test that still sent it would get
 * a 400 — which is the point: the client does not choose a runtime.
 */
export async function execute(
  base: string,
  runner: Runner,
  code: string,
): Promise<ExecuteResult> {
  const response = await fetch(`${base}/api/sessions/${runner.sessionId}/execute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${runner.token}`,
    },
    body: JSON.stringify({ code }),
  })
  return {
    status: response.status,
    body: (await response.json()) as ExecuteResult['body'],
  }
}
