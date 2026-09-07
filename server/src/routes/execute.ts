import { Router } from 'express'
import { z } from 'zod'

import { runThroughQueue } from '../execution/jobs.js'
import { executeRequestSchema } from '../execution/schema.js'
import { authOf, requireAuth } from '../middleware/auth.js'
import {
  executeIpRateLimit,
  executeParticipantRateLimit,
  executeSessionRateLimit,
} from '../middleware/rateLimit.js'

export const executeRouter = Router()

/**
 * Execution moved UNDER a session in phase 3a, and the route change is the
 * point rather than a side effect.
 *
 * Phase 2's `POST /api/execute` was unauthenticated, which is what forced its
 * rate limit to be keyed on an IP address — the only thing it knew about the
 * caller — and that is what made thirty students behind one school NAT share a
 * single budget of twenty runs a minute. Keying the limit on a person requires
 * knowing which person, so the route has to carry an identity.
 *
 * Note there is no unauthenticated execute route left. Leaving one would make
 * it the bypass: an attacker would simply use the door with no identity on it
 * and no per-participant limit behind it.
 *
 * The limiters are ordered cheapest-and-coarsest last on purpose — the
 * per-participant budget is the one a real user can hit, so it is the one whose
 * 429 they should get, rather than a confusing network-wide message.
 */
executeRouter.post(
  '/sessions/:sessionId/execute',
  requireAuth,
  executeParticipantRateLimit,
  executeSessionRateLimit,
  executeIpRateLimit,
  async (req, res, next) => {
    const parsed = executeRequestSchema.safeParse(req.body)

    if (!parsed.success) {
      const flat = z.flattenError(parsed.error)
      res.status(400).json({
        error: 'INVALID_REQUEST',
        message: 'Malformed execution request.',
        // formErrors carries the unrecognised-key complaints from .strict(),
        // which is exactly the case worth naming: a client sending `version` or
        // `run_timeout` should be told those are not its to set.
        issues: {
          ...flat.fieldErrors,
          ...(flat.formErrors.length ? { body: flat.formErrors } : {}),
        },
      })
      return
    }

    /**
     * The language comes from the SESSION, not from the request.
     *
     * A cell's language was never the client's to choose — phase 1 wrote down
     * that language is a property of the session — but until there was a
     * session there was nowhere else to get it from. Now there is, so the
     * client's `language` field is validated for shape and then ignored in
     * favour of the stored value. That closes a small hole: a student could
     * otherwise run Python in a C++ lesson, or probe which runtimes exist by
     * sending each id in turn.
     */
    const { session, participant } = authOf(res)

    try {
      const result = await runThroughQueue(
        session.id,
        participant.id,
        parsed.data.code,
        session.language,
      )

      if (result.ok) {
        res.json(result.response)
        return
      }

      if (result.reason === 'QUEUE_FULL') {
        res.status(429).json({
          error: 'QUEUE_FULL',
          message: 'You already have several runs waiting. Let those finish first.',
        })
        return
      }

      if (result.reason === 'QUEUE_TIMEOUT') {
        res.status(503).json({
          error: 'QUEUE_TIMEOUT',
          message: 'The class is busy and this run was dropped. Try again.',
        })
        return
      }

      // CANCELLED and SESSION_ENDED both mean the job stopped for a reason the
      // caller already knows about; BACKEND_UNAVAILABLE is Piston being down.
      // All three become the generic 503 this route has always used, which is
      // deliberately indistinguishable — the client is told it cannot run right
      // now, and nothing about the upstream leaks outward.
      res.status(503).json({
        error: 'EXECUTION_UNAVAILABLE',
        message: 'Code execution is temporarily unavailable. Please try again.',
      })
    } catch (err) {
      next(err)
    }
  },
)
