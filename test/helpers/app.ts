import { createServer, type ViteDevServer } from 'vite'

/**
 * The URL to drive the app at, and why it is not free to vary.
 *
 * ── The trap this replaces ─────────────────────────────────────────────────
 * The lifecycle suite used to start Vite on port 0 — "let the OS pick, so a
 * developer's own dev server never causes a collision". That reasoning is right
 * for a server nobody talks to and WRONG here, because the API's CORS policy is
 * a single exact origin (`CLIENT_ORIGIN`, default http://localhost:5173). An
 * arbitrary port produces an origin the API refuses, so session creation fails
 * in the browser and the suite reports "timed out waiting for editors" — 45
 * seconds of silence describing a CORS rejection.
 *
 * That failure is also conditional on whether the developer happens to have a
 * dev server running, which is the worst property a test failure can have.
 *
 * ── What it does instead ───────────────────────────────────────────────────
 * The origin is fixed to the one the API accepts, and an already-running dev
 * server on it is REUSED rather than fought with. Either way the browser talks
 * to the API from an origin the API allows, which is the actual requirement.
 */
export const APP_ORIGIN = (process.env.CLIENT_ORIGIN ?? 'http://localhost:5173').replace(
  /\/+$/,
  '',
)

export interface AppServer {
  url: string
  close: () => Promise<void>
}

async function isServing(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) })
    return response.ok
  } catch {
    return false
  }
}

/**
 * A dev server at `APP_ORIGIN`, started or borrowed.
 *
 * MUST be the dev server and not `vite preview`: StrictMode's double-invocation
 * of mount effects is development-only, and it is the thing this suite is
 * actually testing. Running against a production build would still pass while
 * checking dramatically less.
 */
export async function startApp(): Promise<AppServer> {
  if (await isServing(APP_ORIGIN)) {
    // Somebody's `npm run dev` is already here, serving the same files from the
    // same config. Borrowing it beats failing on a port conflict.
    return { url: APP_ORIGIN, close: async () => {} }
  }

  const port = Number(new URL(APP_ORIGIN).port || 5173)
  let vite: ViteDevServer
  try {
    vite = await createServer({
      server: { port, strictPort: true },
      logLevel: 'error',
    })
    await vite.listen()
  } catch (err) {
    throw new Error(
      `Could not start the dev server on ${APP_ORIGIN}. The API only accepts ` +
        `that exact origin, so the suite cannot fall back to another port. ` +
        `Free the port or set CLIENT_ORIGIN.`,
      { cause: err },
    )
  }

  return {
    url: APP_ORIGIN,
    close: async () => {
      await vite.close()
    },
  }
}
