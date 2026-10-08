import { randomUUID } from 'node:crypto'

import { createQueue, type Job } from '../execution/queue.js'
import { publishSessionEvent } from '../session/events.js'
import { sessionSnapshot } from '../session/service.js'
import { tryConsume } from './budget.js'
import { checkReply, WITHHELD_REPLY, type Ledger } from './check.js'
import {
  TUTOR_BUDGET_WINDOW_MS,
  TUTOR_CANCEL_WINDOW_MS,
  TUTOR_CANCELS_PER_PARTICIPANT,
  TUTOR_GENERATIONS_PER_PARTICIPANT,
  TUTOR_GENERATIONS_PER_SESSION,
  TUTOR_MAX_REGENERATIONS,
  TUTOR_MAX_WAIT_MS,
  TUTOR_SLOTS,
  tutorAdmits,
} from './config.js'
import { generate, TutorUnavailableError, verifyModel } from './ollama.js'
import { prepareTutorPrompt, type TutorInput } from './prompt.js'
import type { TutorRefusal, TutorUpdate } from './types.js'

/**
 * THE TUTOR'S CHOKEPOINT — the third, alongside `applyAction` (documents) and
 * `execution/jobs.ts` (runs), and built to the same rules:
 *
 *   - `sessionId` and `participantId` are ARGUMENTS from an authenticated
 *     connection. Nothing here reads identity from a payload.
 *   - The student's code is read from THEIR OWN fork by cell id, via the same
 *     `sessionSnapshot` → `ownDocument` path every read uses. The cell id
 *     selects within a document already chosen by identity (A7's property), so
 *     naming a cell id shared with another student reaches your own copy.
 *   - The exercise is the teacher's CURRENT canonical text for that cell id —
 *     never the fork's `originalCode`, which a student sets on any cell they
 *     insert (`notebook.ts`, `cell/insert`) and is therefore their text.
 *   - Every limit lives here, below the transport. There is one door today (a
 *     socket; there is deliberately no HTTP route), and a second door added
 *     later would inherit these counters rather than get its own.
 *
 * ── Retention ──────────────────────────────────────────────────────────────
 * One question at a time, no conversation history. The server keeps, per
 * participant per cell, only the HASHES of code lines already disclosed (the
 * check's ledger) — never question or reply text — plus which ask is in
 * flight. All of it is in memory and dropped when the session ends.
 */

interface AskPayload {
  input: TutorInput
}

interface AskResult {
  reply: string
}

export interface AskRequest {
  askId: string
  cellId: string
  question: string
  output: string | null
}

const laneKey = (sessionId: string, participantId: string): string =>
  `${sessionId}:${participantId}`

/** laneKey -> the one ask this participant has in flight. */
const outstanding = new Map<string, { askId: string; cellId: string }>()

/** `session:participant:cell` -> hashes of code lines already disclosed. */
const ledgers = new Map<string, Ledger>()

const ledgerKey = (job: Job<AskPayload>): string =>
  `${job.sessionId}:${job.participantId}:${job.cellId}`

/** Refused-ask attempts, per participant per minute. See `askTutor`. */
const ATTEMPT_WINDOW_MS = 60_000
const ATTEMPTS_PER_PARTICIPANT = 30

/**
 * Charges ONE generation to both tiers. Called once at admission and once more
 * before a regeneration, so a regenerated reply costs two — the student pays
 * for every reply the model writes, including the ones they never see.
 */
function chargeGeneration(sessionId: string, participantId: string): boolean {
  return tryConsume(
    [
      { key: `tutor:gen:p:${participantId}`, limit: TUTOR_GENERATIONS_PER_PARTICIPANT },
      { key: `tutor:gen:s:${sessionId}`, limit: TUTOR_GENERATIONS_PER_SESSION },
    ],
    TUTOR_BUDGET_WINDOW_MS,
  )
}

function publish(job: Job<AskPayload>, update: Omit<TutorUpdate, 'askId' | 'cellId'>): void {
  publishSessionEvent({
    type: 'tutor/update',
    sessionId: job.sessionId,
    participantId: job.participantId,
    update: { askId: job.runId, cellId: job.cellId, ...update },
  })
}

