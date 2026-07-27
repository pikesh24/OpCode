import { Router } from 'express'
import { z } from 'zod'

import { authOf, requireAuth } from '../middleware/auth.js'
import {
  actionRateLimit,
  createSessionRateLimit,
  joinRateLimit,
  sessionActionRateLimit,
} from '../middleware/rateLimit.js'
import {
  applyAction,
  createSession,
  endSession,
  isOwner,
  joinSession,
  ownDocument,
  rosterFor,
  studentDocument,
  viewFor,
  type ActionRejection,
} from '../session/service.js'
import {
  applyActionSchema,
  createSessionSchema,
  joinSessionSchema,
} from '../session/schema.js'

export const sessionsRouter = Router()

/**
 * The transport layer, and nothing else.
 *
 * Every handler below does the same three things: parse the body with a strict
 * schema, hand the parsed value plus the authenticated identity to
 * `session/service.ts`, and translate the returned result into a status code.
 * No handler decides who may do what — if one ever needs to, that check belongs
 * in the service where phase 3b's socket handlers will also reach it.
 */

/** One rejection shape for malformed input, matching the execute route. */
function rejectInvalid(res: import('express').Response, error: z.ZodError): void {
  const flat = z.flattenError(error)
  res.status(400).json({
    error: 'INVALID_REQUEST',
    message: 'Malformed request.',
    // formErrors carries the unrecognised-key complaints from .strict(), which
    // is the case worth naming: a client sending `role` or `participantId`
    // should be told those are not its to set, not have them quietly dropped.
    issues: {
      ...flat.fieldErrors,
      ...(flat.formErrors.length ? { body: flat.formErrors } : {}),
    },
  })
}

/* ── Create ──────────────────────────────────────────────────────────────── */

sessionsRouter.post('/sessions', createSessionRateLimit, async (req, res, next) => {
  const parsed = createSessionSchema.safeParse(req.body)
  if (!parsed.success) {
    rejectInvalid(res, parsed.error)
    return
  }

  try {
    const { session, token, participant } = await createSession(parsed.data)
    // 201 with the token in the body. This is the one and only time the token
    // is transmitted; nothing re-issues it and nothing can look it up again.
    res.status(201).json({
      token,
      session: viewFor(session, participant),
      notebook: session.notebook,
    })
  } catch (err) {
    next(err)
  }
})

/* ── Join ────────────────────────────────────────────────────────────────── */

sessionsRouter.post('/sessions/join', joinRateLimit, async (req, res, next) => {
  const parsed = joinSessionSchema.safeParse(req.body)
  if (!parsed.success) {
    // A shape complaint, which is checkable offline from the published alphabet
    // and length and therefore tells an attacker nothing about which sessions
    // exist. Contrast with the uniform 404 below.
    rejectInvalid(res, parsed.error)
    return
  }

  try {
    const result = await joinSession(parsed.data)

    if (!result.ok) {
      /**
       * ONE RESPONSE FOR EVERY FAILURE.
       *
       * `unknown-code`, `expired` and `full` are three genuinely different
       * situations and the client is told none of them, because each difference
       * is a fact an attacker wants. "Expired" confirms a code was real and
       * narrows the keyspace to codes that once existed; "full" confirms a
       * session exists right now and is popular enough to be worth attacking.
       * A 404 for all three means a guess returns the same thing whether it was
       * wrong, nearly right, or right-but-late.
       *
       * The real reason goes to the log, where operators can see it and
       * attackers cannot.
       */
      console.warn(`[sessions] join rejected: ${result.detail}`)
      res.status(404).json({
        error: 'JOIN_FAILED',
        message: 'That join code is not valid.',
      })
      return
    }

    res.status(201).json({
      token: result.token,
      session: viewFor(result.session, result.participant),
      // The student's own fork, taken from the teacher's notebook at this
      // moment. Never the canonical document itself.
      notebook: ownDocument(result.session, result.participant),
    })
  } catch (err) {
    next(err)
  }
})

/* ── Reads ───────────────────────────────────────────────────────────────── */

sessionsRouter.get('/sessions/:sessionId', requireAuth, (_req, res) => {
  const { session, participant } = authOf(res)
  res.json({ session: viewFor(session, participant) })
})

