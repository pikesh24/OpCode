import cors from 'cors'
import express from 'express'

import { config } from './config.js'
import { errorHandler } from './middleware/errorHandler.js'
import { executeRouter } from './routes/execute.js'

/**
 * Builds the app but does not listen — phase 3 needs the raw http.Server to
 * attach Socket.IO to, which is impossible if listen() is buried in here.
 * Phase 4's Ollama proxy mounts as one more router below.
 */
export function createApp() {
  const app = express()

  // Nothing the browser receives should describe how this server is built.
  app.disable('x-powered-by')

  // A single exact origin, never '*'. This API is the only thing standing
  // between a browser and an unauthenticated code-execution engine.
  app.use(cors({ origin: config.CLIENT_ORIGIN }))
  app.use(express.json({ limit: '256kb' }))

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true })
  })

  app.use('/api', executeRouter)

  app.use(errorHandler)

  return app
}