function settle(job: Job<AskPayload>): void {
  const key = laneKey(job.sessionId, job.participantId)
  if (outstanding.get(key)?.askId === job.runId) outstanding.delete(key)
}

/**
 * One ask, run to completion: generate, check, at most one regeneration, then
 * the fixed fallback. Never a loop.
 */
async function runAsk(job: Job<AskPayload>, signal: AbortSignal): Promise<AskResult> {
  /**
   * The pinned digest, checked on EVERY ask rather than once at boot, so a tag
   * repointed mid-lesson — including at a `*-cloud` model that would ship this
   * student's code to ollama.com — is refused on the very next question.
   */
  const verified = await verifyModel(signal)
  if (!verified.ok) {
    console.error('[tutor] model check failed:', verified.reason)
    throw new TutorUnavailableError(verified.reason)
  }

  // Already validated at admission; rendered again here for a fresh marker
  // suffix. Pure, so it cannot newly fail.
  const prepared = prepareTutorPrompt(job.input)
  if (!prepared.ok) throw new TutorUnavailableError(`input rejected late: ${prepared.reason}`)

  const key = ledgerKey(job)
  const ledger = ledgers.get(key) ?? new Set<string>()
  const context = { studentCode: job.input.code, exerciseCode: job.input.exercise }

  for (let attempt = 0; ; attempt += 1) {
    const generation = await generate(prepared.messages, signal)
    const verdict = checkReply(generation.content, context, ledger)

    // Counts and timings only. No question text, no reply text — this log is
    // the only thing the tutor writes anywhere, and attack P20 checks it.
    console.info('[tutor] generation', {
      promptTokens: generation.promptTokens,
      replyTokens: generation.replyTokens,
      durationMs: generation.durationMs,
      attempt,
      withheld: verdict.ok ? null : verdict.why,
    })

    if (verdict.ok) {
      // Committed when the reply is released, not when it is generated. (If the
      // ask is cancelled in the instant after this, the lines are counted
      // without being seen — conservative, and never the other way round.)
      for (const line of verdict.disclosed) ledger.add(line)
      ledgers.set(key, ledger)
      return { reply: generation.content }
    }

    if (attempt >= TUTOR_MAX_REGENERATIONS) break
    // A regeneration is a generation: charged like one. Out of budget means
    // the fallback, not a refusal — the reply is withheld either way, and the
    // student must not be able to tell which limit they reached.
    if (!chargeGeneration(job.sessionId, job.participantId)) break
  }

  return { reply: WITHHELD_REPLY }
}

const queue = createQueue<AskPayload, AskResult>({
  maxConcurrent: TUTOR_SLOTS,
  // One outstanding ask per participant is enforced in `askTutor`; this only
  // has to admit it.
  maxQueuedPerParticipant: 1,
  /**
   * The backstop. Admission control should already have refused anything that
   * would wait this long; this catches a reply that runs past its measured
   * worst, so the queue still cannot hold a student indefinitely.
   */
  maxQueueWaitMs: TUTOR_MAX_WAIT_MS,
  newJobId: () => randomUUID(),
  run: runAsk,
  emit: (event) => {
    switch (event.type) {
      case 'queued':
        publish(event.job, { status: 'queued', position: event.position })
        return
      case 'started':
        publish(event.job, { status: 'thinking' })
        return
      case 'finished':
        settle(event.job)
        publish(event.job, { status: 'done', reply: event.result.reply })
        return
      case 'failed':
        settle(event.job)
        publish(event.job, { status: 'failed', reason: event.reason })
        return
    }
  },
})

/**
 * Asks the tutor about one of the caller's own cells.
 *
 * ── Order of refusals ──────────────────────────────────────────────────────
 * Unlike execution (budget first, admission second), the generation budget is
 * charged LAST, only once the ask is certain to be queued. A refusal for the
 * class being busy produced no generation, and charging for it would make a
 * student pay for other people's questions. What a refused ask does cost —
 * one in-memory session read — is bounded by a cheap attempts limit taken
 * first, so a client spamming asks into a busy tutor is still metered.
 *
 * ── The reservation ────────────────────────────────────────────────────────
 * The outstanding slot is reserved BEFORE the session read and released on
 * every refusal. Checking and then awaiting would let two simultaneous asks
 * from one participant both pass the check — the same check-then-await race
 * `applyAction` closes with its lock.
 */
