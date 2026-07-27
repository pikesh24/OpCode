import { createServer } from 'node:http'

import { createApp } from './app.js'
import { config } from './config.js'
import { startSessionSweeper } from './session/service.js'

// Phase 3b attaches Socket.IO to this http.Server.
const httpServer = createServer(createApp())

// Reclaims memory from sessions nobody came back to. Expiry itself is enforced
// on every read (see `getLiveSession`), so this is housekeeping rather than the
// control — a server with a broken sweeper serves no expired sessions, it just
// grows.
startSessionSweeper()

httpServer.listen(config.PORT, () => {
  console.log(`opcode-server listening on http://localhost:${config.PORT}`)
})
