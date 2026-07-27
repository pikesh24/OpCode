import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { createApp } from '../src/app.js'
import {
  JOIN_CODE_ALPHABET,
  JOIN_CODE_LENGTH,
  formatJoinCode,
  generateJoinCode,
} from '../src/session/codes.js'
import { createSession } from '../src/session/service.js'
import { api, resetIpRateLimits } from './helpers/session.js'
import { listen, type TestServer } from './helpers/server.js'

/**
 * Join codes, and the promise that a failed join tells you nothing.
 *
 * Needs nothing running.
 */

let server: TestServer

beforeEach(async () => {
  server = await listen(createApp())
  // Many tests here deliberately fail a join, which is exactly what the join
  // limiter counts. Reset so one test's intentional failures cannot fail the
  // next one. The limiter itself is tested on purpose in session-ratelimit.
  resetIpRateLimits()
})

afterEach(async () => {
  await server.close()
})

describe('join code generation', () => {
  test('is the advertised length and alphabet', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateJoinCode()
      expect(code).toHaveLength(JOIN_CODE_LENGTH)
      for (const ch of code) expect(JOIN_CODE_ALPHABET).toContain(ch)
    }
  })

  test('excludes every visually ambiguous character', () => {
    // The pairs the alphabet was chosen to avoid. If someone widens the
    // alphabet for extra entropy, this is the test that should stop them —
    // entropy bought by making codes harder to read is paid for in failed
    // joins, and failed joins are what the rate limiter punishes.
    for (const ch of '01OILU') {
      expect(JOIN_CODE_ALPHABET).not.toContain(ch)
    }
  })

  test('does not repeat over many draws', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 5_000; i += 1) seen.add(generateJoinCode())
    // A generator with a broken source — a constant, a small counter, a seeded
    // Math.random — collides immediately at this sample size.
    expect(seen.size).toBe(5_000)
  })

  /**
   * A crude uniformity check aimed squarely at modulo bias.
   *
   * `randomBytes(n) % 30` over-represents the first 16 characters of a
   * 30-character alphabet by about 12%. Over 60,000 draws that is a difference
   * of roughly 240 per character, far outside the noise band this test allows,
   * so a regression to the modulo version fails here rather than quietly
   * shrinking the keyspace.
   */
  test('is not biased toward the front of the alphabet', () => {
    const draws = 60_000
    const counts = new Map<string, number>()
    for (let i = 0; i < draws; i += 1) {
      for (const ch of generateJoinCode()) {
        counts.set(ch, (counts.get(ch) ?? 0) + 1)
      }
    }

    const expected = (draws * JOIN_CODE_LENGTH) / JOIN_CODE_ALPHABET.length
    for (const ch of JOIN_CODE_ALPHABET) {
      const count = counts.get(ch) ?? 0
      // ±5%: comfortably wider than sampling noise at this n, comfortably
      // narrower than the ~12% skew modulo bias produces.
      expect(Math.abs(count - expected) / expected, ch).toBeLessThan(0.05)
    }
  })

  test('formatting is presentation only and never reaches the wire', () => {
    const code = generateJoinCode()
    expect(formatJoinCode(code)).toBe(`${code.slice(0, 4)}-${code.slice(4)}`)
    expect(formatJoinCode(code)).toHaveLength(JOIN_CODE_LENGTH + 1)
  })
})

