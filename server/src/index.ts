import { createServer } from 'node:http'

import { createApp } from './app.js'
import { config } from './config.js'

// Phase 3 attaches Socket.IO to this http.Server.
const httpServer = createServer(createApp())

httpServer.listen(config.PORT, () => {
  console.log(`opcode-server listening on http://localhost:${config.PORT}`)
})
