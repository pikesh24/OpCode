import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { execute, listen, type Runner, type TestServer } from './helpers/server.js'

/**
 * Needs NOTHING running — in fact it needs Piston to be unreachable, which it
 * arranges for itself by pointing the server at a dead port. It therefore runs
 * identically on a laptop with Docker off and in CI.
 *
 * What it defends is a SECURITY.md claim: when the execution backend is down,
 * the browser is told a fixed, generic sentence and nothing else. The failure
 * this prevents is a future `err.message` reaching the response body, which
 * would hand an unauthenticated caller the internal address of an
 * unauthenticated code-execution engine.
 *
 * `config.ts` reads the environment once at import, so the app is imported
 * dynamically AFTER the override — a static import would capture the real
 * PISTON_URL from `.env` before the override could apply.
 */

const DEAD_PISTON = 'http://127.0.0.1:9'

let server: TestServer
let runner: Runner
let originalUrl: string | undefined

beforeAll(async () => {
  originalUrl = process.env.PISTON_URL
  process.env.PISTON_URL = DEAD_PISTON
  vi.resetModules()

  // Every request here deliberately fails, and the error handler logs each one
  // with a stack. That output is correct behaviour, not a problem — but left
  // unsilenced it buries the things a reader should actually notice.
  vi.spyOn(console, 'error').mockImplementation(() => {})

  const { createApp } = await import('../src/app.js')
  server = await listen(createApp())

  /**
   * Imported dynamically, AFTER `vi.resetModules()`, and this is load-bearing.
   *
   * The reset gives the dynamically-imported app a brand new module graph —
   * including a brand new session store. A statically-imported `createSession`
   * would write into the OLD store, and the session it returned would not exist
   * as far as this server is concerned, so every request below would 404 and
   * the suite would pass for entirely the wrong reason.
   */
  const { createSession } = await import('../src/session/service.js')
  const created = await createSession({ displayName: 'Test', language: 'python' })
  runner = { sessionId: created.session.id, token: created.token }
})

afterAll(async () => {
  vi.restoreAllMocks()
  await server?.close()
  if (originalUrl === undefined) delete process.env.PISTON_URL
  else process.env.PISTON_URL = originalUrl
})

describe('execution backend unreachable', () => {
  test('the server still boots and serves health', async () => {
    const response = await fetch(`${server.url}/api/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  test('a run answers 503 with the fixed generic body', async () => {
    const { status, body } = await execute(server.url, runner, 'print(1)')

    expect(status).toBe(503)
    // Exact equality, not a substring match: an extra field is exactly how a
    // detail leaks, so anything beyond these two keys should fail this test.
    expect(body).toEqual({
      error: 'EXECUTION_UNAVAILABLE',
      message: 'Code execution is temporarily unavailable. Please try again.',
    })
  })

  test('the response leaks no upstream detail', async () => {
    const { body } = await execute(server.url, runner, 'print(1)')
    const serialised = JSON.stringify(body)

    for (const secret of [
      DEAD_PISTON,
      '127.0.0.1',
      ':9',
      'ECONNREFUSED',
      'fetch failed',
      'PistonUnavailableError',
      '/api/v2/execute',
      'piston',
      'Piston',
    ]) {
      expect(serialised).not.toContain(secret)
    }
    // A stack trace would drag file paths along with it.
    expect(serialised).not.toMatch(/\bat \w+|\.ts:\d+|\.js:\d+/)
  })

  /** Posts a raw body to the session's execute route, bypassing the helper. */
  const postRaw = (body: unknown) =>
    fetch(`${server.url}/api/sessions/${runner.sessionId}/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${runner.token}`,
      },
      body: JSON.stringify(body),
    })

  test('a malformed body is rejected before any backend call', async () => {
    // 400, not 503: this never reaches the execution path, so an unreachable
    // engine must not change how a bad request is answered.
    const response = await postRaw({ code: 42 })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { error: string }
    expect(body.error).toBe('INVALID_REQUEST')
  })

  test('a body smuggling runtime controls is rejected', async () => {
    // `.strict()` is load-bearing. Asserted here so a future schema loosening
    // fails a test.
    const response = await postRaw({
      code: 'print(1)',
      version: '2.7.0',
      run_timeout: 999_999,
    })
    expect(response.status).toBe(400)
  })

  /**
   * `language` is no longer the client's to send — it is a property of the
   * session — so it is REJECTED rather than ignored. Accepting and discarding
   * it would let a student in a C++ lesson pick their own runtime the moment
   * some refactor spread the body into the Piston payload.
   */
  test('a body choosing its own language is rejected', async () => {
    const response = await postRaw({ code: 'print(1)', language: 'javascript' })
    expect(response.status).toBe(400)
  })

  /**
   * The route moved under a session in phase 3a. If an unauthenticated
   * `/api/execute` ever comes back, it is the bypass: no identity, and
   * therefore no per-participant limit behind it.
   */
  test('there is no unauthenticated execute route left', async () => {
    const response = await fetch(`${server.url}/api/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'print(1)' }),
    })
    expect(response.status).toBe(404)
  })

  test('execution without a token is refused', async () => {
    const response = await fetch(`${server.url}/api/sessions/${runner.sessionId}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'print(1)' }),
    })
    expect(response.status).toBe(404)
  })
})
