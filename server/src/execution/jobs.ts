import { randomUUID } from 'node:crypto'

import { config } from '../config.js'
import { publishSessionEvent, subscribeToSessions } from '../session/events.js'
import { MAX_JOB_BUDGET_MS, type LanguageId } from './languages.js'
import { execute, PistonUnavailableError } from './piston.js'
import {
  createQueue,
  type ExecutionQueue,
  type Job,
  type JobRequest,
} from './queue.js'
import type { ExecuteResponse, JobFailureReason, JobUpdate } from './schema.js'

/**
 * THE SECOND CHOKEPOINT, and the boundary that justifies there being two.
 *
 * ── The rule, restated ─────────────────────────────────────────────────────
 * `applyAction` is the one way any DOCUMENT is mutated. This is the one way any
 * JOB is created, cancelled or reported. They do not overlap, and the line
 * between them is a question with a crisp answer: does this change the code or
 * its order? If yes it is a document mutation and belongs to `applyAction`. If
 * no it is not document at all, and no amount of routing it through the write
 * lock would make it one.
 *
 * "One chokepoint" was never really about one function; it is about identity
 * being derived in exactly one way per kind of state, so that no handler
 * re-derives it. This file inherits that discipline verbatim:
 *
 *   - `sessionId` and `participantId` are ARGUMENTS, supplied by the transport
 *     from an already-authenticated connection. Nothing here reads them from a
 *     payload, because nothing here sees a payload.
 *   - There is no parameter naming another participant, another session, or a
 *     job. `cancel` takes a cell id, which selects within a job set already
 *     decided by the caller's identity — the same shape as `ownDocument` taking
 *     no identifier at all.
 *   - The server's job ids never leave the server. The client correlates on its
 *     own `runId`, echoed and never read.
 *
 * ── What this file deliberately cannot do ──────────────────────────────────
 * It does not import `sessionStore`, `applyAction`, or anything from
 * `session/service.js`. It cannot read a session, cannot write one, and cannot
 * touch a notebook. A job carries a SNAPSHOT of the code it was submitted with,
 * so execution never re-reads the document and can never write back to it.
 */

/**
 * The language a job runs in.
 *
 * Passed in by the caller, which has already read it from the session — it is
 * never taken from a client. The route and the socket handler both resolve it
 * the same way, from `authOf(res).session.language` and from the session behind
 * the handshake respectively, which is the phase-3a property that a student
 * cannot run Python in a C++ lesson.
 */
export type JobSubmission = JobRequest

export type JobSubmitResult =
  | { ok: true; jobId: string }
  | { ok: false; reason: 'QUEUE_FULL' }

/**
 * Turns a queue event into the payload one participant receives.
 *
 * The mapping is total and boring on purpose: every queue event becomes exactly
 * one update for exactly one participant, so there is no event this file can
 * produce that describes more than one person's work.
 */
function publish(
  job: Job,
  update: Omit<JobUpdate, 'runId' | 'cellId'>,
): void {
  publishSessionEvent({
    type: 'job/update',
    sessionId: job.sessionId,
    participantId: job.participantId,
    update: {
      runId: job.runId,
      cellId: job.cellId,
      ...update,
    },
  })
}

/**
 * Runs one job against Piston.
 *
 * `PistonUnavailableError` is flattened into a rejection here rather than being
 * allowed to escape with its message: the queue reports every runner failure as
 * `BACKEND_UNAVAILABLE`, and `piston.ts` is explicit that nothing it throws may
 * carry the upstream URL, status text or body outward. The classification is
 * ours; the detail stays in the log.
 */
async function runJob(job: Job, signal: AbortSignal): Promise<ExecuteResponse> {
  try {
    return await execute(job.code, job.language, signal)
  } catch (err) {
    if (err instanceof PistonUnavailableError) {
      console.error('[jobs] execution backend unavailable:', err.message)
    }
    throw err
  }
}

const queue: ExecutionQueue = createQueue({
  maxConcurrent: config.MAX_CONCURRENT_JOBS,
  maxQueuedPerParticipant: config.MAX_QUEUED_PER_PARTICIPANT,
  maxQueueWaitMs: config.MAX_QUEUE_WAIT_MS,
  newJobId: () => randomUUID(),
  run: runJob,
  emit: (event) => {
    switch (event.type) {
      case 'queued':
        publish(event.job, { status: 'queued', position: event.position })
        return
      case 'started':
        publish(event.job, { status: 'running' })
        return
      case 'finished':
        publish(event.job, { status: 'done', result: event.result })
        return
      case 'failed':
        publish(event.job, { status: 'failed', reason: event.reason })
        return
    }
  },
})

/**
 * Submits a job. The only way one is ever created.
 *
 * Note the ORDER this is called in relative to the rate limiter, which both
 * transports observe: the execute budget is consumed FIRST, admission second.
 * A refusal for going too fast and a refusal for the class being busy are
 * different facts, and the student should be told the one that is actually
 * true — the same argument `realtime/limits.ts` makes about tier ordering.
 */
