import { Router } from 'express'
import { z } from 'zod'

import { execute } from '../execution/piston.js'
import { executeRequestSchema } from '../execution/schema.js'
import { executeRateLimit } from '../middleware/rateLimit.js'

export const executeRouter = Router()

executeRouter.post('/execute', executeRateLimit, async (req, res, next) => {
  const parsed = executeRequestSchema.safeParse(req.body)

  if (!parsed.success) {
    const flat = z.flattenError(parsed.error)
    res.status(400).json({
      error: 'INVALID_REQUEST',
      message: 'Malformed execution request.',
      // formErrors carries the unrecognised-key complaints from .strict(),
      // which is exactly the case worth naming: a client sending `version` or
      // `run_timeout` should be told those are not its to set.
      issues: { ...flat.fieldErrors, ...(flat.formErrors.length ? { body: flat.formErrors } : {}) },
    })
    return
  }

  try {
    const result = await execute(parsed.data.code, parsed.data.language)
    res.json(result)
  } catch (err) {
    next(err)
  }
})