export async function askTutor(
  sessionId: string,
  participantId: string,
  request: AskRequest,
): Promise<{ ok: true } | { ok: false; reason: TutorRefusal }> {
  if (
    !tryConsume(
      [{ key: `tutor:attempt:${participantId}`, limit: ATTEMPTS_PER_PARTICIPANT }],
      ATTEMPT_WINDOW_MS,
    )
  ) {
    return { ok: false, reason: 'RATE_LIMITED' }
  }

  const lane = laneKey(sessionId, participantId)
  if (outstanding.has(lane)) return { ok: false, reason: 'ALREADY_ASKING' }
  outstanding.set(lane, { askId: request.askId, cellId: request.cellId })

  const refuse = (reason: TutorRefusal) => {
    outstanding.delete(lane)
    return { ok: false as const, reason }
  }

  const snapshot = await sessionSnapshot(sessionId, participantId)
  if (!snapshot) return refuse('SESSION_GONE')

  const cell = snapshot.doc.cells.find((c) => c.id === request.cellId)
  if (!cell) return refuse('UNKNOWN_CELL')

  const input: TutorInput = {
    // Null for the teacher, whose own document IS the canonical one; null for
    // a cell the student inserted, which the teacher's notebook does not have.
    exercise: snapshot.canonical?.cells.find((c) => c.id === request.cellId)?.code ?? null,
    code: cell.code,
    question: request.question,
    output: request.output,
  }

  const prepared = prepareTutorPrompt(input)
  if (!prepared.ok) return refuse(prepared.reason)

  // Synchronous from here to `submit`: nothing can be admitted in between.
  const { running, waiting } = queue.stats()
  if (!tutorAdmits(running + waiting)) return refuse('TUTOR_BUSY')

  if (!chargeGeneration(sessionId, participantId)) return refuse('RATE_LIMITED')

  const submitted = queue.submit({
    sessionId,
    participantId,
    cellId: request.cellId,
    runId: request.askId,
    input,
  })
  if (!submitted.ok) return refuse('TUTOR_BUSY')

  return { ok: true }
}

/**
 * Stops the caller's ask, if they have one. Takes no id at all: a participant
 * has at most one ask, found from their identity — there is nothing on the
 * wire that could name someone else's. Metered, unlike `run:cancel` (Q8).
 */
export function cancelAsk(sessionId: string, participantId: string): void {
  if (
    !tryConsume(
      [{ key: `tutor:cancel:${participantId}`, limit: TUTOR_CANCELS_PER_PARTICIPANT }],
      TUTOR_CANCEL_WINDOW_MS,
    )
  ) {
    return
  }
  const ask = outstanding.get(laneKey(sessionId, participantId))
  if (ask) queue.cancel(sessionId, participantId, ask.cellId)
}

/** Drops a session's asks and everything the tutor remembers about it. */
export function dropSessionTutor(sessionId: string): void {
  queue.dropSession(sessionId)
  const prefix = `${sessionId}:`
  for (const key of [...ledgers.keys()]) if (key.startsWith(prefix)) ledgers.delete(key)
  for (const key of [...outstanding.keys()]) if (key.startsWith(prefix)) outstanding.delete(key)
}

/** Logs whether the pinned model is available. Never blocks boot. */
export async function checkTutorModel(): Promise<void> {
  const verified = await verifyModel()
  if (verified.ok) console.log('[tutor] model verified: pinned gemma3:4b digest present')
  else console.warn(`[tutor] UNAVAILABLE until fixed — ${verified.reason}`)
}

/** For tests and for reasoning about leaks. */
export function tutorStats(): {
  running: number
  waiting: number
  outstanding: number
  ledgers: number
} {
  return { ...queue.stats(), outstanding: outstanding.size, ledgers: ledgers.size }
}

/** Clears everything. For tests, which must not inherit each other's asks. */
export function resetTutor(): void {
  queue.reset()
  outstanding.clear()
  ledgers.clear()
}
