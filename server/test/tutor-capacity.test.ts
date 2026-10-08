import { describe, expect, test } from 'vitest'

import { isLoopbackUrl } from '../src/config.js'
import {
  TUTOR_GENERATION_TIMEOUT_MS,
  TUTOR_MAX_REGENERATIONS,
  TUTOR_MAX_WAIT_MS,
  TUTOR_REPLY_WORST_MS,
  TUTOR_SLOTS,
  TUTOR_WORST_ASK_MS,
  tutorAdmits,
} from '../src/tutor/config.js'

/**
 * The capacity argument, recomputed from the live constants.
 *
 * Same shape as `join-code-strength.test.ts`: the argument lives in prose in
 * security.md (Known limitations: "The AI tutor is not usable at class scale")
 * and in constants in `tutor/config.ts`, and either can be edited for a good
 * local reason while the other still reads correctly. This is the tripwire.
 * Q3 found the execution queue's capacity formula only because nobody had
 * multiplied two constants; this multiplies them on every run.
 */

describe('the published capacity position still holds', () => {
  test('one slot, sized from the worst measured reply (~30 s), not the median', () => {
    expect(TUTOR_SLOTS).toBe(1)
    expect(TUTOR_REPLY_WORST_MS).toBeGreaterThanOrEqual(30_000)
  })

  test('the whole server serves no more than ~2–3.5 asks a minute', () => {
    // At the BEST measured reply (17 s) and at the worst (30 s).
    const best = (TUTOR_SLOTS * 60_000) / 17_000
    const worst = (TUTOR_SLOTS * 60_000) / TUTOR_REPLY_WORST_MS
    expect(best).toBeLessThan(3.6)
    expect(worst).toBeGreaterThanOrEqual(2)
    // A class of thirty asking in the same minute cannot be served. If this ever
    // fails, the security.md limitation is out of date — update it, do not
    // delete this.
    expect(30).toBeGreaterThan(best * 2)
  })

  test('a regenerated ask is priced at its worst case', () => {
    expect(TUTOR_WORST_ASK_MS).toBe(TUTOR_REPLY_WORST_MS * (1 + TUTOR_MAX_REGENERATIONS))
  })

  test('admission never admits an ask that could wait past the ceiling', () => {
    for (let ahead = 0; ahead <= 10; ahead += 1) {
      const worstWait = ahead * TUTOR_WORST_ASK_MS
      expect(tutorAdmits(ahead), `ahead=${ahead}`).toBe(worstWait <= TUTOR_MAX_WAIT_MS)
    }
    // With today's constants: at most one ask ahead of you.
    expect(tutorAdmits(0)).toBe(true)
    expect(tutorAdmits(1)).toBe(true)
    expect(tutorAdmits(2)).toBe(false)
  })

  test('a hung generation is abandoned well after an honest one finishes', () => {
    expect(TUTOR_GENERATION_TIMEOUT_MS).toBeGreaterThanOrEqual(3 * TUTOR_REPLY_WORST_MS)
  })
})

describe('T7: the model server must be loopback', () => {
  test.each([
    'http://127.0.0.1:11434',
    'http://localhost:11434',
    'http://[::1]:11434',
  ])('%s is accepted', (url) => {
    expect(isLoopbackUrl(url)).toBe(true)
  })

  test.each([
    'http://0.0.0.0:11434',
    'http://192.168.1.5:11434',
    'http://ollama.com',
    'http://127.0.0.1.attacker.example:11434',
    'not a url',
  ])('%s is refused', (url) => {
    expect(isLoopbackUrl(url)).toBe(false)
  })
})