/**
 * My workspace.
 *
 * Note the route shape: there is NO participant id in this path. Whose
 * workspace comes back is decided by the token, so the classic attack —
 * change the id in the URL, read someone else's work — has nothing to change.
 */
sessionsRouter.get('/sessions/:sessionId/workspace', requireAuth, (_req, res, next) => {
  const { session, participant } = authOf(res)
  try {
    res.json({
      session: viewFor(session, participant),
      notebook: ownDocument(session, participant),
    })
  } catch (err) {
    next(err)
  }
})

/** The roster. Owner only — a student has no business enumerating the class. */
sessionsRouter.get('/sessions/:sessionId/participants', requireAuth, (_req, res) => {
  const { session, participant } = authOf(res)

  if (!isOwner(session, participant)) {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Only the session owner can do this.',
    })
    return
  }

  res.json({ participants: rosterFor(session) })
})

/**
 * A student's work, read by the teacher.
 *
 * THE ONLY ROUTE IN THE APPLICATION THAT ACCEPTS A PARTICIPANT ID. That makes
 * it the only place an IDOR can exist, which is why the ownership check is the
 * first thing in the handler and why `studentDocument` re-checks it rather than
 * trusting this one.
 *
 * A non-owner gets 403 for ANY id, including their own — they have a route that
 * needs no id at all. Allowing "your own id is fine" here would add a branch
 * whose only purpose is to make the dangerous path reachable by more callers.
 */
sessionsRouter.get(
  '/sessions/:sessionId/participants/:participantId/workspace',
  requireAuth,
  (req, res) => {
    const { session, participant } = authOf(res)

    if (!isOwner(session, participant)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only the session owner can do this.',
      })
      return
    }

    // Narrowed, not coerced: Express 5 allows an array here, which is what a
    // parameter-pollution attempt looks like. A non-string is a miss.
    const target = req.params.participantId
    const doc =
      typeof target === 'string' ? studentDocument(session, participant, target) : null

    if (!doc) {
      res.status(404).json({
        error: 'NOT_FOUND',
        message: 'No such participant in this session.',
      })
      return
    }

    res.json({ notebook: doc })
  },
)

/* ── Write ───────────────────────────────────────────────────────────────── */

const ACTION_STATUS: Record<ActionRejection, number> = {
  FORBIDDEN: 403,
  SESSION_GONE: 404,
  // The document moved underneath this action — the cell is gone, the id is
  // taken, the cell is already at the end. Not an authorization failure and
  // deliberately a different code, so a 403 in a log always means what it says.
  UNKNOWN_CELL: 409,
  DUPLICATE_CELL_ID: 409,
  DOC_FULL: 409,
  NOT_MOVABLE: 409,
}

sessionsRouter.post(
  '/sessions/:sessionId/actions',
  requireAuth,
  actionRateLimit,
  sessionActionRateLimit,
  async (req, res, next) => {
    const parsed = applyActionSchema.safeParse(req.body)
    if (!parsed.success) {
      rejectInvalid(res, parsed.error)
      return
    }

    const { session, participant } = authOf(res)

    try {
      // Identity comes from the token via `authOf`, the action from the body.
      // Those are the only two inputs, and they never mix: nothing the body
      // said can influence which session or which participant this runs as.
      const result = await applyAction(session.id, participant.id, parsed.data.action)

      if (!result.ok) {
        res.status(ACTION_STATUS[result.reason]).json({
          error: result.reason,
          message:
            result.reason === 'FORBIDDEN'
              ? 'Only the session owner can do this.'
              : 'That change could not be applied.',
        })
        return
      }

      res.json({ notebook: result.doc, language: result.language })
    } catch (err) {
      next(err)
    }
  },
)

/* ── End ─────────────────────────────────────────────────────────────────── */

sessionsRouter.delete('/sessions/:sessionId', requireAuth, async (_req, res, next) => {
  const { session, participant } = authOf(res)

  try {
    const ended = await endSession(session.id, participant.id)
    if (!ended) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only the session owner can do this.',
      })
      return
    }
    res.status(204).end()
  } catch (err) {
    next(err)
  }
})
