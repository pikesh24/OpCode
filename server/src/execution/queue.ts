import type { LanguageId } from './languages.js'
import type { ExecuteResponse, JobFailureReason } from './schema.js'

/**
 * Bounded, fair execution scheduling.
 *
 * ── What this file is for ──────────────────────────────────────────────────
 * Every limit in `languages.ts` bounds ONE job: five seconds, 128 MB, one
 * output cap. None of them bounds how many jobs run at once, and the sum is the
 * number the host actually has to survive — the gap recorded under T2 in
 * `security.md`, where thirty students running simultaneously is already at the
 * VM's memory limit with no attacker involved. This is the missing ceiling.
 *
 * ── Why it is pure, and knows nothing about sessions or sockets ────────────
 * There is not one import here from `session/` or `realtime/`. It takes a
 * runner function, reports what happened through a callback, and holds no
 * opinion about who anybody is. That is the same separation `session/events.ts`
 * makes for the event bus and for the same reason: a scheduler that could read
 * a session would eventually make a decision from one, and scheduling is not an
 * authorization question. Authorization happened before a job got here.
 *
 * IT ALSO CANNOT WRITE TO A DOCUMENT. There is no store in scope, so a bug in
 * this file cannot corrupt a notebook — which is the containment property that
 * keeping run state out of `applyAction` actually buys.
 *
 * ── The fairness model ─────────────────────────────────────────────────────
 * One queue per participant, dispatched ROUND-ROBIN, with at most one job
 * running per participant.
 *
 * Global FIFO was the obvious alternative and is wrong here. A student is
 * entitled to twenty runs a minute; under FIFO they may legitimately spend all
 * twenty in a burst, and the rest of the class waits behind twenty jobs without
 * a single check having failed — honest traffic, no authorization error, bad
 * outcome, which is the T9 shape. Round-robin makes waiting time a function of
 * how many PEOPLE are ahead of you rather than how many jobs, so one student
 * submitting fifty costs everybody else exactly one job-slot.
 *
 * The per-participant running cap is what makes that true in the presence of
 * spare capacity: without it, one participant's fifty jobs would fill all eight
 * slots the moment the queue drained.
 */

/**
 * The part of a job the queue reads: whose it is, which cell, and the client's
 * correlation token. Everything else is the PAYLOAD — carried, never
 * interpreted, handed back to the runner.
 *
 * Generic because a second consumer arrived in Phase 4: the AI tutor is a
 * scarcer resource than execution (one slot, ~30 s a reply) with exactly the
 * same scheduling problem. Reusing this file rather than writing a second
 * queue means fairness, per-cell replace, the wait ceiling and session cleanup
 * are the ones already tested and attacked here, not new copies of them.
 */
export interface JobBase {
  sessionId: string
  participantId: string
  /**
   * Which cell this run belongs to.
   *
   * NOT a capability and not a document selector — it selects within a job set
   * already decided by `participantId`, exactly as a cell id selects within a
   * document already decided by the caller's token in `applyAction`. Cell ids
   * are public knowledge (forks preserve them), which is precisely why nothing
   * is derived from one on its own.
   */
  cellId: string
  /**
   * The client's correlation token, echoed on every event this job produces and
   * NEVER READ. Same contract as `actionId` on the document path: it exists so
   * the tab that clicked Run recognises its own result, and the server makes no
   * decision of any kind from it.
   */
  runId: string
}

/** What an EXECUTION job carries. The default payload, for the original consumer. */
export interface ExecPayload {
  code: string
  /**
   * Which runtime to use. CARRIED, NEVER INTERPRETED — nothing in this file
   * branches on it; it is handed straight back to the runner.
   *
   * It rides on the job rather than living in a side map keyed by job id, and
   * that is not a style preference. `submit` dispatches synchronously: a job
   * can be running before `submit` has returned, so anything the runner needs
   * that was registered AFTER the call is registered too late. The first
   * version of this did exactly that and every execution failed. Putting the
   * value on the job makes the ordering unrepresentable rather than merely
   * correct.
   */
  language: LanguageId
}

/** A job as the caller describes it. Identity is already resolved. */
export type JobRequest<P extends object = ExecPayload> = JobBase & P

/** A job the queue has accepted. `jobId` is server-minted and never leaves. */
export type Job<P extends object = ExecPayload> = JobRequest<P> & {
  jobId: string
  enqueuedAt: number
}

export type JobRejection = 'QUEUE_FULL'

export type SubmitResult =
  | { ok: true; jobId: string }
  | { ok: false; reason: JobRejection }

/**
 * What the queue reports.
 *
 * Every one of these carries the owning participant, and the transport routes
 * on that field alone. There is deliberately no event here that describes more
 * than one participant's work, so there is no shape a session-wide fan-out
 * could even be written against.
 */
