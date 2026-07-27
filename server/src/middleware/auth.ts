import type { NextFunction, Request, RequestHandler, Response } from 'express'

import { authenticate, touchSession, type Authenticated } from '../session/service.js'

/**
 * Turns a request into an identity, or refuses it.
 *
 * The identity is attached to `res.locals` rather than to the request. That is
 * not a style preference: `res.locals` is typed as `Record<string, any>` by
 * Express and is the documented per-request scratch space, whereas bolting a
 * property onto `req` means declaring it on the global `Express.Request`
 * interface — which makes `req.participant` appear to exist on EVERY route in
 * the application, including the ones this middleware never ran on. A route
 * that reads it there gets `undefined` at runtime and no complaint from the
 * compiler, which is precisely the shape of an authorization bug.
 */
export interface AuthLocals extends Record<string, unknown> {
  auth: Authenticated
}

/** Narrow accessor, so a route cannot read the identity without asserting it. */
export function authOf(res: Response): Authenticated {
  const auth = (res.locals as Partial<AuthLocals>).auth
  if (!auth) {
    // Unreachable if the middleware is mounted. Loud rather than permissive:
    // the alternative is a route treating "no identity" as "some identity".
    throw new Error('requireAuth did not run for this route')
  }
  return auth
}

/**
 * Extracts a bearer token.
 *
 * Strict about the scheme: `Bearer <token>`, one space, nothing else. A lenient
 * parser here would be accepting credentials in shapes the rest of the system
 * was never tested against.
 *
 * The token is NEVER read from a query string or from the body. A query string
 * is written to access logs, kept in browser history, and forwarded in the
 * `Referer` header to any third-party resource the page loads — three durable
 * copies of a live credential. The header is the only place it is allowed.
 */
function bearerFrom(req: Request): string | null {
  const header = req.get('authorization')
  if (!header) return null

  const match = /^Bearer ([A-Za-z0-9\-_]+)$/.exec(header)
  return match ? match[1]! : null
}

/**
 * Requires a valid token for the session named in the URL.
 *
 * Every failure — no header, unknown token, token for another session, expired
 * session, participant no longer present — produces the SAME 404 with the SAME
 * body. In particular there is no separate 401 for "not authenticated" and 404
 * for "no such session", because the pair is an oracle: a 401 would confirm
 * that the session id in the URL is real, letting anyone with any valid token
 * enumerate live sessions.
 *
 * The cost of this is a slightly confusing message for a legitimate user whose
 * session expired mid-lesson; the client turns that into "this session has
 * ended", which is true.
 */
export const requireAuth: RequestHandler = (req, res, next) => {
  void handle(req, res, next)
}

async function handle(req: Request, res: Response, next: NextFunction): Promise<void> {
  /**
   * Express 5 types a route param as `string | string[]`, and the array case is
   * not hypothetical — it is what a parameter-pollution attempt produces. It is
   * narrowed rather than coerced or joined, so a request that manages to
   * deliver two session ids is refused rather than silently resolved to one of
   * them. `authenticate` then compares this against the token's session id, so
   * anything other than a plain string simply cannot match.
   */
  const sessionId = req.params.sessionId

  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    res.status(404).json({
      error: 'SESSION_NOT_FOUND',
      message: 'This session does not exist, or you are not part of it.',
    })
    return
  }

  let auth: Authenticated | null
  try {
    auth = await authenticate(bearerFrom(req), sessionId)
  } catch (err) {
    next(err)
    return
  }

  if (!auth) {
    res.status(404).json({
      error: 'SESSION_NOT_FOUND',
      message: 'This session does not exist, or you are not part of it.',
    })
    return
  }

  ;(res.locals as AuthLocals).auth = auth

  // Reading counts as activity, so a class watching the teacher does not time
  // out. Throttled inside, and deliberately not awaited: the idle clock is not
  // worth putting a serialised store write in front of the response.
  void touchSession(auth.session.id).catch((err: unknown) => {
    console.error('[sessions] touch failed:', err)
  })

  next()
}