describe('join failures are indistinguishable', () => {
  /**
   * The enumeration oracle this phase is built to close.
   *
   * A wrong code, a code whose session has ended, and a well-formed code that
   * never existed must produce identical responses. Any difference confirms
   * that a code was once real, which turns a blind search of 30^8 into a search
   * narrowed to codes that have been issued.
   */
  test('an unknown code and an ended session are byte-identical', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    const beforeEnd = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: created.session.joinCode, displayName: 'S' },
    })
    expect(beforeEnd.status).toBe(201)

    await api(server.url, `/api/sessions/${created.session.id}`, {
      method: 'DELETE',
      token: created.token,
    })

    const ended = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: created.session.joinCode, displayName: 'S' },
    })
    const neverExisted = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: 'ZZZZZZZZ', displayName: 'S' },
    })

    expect(ended.status).toBe(neverExisted.status)
    expect(ended.status).toBe(404)
    expect(ended.body).toEqual(neverExisted.body)
  })

  test('the failure body names no reason at all', async () => {
    const result = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: 'ZZZZZZZZ', displayName: 'S' },
    })

    const serialised = JSON.stringify(result.body).toLowerCase()
    for (const leak of ['expired', 'full', 'ended', 'unknown-code', 'capacity']) {
      expect(serialised, leak).not.toContain(leak)
    }
  })

  /**
   * A shape complaint is NOT a leak and is allowed to differ.
   *
   * "Eight characters from this alphabet" is public, checkable offline, and
   * says nothing about which sessions exist. Collapsing it into the uniform 404
   * would cost a real user a useful error for no security gain.
   */
  test('a malformed code is a 400, distinct from a valid-but-wrong one', async () => {
    const malformed = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: 'nope', displayName: 'S' },
    })
    expect(malformed.status).toBe(400)

    const wellFormed = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: 'ZZZZZZZZ', displayName: 'S' },
    })
    expect(wellFormed.status).toBe(404)
  })

  test('lowercase and hyphenated codes are rejected, not normalised', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    for (const variant of [
      created.session.joinCode.toLowerCase(),
      formatJoinCode(created.session.joinCode),
      ` ${created.session.joinCode}`,
    ]) {
      const result = await api(server.url, '/api/sessions/join', {
        method: 'POST',
        body: { joinCode: variant, displayName: 'S' },
      })
      // The client strips its own display formatting before sending. The
      // server deciding what a client "meant" is the coercion this project's
      // validation rules forbid.
      expect(result.status, variant).toBe(400)
    }
  })
})

describe('display names', () => {
  test('control characters and bidi overrides are rejected', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })

    for (const name of [
      'Alice\u0000',
      'Alice\u001B[31m',
      // Renders in the roster as something other than what it is.
      'Alice\u202EBob',
      '\u2066Alice\u2069',
      '   ',
      '',
      'x'.repeat(41),
    ]) {
      const result = await api(server.url, '/api/sessions/join', {
        method: 'POST',
        body: { joinCode: created.session.joinCode, displayName: name },
      })
      expect(result.status, JSON.stringify(name)).toBe(400)
    }
  })

  test('an ordinary name is accepted', async () => {
    const created = await createSession({ displayName: 'T', language: 'python' })
    const result = await api(server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: created.session.joinCode, displayName: 'Ada Lovelace' },
    })
    expect(result.status).toBe(201)
  })
})

describe('session creation', () => {
  test('the creator is the owner and is told so', async () => {
    const result = await api<{
      token: string
      session: { role: string; joinCode: string; participantId: string }
    }>(server.url, '/api/sessions', {
      method: 'POST',
      body: { displayName: 'Teacher', language: 'python' },
    })

    expect(result.status).toBe(201)
    expect(result.body.session.role).toBe('teacher')
    expect(result.body.token).toBeTypeOf('string')
    expect(result.body.session.joinCode).toMatch(
      new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`),
    )
  })

  /**
   * The token must teach an attacker nothing. It lives in `sessionStorage` by
   * design, so page JavaScript can read it — which is only acceptable while it
   * is worth exactly one thing, "look me up".
   */
  test('the issued token encodes nothing about its holder', async () => {
    const result = await api<{
      token: string
      session: { sessionId: string; participantId: string; role: string }
    }>(server.url, '/api/sessions', {
      method: 'POST',
      body: { displayName: 'Teacher', language: 'python' },
    })

    const { token, session } = result.body

    // No id, no role, no separator that could carry claims.
    expect(token).not.toContain(session.sessionId)
    expect(token).not.toContain(session.participantId)
    expect(token.toLowerCase()).not.toContain('teacher')
    expect(token).not.toContain('.')
    expect(token).not.toContain(':')

    // base64url of 32 bytes, so no padding and a fixed length.
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  test('two sessions never share a join code or an id', async () => {
    const a = await createSession({ displayName: 'A', language: 'python' })
    const b = await createSession({ displayName: 'B', language: 'python' })

    expect(a.session.id).not.toBe(b.session.id)
    expect(a.session.joinCode).not.toBe(b.session.joinCode)
    expect(a.token).not.toBe(b.token)
  })
})