export type QueueEvent<P extends object = ExecPayload, R = ExecuteResponse> =
  | { type: 'queued'; job: Job<P>; position: number }
  | { type: 'started'; job: Job<P> }
  | { type: 'finished'; job: Job<P>; result: R }
  | { type: 'failed'; job: Job<P>; reason: JobFailureReason }

export interface QueueOptions<P extends object = ExecPayload, R = ExecuteResponse> {
  maxConcurrent: number
  maxQueuedPerParticipant: number
  maxQueueWaitMs: number
  /** Runs one job. Injected so the queue can be tested without Piston. */
  run: (job: Job<P>, signal: AbortSignal) => Promise<R>
  /** Where events go. Called synchronously; must never throw. */
  emit: (event: QueueEvent<P, R>) => void
  /** Mints a job id. Injected only so tests can make ids predictable. */
  newJobId: () => string
  now?: () => number
}

interface RunningJob<P extends object> {
  job: Job<P>
  controller: AbortController
}

/**
 * One participant's lane.
 *
 * Keyed by `sessionId:participantId` rather than the participant alone. A
 * participant id is unique across sessions, so the session half is redundant
 * for lookup — it is there so that ending a session can find and drop its lanes
 * without scanning every job in the system.
 */
type LaneKey = string

const laneKey = (sessionId: string, participantId: string): LaneKey =>
  `${sessionId}:${participantId}`

export interface ExecutionQueue<P extends object = ExecPayload> {
  submit: (request: JobRequest<P>) => SubmitResult
  /**
   * Stops this participant's job for this cell, running or waiting.
   *
   * TAKES THE OWNER'S IDENTITY, not a job id. There is no way to name someone
   * else's job, because the only handle the caller has is their own identity
   * plus a cell — the same shape as `ownDocument` taking no identifier.
   */
  cancel: (sessionId: string, participantId: string, cellId: string) => boolean
  /** Drops everything belonging to a session. For `session/ended`. */
  dropSession: (sessionId: string) => void
  /** Counts, for tests and for reasoning about leaks. */
  stats: () => { running: number; waiting: number; lanes: number }
  /** Clears everything, aborting in-flight work. For tests and shutdown. */
  reset: () => void
}

