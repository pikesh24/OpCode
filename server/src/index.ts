import { createServer } from 'node:http'

import { createApp } from './app.js'
import { config } from './config.js'
import { attachRealtime } from './realtime/index.js'
import { startSessionSweeper } from './session/service.js'
import { checkTutorModel } from './tutor/service.js'

const httpServer = createServer(createApp())

/**
 * Socket.IO, sharing the port with the HTTP API.
 *
 * Attached to the same `http.Server` rather than given one of its own, which is
 * why `createApp` deliberately never called `listen()`. One port means one CORS
 * origin, one TLS certificate and one thing to expose; it also means a client
 * that can reach the API can reach the socket, so there is no deployment in
 * which the two transports disagree about being available.
 */
attachRealtime(httpServer)

// Reclaims memory from sessions nobody came back to. Expiry itself is enforced
// on every read (see `getLiveSession`), so this is housekeeping rather than the
// control — a server with a broken sweeper serves no expired sessions, it just
// grows.
startSessionSweeper()

// Says at boot whether the tutor will work, rather than at the first question.
// Never blocks: execution does not depend on the model, and each ask re-checks
// the pinned digest anyway.
void checkTutorModel()

httpServer.listen(config.PORT, () => {
  console.log(`opcode-server listening on http://localhost:${config.PORT}`)
})