export function submitJob(submission: JobSubmission): JobSubmitResult {
  return queue.submit(submission)
}

/**
 * Cancels this participant's run of this cell, if they have one.
 *
 * Returns false when there was nothing to cancel, which is deliberately the
 * same answer a caller gets for a cell they do not own a job for. There is no
 * observable difference between "you have no job for that cell" and "somebody
 * else does", because the lookup is scoped to the caller's own lane before a
 * cell id is ever compared — the cell id cannot reach another participant's
 * jobs, so it cannot report on them either.
 */
export function cancelJob(
  sessionId: string,
  participantId: string,
  cellId: string,
): boolean {
  return queue.cancel(sessionId, participantId, cellId)
}

/**
 * Drops every job belonging to a session.
 *
 * Wired to `session/ended` in `realtime/index.ts`, which — as of Step 0 — is
 * finally published on EXPIRY as well as on an explicit end. Before that fix
 * this cleanup would have been silently dead on the expiry path: queued jobs
 * for a session that no longer existed would have kept their place, dispatched,
 * consumed concurrency slots that live classrooms were waiting for, and
 * delivered output to sockets belonging to a session that had been reaped
 * hours earlier. That is why Step 0 was a prerequisite for this phase rather
 * than a debt that could be paid later.
 */
export function dropSessionJobs(sessionId: string): void {
  queue.dropSession(sessionId)
}

export type RunOutcome =
  | { ok: true; response: ExecuteResponse }
  | { ok: false; reason: 'QUEUE_FULL' | JobFailureReason }

/**
 * Submits a job and waits for it to end. THE HTTP PATH.
 *
 * ── Why the HTTP route goes through the queue at all ───────────────────────
 * Because otherwise it is the bypass. A concurrency cap enforced on one
 * transport and not the other is not a concurrency cap; it is a suggestion that
 * an attacker declines by using the other door. This is the same mistake
 * `realtime/limits.ts` exists to have already fixed once, pointed the other
 * way: there the new transport was the hole, here the old one would have been.
 *
 * So both transports submit to the same queue object, and — better than the
 * two-consumers-of-one-constant arrangement `ACTION_LIMIT_*` needs — there is
 * only ONE enforcement point. There is no second copy of the number to drift.
 *
 * ── The cell id ────────────────────────────────────────────────────────────
 * HTTP has no notion of a cell, so one is minted per request. That means
 * per-cell replace never applies here: two HTTP runs are always two jobs, which
 * is correct, since nothing about a POST says it supersedes an earlier one.
 *
 * ── The subscription ───────────────────────────────────────────────────────
 * Registered BEFORE submitting, because a submit can emit synchronously and a
 * listener attached afterwards would miss it. Removed on every exit path,
 * including the defensive timer — a leaked subscriber on a request path is a
 * leak per request.
 */
export function runThroughQueue(
  sessionId: string,
  participantId: string,
  code: string,
  language: LanguageId,
): Promise<RunOutcome> {
  const runId = randomUUID()
  const cellId = randomUUID()

  return new Promise<RunOutcome>((resolve) => {
    let settled = false

    const finish = (outcome: RunOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(guard)
      unsubscribe()
      resolve(outcome)
    }

    const unsubscribe = subscribeToSessions((event) => {
      if (event.type !== 'job/update') return
      if (event.participantId !== participantId) return
      if (event.update.runId !== runId) return

      if (event.update.status === 'done' && event.update.result) {
        finish({ ok: true, response: event.update.result })
      } else if (event.update.status === 'failed') {
        finish({ ok: false, reason: event.update.reason ?? 'BACKEND_UNAVAILABLE' })
      }
    })

    /**
     * Insurance, not a timeout the design relies on.
     *
     * Every job terminates in `done` or `failed` — the queue guarantees it, and
     * the queue wait plus the job budget already bound how long that takes. This
     * exists so that a future bug which loses an event costs one abandoned
     * request rather than a subscriber that is never removed. Unref'd, so it
     * cannot hold the process open.
     */
    const guard = setTimeout(
      () => {
        finish({ ok: false, reason: 'BACKEND_UNAVAILABLE' })
      },
      config.MAX_QUEUE_WAIT_MS + MAX_JOB_BUDGET_MS + 10_000,
    )
    guard.unref()

    const submitted = submitJob({
      sessionId,
      participantId,
      cellId,
      code,
      runId,
      language,
    })

    if (!submitted.ok) finish({ ok: false, reason: 'QUEUE_FULL' })
  })
}

/** Queue depth, for tests and for asserting the absence of leaks. */
export function jobStats(): ReturnType<ExecutionQueue['stats']> {
  return queue.stats()
}

/** Clears the queue. For tests, which must not inherit each other's jobs. */
export function resetJobs(): void {
  queue.reset()
}
