import cors from 'cors'
import express from 'express'

import { config } from './config.js'
import { errorHandler } from './middleware/errorHandler.js'
import { executeRouter } from './routes/execute.js'
import { sessionsRouter } from './routes/sessions.js'

/**
 * Builds the app but does not listen — phase 3b needs the raw http.Server to
 * attach Socket.IO to, which is impossible if listen() is buried in here.
 *
 * The AI tutor deliberately has NO route here. It is reachable over the socket
 * only, so there is one door to put its limits on rather than two to keep in
 * agreement — the execute budget is still two counters because of exactly that.
 * `tutor-socket.test.ts` asserts the HTTP paths 404.
 */
export function createApp() {
  const app = express()

  // Nothing the browser receives should describe how this server is built.
  app.disable('x-powered-by')

  /**
   * How far up `X-Forwarded-For` Express is allowed to look. See the long note
   * on `TRUST_PROXY_HOPS` in config.ts.
   *
   * Set explicitly, and to a NUMBER, rather than left at Express's default or
   * set to `true`. `true` trusts the whole chain, which means trusting the part
   * of the header the client wrote, which means an attacker chooses their own
   * `req.ip` and every per-IP rate limit in `middleware/rateLimit.ts` stops
   * doing anything at all.
   */
  app.set('trust proxy', config.TRUST_PROXY_HOPS)

  // A single exact origin, never '*'. This API is the only thing standing
  // between a browser and an unauthenticated code-execution engine.
  //
  // Note that CORS is not what protects a session: it is a browser-enforced
  // policy and says nothing to a non-browser client. Authorization is the
  // bearer token, checked server-side on every request.
  app.use(cors({ origin: config.CLIENT_ORIGIN }))
  app.use(express.json({ limit: '256kb' }))

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true })
  })

  app.use('/api', sessionsRouter)
  app.use('/api', executeRouter)

  app.use(errorHandler)

  return app
}
