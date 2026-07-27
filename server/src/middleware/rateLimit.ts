import rateLimit from 'express-rate-limit'

/** Executions are the expensive, abusable verb — the limit belongs on them. */
export const executeRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMITED',
    message: 'Too many executions. Wait a minute and try again.',
  },
})