export function createQueue<P extends object = ExecPayload, R = ExecuteResponse>(
  options: QueueOptions<P, R>,
): ExecutionQueue<P> {
  const {
    maxConcurrent,
    maxQueuedPerParticipant,
    maxQueueWaitMs,
    run,
    emit,
    newJobId,
    now = Date.now,
  } = options

  /**
   * laneKey -> that participant's waiting jobs and their turn-taking state.
   *
   * ── Why `lastServed` and not an array to rotate ───────────────────────────
   * The first version kept a `rotation: LaneKey[]` and moved a lane to the back
   * when it was served. That is the textbook round-robin and it is WRONG HERE,
   * because lanes are created and destroyed constantly: when a lane is served
   * while it is the only one, moving it to the back is a no-op, and every lane
   * created afterwards is appended BEHIND it — behind a participant who has
   * already had a turn. A test caught it as Alice being dispatched twice while
   * Bob and Carol, who had never run anything, waited.
   *
   * Least-recently-served fixes it by construction. A brand-new lane carries
   * `lastServed: 0`, which is smaller than any served lane's tick, so someone
   * who has never had a turn always goes before someone who has — which is the
   * anti-starvation property stated directly rather than emulated by list
   * order.
   */
  interface Lane {
    jobs: Job<P>[]
    /** The tick at which this lane last had a job dispatched. 0 = never. */
    lastServed: number
    /** Creation order, breaking ties between lanes that are equally overdue. */
    seq: number
  }

  const lanes = new Map<LaneKey, Lane>()
  let tick = 0
  let created = 0
  /** jobId -> in-flight work. */
  const running = new Map<string, RunningJob<P>>()
  /** laneKey -> jobId, enforcing one running job per participant. */
  const runningByLane = new Map<LaneKey, string>()
  /**
   * jobId -> the position last reported for it.
   *
   * Positions change for everyone behind a dispatch, and re-announcing an
   * unchanged number to sixty people every time a job starts is noise that
   * grows with the class. Only an actual change is emitted.
   */
  const reportedPositions = new Map<string, number>()

  function lane(key: LaneKey): Lane {
    const existing = lanes.get(key)
    if (existing) return existing
    const fresh: Lane = { jobs: [], lastServed: 0, seq: (created += 1) }
    lanes.set(key, fresh)
    return fresh
  }

  /**
   * Forgets a lane once it holds nothing and is running nothing.
   *
   * Without this the map grows by one entry per participant the process has
   * ever seen — the same slow leak `sweepLimitWindows` reclaims for rate-limit
   * windows and `presence.ts` avoids by dropping empty maps. A queue that
   * remembers everyone who ever ran a cell is a leak keyed on the class list.
   */
  function forgetIfEmpty(key: LaneKey): void {
    const entry = lanes.get(key)
    if (entry && entry.jobs.length === 0 && !runningByLane.has(key)) {
      lanes.delete(key)
    }
  }

  /**
   * Announces every waiting job's place, in the order they will actually be
   * dispatched — so the number a student sees is a prediction they can trust
   * rather than a count of everything ahead of them in submission order.
   */
  function positionsChanged(): void {
    let position = 0
    for (const entry of orderedLanes()) {
      for (const job of entry.jobs) {
        position += 1
        if (reportedPositions.get(job.jobId) === position) continue
        reportedPositions.set(job.jobId, position)
        emit({ type: 'queued', job, position })
      }
    }
  }

  /** Lanes in turn order: least recently served first, then oldest lane. */
  function orderedLanes(): Lane[] {
    return [...lanes.values()].sort(
      (a, b) => a.lastServed - b.lastServed || a.seq - b.seq,
    )
  }

  function fail(job: Job<P>, reason: JobFailureReason): void {
    reportedPositions.delete(job.jobId)
    emit({ type: 'failed', job, reason })
  }

  /**
   * Drops jobs that have waited too long, BEFORE choosing what to dispatch.
   *
   * Checked here rather than only when a job reaches the front, because a job
   * that never reaches the front is exactly the one that has waited too long.
   * The scan is over everything waiting, which is bounded by the seat cap times
   * the per-participant queue depth — a few hundred entries at worst.
   */
  function pruneExpired(at: number): boolean {
    let dropped = false
    for (const [key, entry] of [...lanes]) {
      for (let i = entry.jobs.length - 1; i >= 0; i -= 1) {
        const job = entry.jobs[i]!
        if (at - job.enqueuedAt < maxQueueWaitMs) continue
        entry.jobs.splice(i, 1)
        fail(job, 'QUEUE_TIMEOUT')
        dropped = true
      }
      forgetIfEmpty(key)
    }
    return dropped
  }

  /**
   * The next job to run, round-robin across lanes that are not already busy.
   *
   * Walks the rotation from the front, skipping any lane with a job already
   * running, and moves the lane it served to the BACK. That rotation is the
   * fairness mechanism: a lane cannot be served twice while another lane with
   * work is waiting, however many jobs it has queued.
   */
  function takeNext(): Job<P> | null {
    let chosen: Lane | null = null

    for (const [key, entry] of lanes) {
      if (entry.jobs.length === 0) continue
      // One running job per participant. This is what makes round-robin mean
      // anything when slots are free: without it, the lane at the front would
      // take every one of them.
      if (runningByLane.has(key)) continue
      if (
        chosen === null ||
        entry.lastServed < chosen.lastServed ||
        (entry.lastServed === chosen.lastServed && entry.seq < chosen.seq)
      ) {
        chosen = entry
      }
    }

    if (chosen === null) return null

    chosen.lastServed = (tick += 1)
    return chosen.jobs.shift()!
  }

  function start(job: Job<P>): void {
    const key = laneKey(job.sessionId, job.participantId)
    const controller = new AbortController()

    running.set(job.jobId, { job, controller })
    runningByLane.set(key, job.jobId)
    reportedPositions.delete(job.jobId)

    emit({ type: 'started', job })

    void run(job, controller.signal)
      .then((result) => {
        // A cancelled job has already been reported as failed. Reporting a
        // result as well would give the client two endings for one run.
        if (!running.has(job.jobId)) return
        emit({ type: 'finished', job, result })
      })
      .catch(() => {
        if (!running.has(job.jobId)) return
        // The queue does not distinguish upstream failure modes; `jobs.ts`
        // classifies before this point and everything reaching here is
        // "the backend did not answer".
        fail(job, 'BACKEND_UNAVAILABLE')
      })
      .finally(() => {
        if (running.get(job.jobId)?.controller !== controller) return
        running.delete(job.jobId)
        runningByLane.delete(key)
        forgetIfEmpty(key)
        pump()
      })
  }

  /** Fills every free slot, then reports whatever positions moved. */
  function pump(): void {
    pruneExpired(now())

    while (running.size < maxConcurrent) {
      const job = takeNext()
      if (!job) break
      start(job)
    }

    positionsChanged()
  }

  function findWaiting(key: LaneKey, cellId: string): number {
    return (lanes.get(key)?.jobs ?? []).findIndex((job) => job.cellId === cellId)
  }

  return {
    submit(request) {
      const key = laneKey(request.sessionId, request.participantId)
      const entry = lane(key)
      const at = now()

      /**
       * PER-CELL REPLACE, and it is the control that keeps the queue depth cap
       * off the honest student's path.
       *
       * A second submit for a cell that is already waiting replaces the payload
       * IN PLACE — same position in the lane, new code, new correlation token.
       * The student who mistyped and wants to re-run therefore never consumes a
       * second slot and can never be refused for it, which is a stronger
       * property than choosing a generous ceiling: it does not depend on the
       * ceiling being generous enough.
       *
       * The position is kept rather than reset because losing your place is a
       * punishment for fixing a mistake. `enqueuedAt` IS refreshed, so the
       * drop-after-waiting clock measures how long the current payload has been
       * waiting rather than how long ago the first attempt was made.
       */
      const waitingAt = findWaiting(key, request.cellId)
      if (waitingAt !== -1) {
        const existing = entry.jobs[waitingAt]!
        // The whole new payload, over the old — same jobId, same place. The
        // identity fields in `request` are identical by construction: the lane
        // was found from them.
        const replaced: Job<P> = {
          ...existing,
          ...request,
          jobId: existing.jobId,
          enqueuedAt: at,
        }
        entry.jobs[waitingAt] = replaced
        // Forget the reported position so the replacement is announced with its
        // new `runId`; the client is otherwise still tracking the old one.
        reportedPositions.delete(replaced.jobId)
        pump()
        return { ok: true, jobId: replaced.jobId }
      }

      /**
       * A re-run of a cell that is currently RUNNING cancels it first, which
       * mirrors what the client already does with `abort(id)`: a slow first
       * response must never land after a fast second one and overwrite it.
       */
      const runningJobId = runningByLane.get(key)
      const runningJob = runningJobId ? running.get(runningJobId) : undefined
      if (runningJob && runningJob.job.cellId === request.cellId) {
        cancelRunning(key, runningJob)
      }

      if (entry.jobs.length >= maxQueuedPerParticipant) {
        forgetIfEmpty(key)
        return { ok: false, reason: 'QUEUE_FULL' }
      }

      const job: Job<P> = {
        ...request,
        jobId: newJobId(),
        enqueuedAt: at,
      }
      entry.jobs.push(job)
      pump()
      return { ok: true, jobId: job.jobId }
    },

    cancel(sessionId, participantId, cellId) {
      const key = laneKey(sessionId, participantId)

      const waitingAt = findWaiting(key, cellId)
      if (waitingAt !== -1) {
        const [job] = lanes.get(key)!.jobs.splice(waitingAt, 1)
        if (job) fail(job, 'CANCELLED')
        forgetIfEmpty(key)
        pump()
        return true
      }

      const runningJobId = runningByLane.get(key)
      const runningJob = runningJobId ? running.get(runningJobId) : undefined
      if (runningJob && runningJob.job.cellId === cellId) {
        cancelRunning(key, runningJob)
        pump()
        return true
      }

      return false
    },

    dropSession(sessionId) {
      const prefix = `${sessionId}:`

      for (const [key, entry] of [...lanes]) {
        if (!key.startsWith(prefix)) continue
        for (const job of entry.jobs) fail(job, 'SESSION_ENDED')
        entry.jobs.length = 0
        lanes.delete(key)
      }

      for (const [key, jobId] of [...runningByLane]) {
        if (!key.startsWith(prefix)) continue
        const entry = running.get(jobId)
        if (entry) cancelRunning(key, entry, 'SESSION_ENDED')
      }

      pump()
    },

    stats() {
      let waiting = 0
      for (const entry of lanes.values()) waiting += entry.jobs.length
      return { running: running.size, waiting, lanes: lanes.size }
    },

    reset() {
      for (const [, entry] of running) entry.controller.abort()
      running.clear()
      runningByLane.clear()
      lanes.clear()
      tick = 0
      created = 0
      reportedPositions.clear()
    },
  }

  /**
   * Stops an in-flight job and reports it once.
   *
   * The bookkeeping is removed BEFORE the abort so that the runner's `.then`
   * and `.catch` both see a job that is no longer running and stay quiet — one
   * job produces exactly one ending, never a cancellation followed by a late
   * result.
   */
  function cancelRunning(
    key: LaneKey,
    entry: RunningJob<P>,
    reason: JobFailureReason = 'CANCELLED',
  ): void {
    running.delete(entry.job.jobId)
    runningByLane.delete(key)
    entry.controller.abort()
    fail(entry.job, reason)
    forgetIfEmpty(key)
  }
}
