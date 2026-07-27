import type { ErrorRequestHandler } from 'express'
import { PistonUnavailableError } from '../execution/piston.js'

/**
 * The single place errors become response bodies, so no route can leak by
 * forgetting to catch. Detail goes to the server log; the client gets a fixed
 * string. Never `err.message` — it can carry the Piston URL, an upstream body,
 * or a filesystem path.
 */
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof PistonUnavailableError) {
    console.error('[execute] piston unavailable:', err.message, err.cause ?? '')
    res.status(503).json({
      error: 'EXECUTION_UNAVAILABLE',
      message: 'Code execution is temporarily unavailable. Please try again.',
    })
    return
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({
      error: 'INVALID_REQUEST',
      message: 'Request body is not valid JSON.',
    })
    return
  }

  console.error('[server] unhandled error:', err)
  res.status(500).json({
    error: 'INTERNAL_ERROR',
    message: 'Something went wrong.',
  })
}
