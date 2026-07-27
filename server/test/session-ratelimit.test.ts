import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { api, resetIpRateLimits } from './helpers/session.js'
import { listen, type TestServer } from './helpers/server.js'

/**
 * The rate-limiting rework, and specifically the claim that motivated it.
 *
 * Needs NOTHING running. Piston is pointed at a dead port so that execution
 * requests fail fast — the limiters run BEFORE the backend call, so a 503 still
 * consumes a unit of budget and the transition to 429 is observable without any
 * code actually executing.
 *
 * The property under test throughout is that a limit is keyed on the thing it
 * was meant to describe. Phase 2 keyed the execution limit on an IP address,
 * which meant thirty students behind one school NAT shared one budget of twenty
 * runs a minute: the control stopped defending against abuse and became a
 * denial of service against the class.
 */

const DEAD_PISTON = 'http://127.0.0.1:9'

let server: TestServer
let originalUrl: string | undefined
let createSession: typeof import('../src/session/service.js').createSession
let joinSession: typeof import('../src/session/service.js').joinSession

beforeAll(async () => {
  originalUrl = process.env.PISTON_URL
  process.env.PISTON_URL = DEAD_PISTON
  vi.resetModules()

  // Every execution here fails on purpose and the error handler logs a stack
  // for each. Correct behaviour, but it buries what a reader should notice.
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})

  const { createApp } = await import('../src/app.js')
  server = await listen(createApp())

  // From the reset module graph, so these write into the store the app reads.
  const service = await import('../src/session/service.js')
  createSession = service.createSession
  joinSession = service.joinSession
})

afterAll(async () => {
  vi.restoreAllMocks()
  await server?.close()
  if (originalUrl === undefined) delete process.env.PISTON_URL
  else process.env.PISTON_URL = originalUrl
})

beforeEach(() => {
  resetIpRateLimits()
})

/**
 * The limiters this file exercises are singletons in the module graph the app
 * was imported from, so they must be reset through that same graph rather than
 * through the statically-imported ones the helper uses.
 */
async function resetLimitersInAppGraph(): Promise<void> {
  const limits = await import('../src/middleware/rateLimit.js')
  for (const limiter of [
    limits.joinRateLimit,
    limits.createSessionRateLimit,
    limits.executeIpRateLimit,
  ]) {
    limiter.resetKey('127.0.0.1')
  }
}

async function run(sessionId: string, token: string): Promise<number> {
  const result = await api(server.url, `/api/sessions/${sessionId}/execute`, {
    method: 'POST',
    token,
    body: { code: 'print(1)' },
  })
  return result.status
}

describe('the NAT problem is fixed', () => {
  /**
   * THE CENTRAL CLAIM.
   *
   * Two participants in the same session, from the same address — which is what
   * two students in one classroom are. The first exhausts a full budget of
   * twenty runs. The second must be unaffected.
   *
   * Under phase 2's per-IP limit this test is impossible to pass: the second
   * student's first request would be the twenty-first from that address.
   */
  test('one participant exhausting their budget does not affect another', async () => {
    await resetLimitersInAppGraph()

    const teacher = await createSession({ displayName: 'T', language: 'python' })
    const joined = await joinSession({
      joinCode: teacher.session.joinCode,
      displayName: 'S',
    })
    if (!joined.ok) throw new Error('fixture join failed')

    // Burn the teacher's twenty. A dead Piston answers 503; the limiter has
    // already counted the request by then.
    const statuses: number[] = []
    for (let i = 0; i < 21; i += 1) {
      statuses.push(await run(teacher.session.id, teacher.token))
    }

    expect(statuses.slice(0, 20).every((s) => s === 503)).toBe(true)
    expect(statuses[20]).toBe(429)

    // The student, from the identical address, still has their own full budget.
    expect(await run(teacher.session.id, joined.token)).toBe(503)
  })

  test('the 429 body names no internal detail', async () => {
    await resetLimitersInAppGraph()

    const teacher = await createSession({ displayName: 'T', language: 'python' })
    for (let i = 0; i < 20; i += 1) await run(teacher.session.id, teacher.token)

    const result = await api(server.url, `/api/sessions/${teacher.session.id}/execute`, {
      method: 'POST',
      token: teacher.token,
      body: { code: 'print(1)' },
    })

    expect(result.status).toBe(429)
    expect(result.body.error).toBe('RATE_LIMITED')
    expect(JSON.stringify(result.body)).not.toContain('127.0.0.1')
  })
})

describe('join attempts', () => {
  /**
   * The other half of the same insight, applied to the door.
   *
   * Counting every join would recreate the NAT problem at 9am: thirty students
   * behind one address, all joining at once, against a limit low enough to stop
   * enumeration. Counting only FAILURES separates the populations exactly,
   * because a real classroom fails approximately never and an enumerator fails
   * every single time.
   */
  test('successful joins are not counted, so a whole class can arrive at once', async () => {
    await resetLimitersInAppGraph()

    const teacher = await createSession({ displayName: 'T', language: 'python' })

    // Well past the limit of ten, all from one address.
    for (let i = 0; i < 30; i += 1) {
      const result = await api(server.url, '/api/sessions/join', {
        method: 'POST',
        body: { joinCode: teacher.session.joinCode, displayName: `Student ${i}` },
      })
      expect(result.status, `join ${i}`).toBe(201)
    }
  })

  test('failed joins are counted and cut off code guessing', async () => {
    await resetLimitersInAppGraph()

    const statuses: number[] = []
    for (let i = 0; i < 11; i += 1) {
      const result = await api(server.url, '/api/sessions/join', {
        method: 'POST',
        // Well-formed and wrong: the shape passes validation and the lookup
        // misses, which is exactly what an enumerator's traffic looks like.
        body: { joinCode: `ZZZZZZZ${'ABCDEFGHJK'[i]!}`, displayName: 'M' },
      })
      statuses.push(result.status)
    }

    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true)
    expect(statuses[10]).toBe(429)
  })

  /**
   * The interaction that would quietly undo the whole design: an attacker who
   * has burned their failure budget must not be able to reset it by landing a
   * correct guess. `skipSuccessfulRequests` only skips COUNTING a success; it
   * does not clear what came before.
   */
  test('a success does not clear an attacker’s accumulated failures', async () => {
    await resetLimitersInAppGraph()

    const teacher = await createSession({ displayName: 'T', language: 'python' })

    for (let i = 0; i < 10; i += 1) {
      await api(server.url, '/api/sessions/join', {
        method: 'POST',
        body: { joinCode: `ZZZZZZZ${'ABCDEFGHJK'[i]!}`, displayName: 'M' },
      })
    }

    // A correct code, which would succeed if the budget had been cleared.
    const afterSuccess = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: teacher.session.joinCode, displayName: 'M' },
    })
    expect(afterSuccess.status).toBe(429)
  })
})

describe('session creation', () => {
  test('is capped per address', async () => {
    await resetLimitersInAppGraph()

    const statuses: number[] = []
    for (let i = 0; i < 11; i += 1) {
      const result = await api(server.url, '/api/sessions', {
        method: 'POST',
        body: { displayName: 'T', language: 'python' },
      })
      statuses.push(result.status)
    }

    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true)
    expect(statuses[10]).toBe(429)
  })
})
