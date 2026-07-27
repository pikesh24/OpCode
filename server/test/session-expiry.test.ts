import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { sessionStore } from '../src/session/index.js'
import {
  createSession,
  joinSession,
  sweepExpiredSessions,
} from '../src/session/service.js'
import { api } from './helpers/session.js'
import { listen, type TestServer } from './helpers/server.js'

/**
 * Expiry, and the property that makes it a guarantee rather than a suggestion.
 *
 * Time is faked rather than configured. Reaching four hours by setting a tiny
 * TTL in the environment would test a config the application never runs with;
 * `vi.setSystemTime` tests the real defaults by moving the clock instead.
 */

let server: TestServer

beforeEach(async () => {
  server = await listen(createApp())
  vi.useFakeTimers({ shouldAdvanceTime: true })
})

afterEach(async () => {
  vi.useRealTimers()
  await server.close()
})

/** Moves the clock forward without waiting. */
function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms)
}

describe('idle expiry', () => {
  /**
   * The property the sweeper cannot provide on its own.
   *
   * A sweeper runs on an interval — a minute, by default — so between a
   * session expiring and being reaped there is a window in which it is still
   * sitting in the store. If reads trusted the sweeper, that window would be a
   * minute of serving sessions that have timed out. Expiry is therefore checked
   * on every read, and this test proves it by never running the sweeper at all.
   */
  test('an expired session is gone on read, with the sweeper never running', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    const alive = await api(server.url, `/api/sessions/${created.session.id}`, {
      token: created.token,
    })
    expect(alive.status).toBe(200)

    advance(config.SESSION_IDLE_TTL_MS + 1_000)

    const dead = await api(server.url, `/api/sessions/${created.session.id}`, {
      token: created.token,
    })
    expect(dead.status).toBe(404)
  })

  test('activity postpones expiry', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    // Three quarters of the way to the timeout, then act, then three quarters
    // again — past the original deadline but not past the extended one.
    advance(config.SESSION_IDLE_TTL_MS * 0.75)

    const touch = await api(server.url, `/api/sessions/${created.session.id}`, {
      token: created.token,
    })
    expect(touch.status).toBe(200)

    // `touchSession` is deliberately not awaited by the middleware, so let its
    // write land before moving the clock again.
    await vi.waitFor(async () => {
      const stored = await sessionStore.get(created.session.id)
      expect(stored?.updatedAt).toBeGreaterThan(created.session.updatedAt)
    })

    advance(config.SESSION_IDLE_TTL_MS * 0.75)

    const still = await api(server.url, `/api/sessions/${created.session.id}`, {
      token: created.token,
    })
    expect(still.status).toBe(200)
  })

  test('the absolute lifetime cap cannot be postponed by activity', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    // Stay active right up against the ceiling.
    const step = config.SESSION_IDLE_TTL_MS / 2
    for (let elapsed = 0; elapsed < config.SESSION_MAX_LIFETIME_MS; elapsed += step) {
      advance(step)
      await api(server.url, `/api/sessions/${created.session.id}`, {
        token: created.token,
      })
    }

    advance(step)

    const result = await api(server.url, `/api/sessions/${created.session.id}`, {
      token: created.token,
    })
    expect(result.status).toBe(404)
  })
})

describe('expiry releases everything the session held', () => {
  test('the join code stops working', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    advance(config.SESSION_IDLE_TTL_MS + 1_000)

    const result = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: created.session.joinCode, displayName: 'S' },
    })
    expect(result.status).toBe(404)
  })

  test('every issued token stops working, including a student’s', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })
    const joined = await joinSession({
      joinCode: created.session.joinCode,
      displayName: 'S',
    })
    if (!joined.ok) throw new Error('fixture join failed')

    advance(config.SESSION_IDLE_TTL_MS + 1_000)

    for (const token of [created.token, joined.token]) {
      const result = await api(server.url, `/api/sessions/${created.session.id}/workspace`, {
        token,
      })
      expect(result.status).toBe(404)
    }
  })

  /**
   * The token index is HOUSEKEEPING, not a boundary — and this test is what
   * makes that claim checkable. A token whose session no longer exists resolves
   * to a reference whose session cannot be loaded, so it fails on the missing
   * session regardless of whether the index was ever cleaned. That is the
   * property to want: forgetting to sweep leaks memory and grants nothing.
   */
  test('a token orphaned by a deleted session grants nothing', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    // Delete ONLY the session, leaving the token index deliberately stale.
    await sessionStore.delete(created.session.id)

    const result = await api(server.url, `/api/sessions/${created.session.id}/workspace`, {
      token: created.token,
    })
    expect(result.status).toBe(404)
  })
})

describe('the sweeper', () => {
  test('reclaims expired sessions and leaves live ones alone', async () => {
    const doomed = await createSession({ displayName: 'A', language: 'python' })

    advance(config.SESSION_IDLE_TTL_MS + 1_000)

    const fresh = await createSession({ displayName: 'B', language: 'python' })

    const removed = await sweepExpiredSessions()
    expect(removed).toBeGreaterThanOrEqual(1)

    expect(await sessionStore.get(doomed.session.id)).toBeNull()
    expect(await sessionStore.get(fresh.session.id)).not.toBeNull()
  })

  test('releases the join codes of what it reaped', async () => {
    const doomed = await createSession({ displayName: 'A', language: 'python' })

    advance(config.SESSION_IDLE_TTL_MS + 1_000)
    await sweepExpiredSessions()

    expect(await sessionStore.resolveJoinCode(doomed.session.joinCode)).toBeNull()
  })
})
