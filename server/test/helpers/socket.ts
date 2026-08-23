import { io as connect, type Socket } from 'socket.io-client'

/**
 * A socket client harness for the attack suites.
 *
 * Two properties matter, and both are about not accidentally testing something
 * easier than the real thing:
 *
 *  1. EVERY CONNECTION IS ACTUALLY ATTEMPTED. A test that asserts a handshake
 *     "would" be refused by reading the middleware is worth nothing. These
 *     helpers open a real socket against the real server and report what came
 *     back, so a refusal is observed rather than reasoned about.
 *
 *  2. `transports: ['websocket']` is NOT set. The default polling-then-upgrade
 *     path is what a browser does, and it is the path where a credential could
 *     end up somewhere it should not be. Forcing websocket would skip it.
 */

/** Long enough for a real handshake, short enough that a hang fails the test. */
const TIMEOUT_MS = 5_000

export interface Refusal {
  ok: false
  /** The exact message the server refused with. Compared between attacks. */
  message: string
}

export type ConnectResult = { ok: true; socket: Socket } | Refusal

/**
 * Attempts a connection and reports the outcome instead of throwing.
 *
 * `auth` is `unknown` on purpose: the handshake attacks send payloads that are
 * not valid handshakes — missing, malformed, carrying extra keys — and a typed
 * parameter would make several of them unwriteable.
 */
export function tryConnect(url: string, auth: unknown): Promise<ConnectResult> {
  return new Promise((resolve) => {
    const socket = connect(url, {
      auth: auth as Record<string, unknown>,
      // One attempt. Reconnection would turn a refusal into a retry loop and
      // the test would time out instead of reading the error.
      reconnection: false,
      timeout: TIMEOUT_MS,
      forceNew: true,
    })

    const timer = setTimeout(() => {
      socket.close()
      resolve({ ok: false, message: 'TIMEOUT' })
    }, TIMEOUT_MS)

    socket.on('connect', () => {
      clearTimeout(timer)
      resolve({ ok: true, socket })
    })

    socket.on('connect_error', (err: Error) => {
      clearTimeout(timer)
      socket.close()
      resolve({ ok: false, message: err.message })
    })
  })
}

/** Connects, or fails the test. For the many cases where setup must succeed. */
export async function mustConnect(
  url: string,
  sessionId: string,
  token: string,
): Promise<Socket> {
  const result = await tryConnect(url, { sessionId, token })
  if (!result.ok) throw new Error(`expected to connect, got ${result.message}`)
  return result.socket
}

/** Resolves with the next payload for this event, or rejects on timeout. */
export function nextEvent<T = unknown>(
  socket: Socket,
  event: string,
  timeoutMs = TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler)
      reject(new Error(`timed out waiting for "${event}"`))
    }, timeoutMs)

    const handler = (payload: T) => {
      clearTimeout(timer)
      socket.off(event, handler)
      resolve(payload)
    }

    socket.on(event, handler)
  })
}

/**
 * Accumulates every payload for an event.
 *
 * The negative assertions need this rather than `nextEvent`: proving something
 * WAS delivered is a wait, but proving something was NOT delivered means
 * listening for a while and then finding the list empty.
 */
export function collect<T = unknown>(socket: Socket, event: string): T[] {
  const seen: T[] = []
  socket.on(event, (payload: T) => seen.push(payload))
  return seen
}

/**
 * Waits without asserting anything, so a "nothing arrived" check has had a
 * fair chance to be wrong.
 */
export function settle(ms = 300): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Closes sockets and ignores whatever state they were in. */
export function closeAll(...sockets: (Socket | null | undefined)[]): void {
  for (const socket of sockets) socket?.close()
}
