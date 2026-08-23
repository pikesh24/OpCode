import { randomUUID } from 'node:crypto'

import { createApp } from '../../src/app.js'
import {
  createSessionRateLimit,
  executeIpRateLimit,
  joinRateLimit,
} from '../../src/middleware/rateLimit.js'
import type { NotebookDoc } from '../../src/session/notebook.js'
import { applyAction, createSession, joinSession } from '../../src/session/service.js'
import { listen, type TestServer } from './server.js'

/**
 * Setup for the authorization suite.
 *
 * Sessions are created through the SERVICE rather than through the HTTP routes,
 * for one specific reason: `createSessionRateLimit` allows ten creations per
 * minute per address, and every test in this file runs from 127.0.0.1. Driving
 * setup through the routes would mean the eleventh test failing with a 429 that
 * has nothing to do with what it was checking — a red that looks like a
 * regression and is not.
 *
 * The ASSERTIONS all go over real HTTP, through the real middleware chain, so
 * nothing about the authorization path is bypassed. Only the fixture is.
 */

/** Every test connects from here, so every per-IP limiter shares one key. */
export const TEST_IP = '127.0.0.1'

/**
 * Clears the per-IP limiters between tests.
 *
 * The limiters are module-level singletons shared by every `createApp()`, so
 * without this a suite accumulates hits across unrelated tests and the later
 * ones fail with a 429 that has nothing to do with what they were checking.
 * This bit us honestly the first time it ran — the join limiter counted the
 * deliberate failures from the enumeration tests and then rejected a perfectly
 * valid join two tests later.
 *
 * Only the per-IP limiters need this. The per-participant and per-session ones
 * are keyed on ids that are fresh for every fixture, which is the same property
 * that makes them work for a classroom behind one NAT.
 */
export function resetIpRateLimits(ip: string = TEST_IP): void {
  for (const limiter of [joinRateLimit, createSessionRateLimit, executeIpRateLimit]) {
    limiter.resetKey(ip)
  }
}

export interface Actor {
  token: string
  participantId: string
}

export interface Classroom {
  server: TestServer
  sessionId: string
  joinCode: string
  teacher: Actor
  /** Two of them, because "another student's fork" needs a second student. */
  alice: Actor
  bob: Actor
  /** Ids of the cells the teacher created before anyone joined. */
  sharedCellIds: string[]
}

export async function makeClassroom(
  options: { realtime?: boolean } = {},
): Promise<Classroom> {
  const server = await listen(createApp(), options)

  const created = await createSession({
    displayName: 'Teacher',
    language: 'python',
  })

  // Two cells on the canonical notebook BEFORE anyone joins, so both students'
  // forks are copies of them and therefore contain the same cell ids. That
  // sharing is the precondition for the attacks this suite runs.
  const sharedCellIds = [randomUUID(), randomUUID()]
  for (const id of sharedCellIds) {
    const result = await applyAction(created.session.id, created.participant.id, {
      type: 'cell/insert',
      cell: { id, code: `# canonical ${id.slice(0, 4)}\n` },
      afterId: null,
    })
    if (!result.ok) throw new Error(`fixture setup failed: ${result.reason}`)
  }

  const alice = await join(created.session.joinCode, 'Alice')
  const bob = await join(created.session.joinCode, 'Bob')

  return {
    server,
    sessionId: created.session.id,
    joinCode: created.session.joinCode,
    teacher: { token: created.token, participantId: created.participant.id },
    alice,
    bob,
    sharedCellIds,
  }
}

async function join(joinCode: string, displayName: string): Promise<Actor> {
  const result = await joinSession({ joinCode, displayName })
  if (!result.ok) throw new Error(`fixture join failed: ${result.detail}`)
  return { token: result.token, participantId: result.participant.id }
}

export interface ApiResult<T = Record<string, unknown>> {
  status: number
  body: T & { error?: string; message?: string }
}

/**
 * One request against the real app.
 *
 * `token` is optional and, when absent, NO Authorization header is sent at all
 * — as opposed to an empty one. Both are worth testing and they are different
 * requests, so the helper does not blur them.
 */
export async function api<T = Record<string, unknown>>(
  base: string,
  path: string,
  init: {
    method?: string
    token?: string | null
    body?: unknown
    /** Escape hatch for testing malformed schemes, e.g. `token abc`. */
    rawAuthorization?: string
  } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {}
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  if (init.rawAuthorization !== undefined) {
    headers['Authorization'] = init.rawAuthorization
  } else if (init.token) {
    headers['Authorization'] = `Bearer ${init.token}`
  }

  const response = await fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })

  const text = await response.text()
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : {}) as ApiResult<T>['body'],
  }
}

/** Reads a participant's own workspace over HTTP. */
export async function readOwnDoc(
  base: string,
  sessionId: string,
  token: string,
): Promise<NotebookDoc> {
  const result = await api<{ notebook: NotebookDoc }>(
    base,
    `/api/sessions/${sessionId}/workspace`,
    { token },
  )
  if (result.status !== 200) {
    throw new Error(`expected to read own workspace, got ${result.status}`)
  }
  return result.body.notebook
}

/** The code of one cell in one document, for before/after comparisons. */
export function codeOf(doc: NotebookDoc, cellId: string): string | undefined {
  return doc.cells.find((c) => c.id === cellId)?.code
}

export function cellIds(doc: NotebookDoc): string[] {
  return doc.cells.map((c) => c.id)
}
