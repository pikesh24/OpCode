import { describe, expect, test } from 'vitest'

import {
  JOIN_FAILURE_LIMIT,
  JOIN_LIMIT_WINDOW_MS,
} from '../src/middleware/rateLimit.js'
import { JOIN_CODE_ALPHABET, JOIN_CODE_LENGTH } from '../src/session/codes.js'

/**
 * A TRIPWIRE, not a behavioural test. Needs nothing running.
 *
 * The join-code length is not a taste decision — it is the conclusion of an
 * argument, and the argument has two premises that live in two different files:
 *
 *     keyspace     = JOIN_CODE_ALPHABET ^ JOIN_CODE_LENGTH   (session/codes.ts)
 *     attack rate  = JOIN_FAILURE_LIMIT per window per IP    (middleware/rateLimit.ts)
 *
 * Either premise can be edited, for a perfectly good local reason, without the
 * other looking wrong — and the conclusion is a block comment that goes on
 * claiming "1,248 years" while the real number quietly becomes something else.
 * That is the same failure shape as a container env var drifting away from the
 * limits the code believes it is enforcing: nothing breaks, nothing is red, and
 * a documented guarantee has simply stopped being true.
 *
 * So the whole table is recomputed here from the live constants, and asserted
 * twice, deliberately:
 *
 *   PART 1 — the PUBLISHED FIGURES. Fails on ANY drift, including a safe one.
 *            Its message is "the comment in codes.ts is now wrong, go fix it",
 *            not "you have introduced a vulnerability".
 *
 *   PART 2 — the POLICY FLOORS. Fails only when drift crosses a line we said we
 *            would not cross. This is the one that means something is wrong.
 *
 * Two assertions rather than one because "you changed a number, update the
 * docs" and "you have weakened the system" deserve different messages, and a
 * single test would have to pick one.
 *
 * NOTE what is deliberately NOT here: this file proves the ARITHMETIC follows
 * from the constants. That the limiter actually enforces `JOIN_FAILURE_LIMIT`,
 * and that successes are not counted toward it, is a behavioural claim and is
 * tested against real HTTP in `session-ratelimit.test.ts`. Neither test is
 * worth much alone — together they connect the published claim to the enforced
 * behaviour through a single pair of constants.
 */

const DAY_MS = 86_400_000
const DAYS_PER_YEAR = 365

/**
 * How many sessions are assumed live at once.
 *
 * The number that matters is not the keyspace but the keyspace divided by the
 * number of live sessions, because a blind guesser wins by hitting ANY of them.
 * A hundred concurrent classrooms is deliberately generous for an application
 * of this size — being wrong in this direction makes every figure below
 * pessimistic, which is the correct direction for a security assumption to be
 * wrong in.
 */
const MODELLED_LIVE_SESSIONS = 100

/** Attacker sizes the figures are quoted for. */
const SINGLE_ADDRESS = 1
/** A student with a laptop and a handful of VPN exits — the realistic case. */
const SMALL_BOTNET = 10
/** A rented botnet, well beyond anything this application should attract. */
const LARGE_BOTNET = 1_000

const keyspace = JOIN_CODE_ALPHABET.length ** JOIN_CODE_LENGTH

/** Expected guesses before the first hit against any live session. */
const expectedGuesses = keyspace / MODELLED_LIVE_SESSIONS

/** What the rate limiter actually permits one address per day. */
const guessesPerDayPerAddress = JOIN_FAILURE_LIMIT * (DAY_MS / JOIN_LIMIT_WINDOW_MS)

const daysToFirstHit = (addresses: number) =>
  expectedGuesses / (guessesPerDayPerAddress * addresses)

const yearsToFirstHit = (addresses: number) => daysToFirstHit(addresses) / DAYS_PER_YEAR

/** Points at the two files that have to move together. */
const COUPLED =
  'JOIN_CODE_LENGTH / JOIN_CODE_ALPHABET (session/codes.ts) and ' +
  'JOIN_FAILURE_LIMIT / JOIN_LIMIT_WINDOW_MS (middleware/rateLimit.ts) ' +
  'are one argument split across two files.'

/* ────────────────────────────────────────────────────────────────────────────
 * PART 1 — the figures published in session/codes.ts
 * ────────────────────────────────────────────────────────────────────────── */

describe('the numbers in the codes.ts comment are still true', () => {
  /**
   * These are transcribed from the block comment in `session/codes.ts`. If one
   * fails, the comment is lying to the next reader — which is worse than having
   * no comment, because it will be believed.
   */

  test('the alphabet and length are the documented 30 and 8', () => {
    expect(
      JOIN_CODE_ALPHABET.length,
      `codes.ts documents a 30-character alphabet. ${COUPLED}`,
    ).toBe(30)
    expect(JOIN_CODE_LENGTH, `codes.ts documents 8-character codes. ${COUPLED}`).toBe(8)
  })

  test('the keyspace is the documented 656,100,000,000', () => {
    expect(keyspace).toBe(656_100_000_000)
  })

  test('the limiter permits the documented 14,400 guesses per day per address', () => {
    expect(
      guessesPerDayPerAddress,
      'codes.ts justifies the code length against 10 failed joins per minute. ' +
        `${COUPLED}`,
    ).toBe(14_400)
  })

  test('expected guesses to first hit is the documented 6.561 billion', () => {
    expect(expectedGuesses).toBe(6_561_000_000)
  })

  test.each([
    ['1 address', SINGLE_ADDRESS, 1_248],
    ['10 addresses', SMALL_BOTNET, 125],
  ])('resistance from %s is the documented %d years', (_label, addresses, years) => {
    expect(
      Math.round(yearsToFirstHit(addresses)),
      `The table in session/codes.ts claims ${years} years. ${COUPLED}`,
    ).toBe(years)
  })

  test('resistance from 1,000 addresses is the documented 456 days', () => {
    expect(
      Math.round(daysToFirstHit(LARGE_BOTNET)),
      `The table in session/codes.ts claims 456 days. ${COUPLED}`,
    ).toBe(456)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * PART 2 — the floors, whatever the figures happen to be
 * ────────────────────────────────────────────────────────────────────────── */

describe('brute-force resistance stays above the policy floors', () => {
  /**
   * Set at roughly 2.5x the current design, which is the sensitivity we want:
   *
   *   - doubling the join limit to 20/min still passes, because doubling it
   *     really is still safe and a test that forbids every change gets deleted;
   *   - dropping to 7-character codes fails all three (41.6 years / 4.2 years /
   *     15 days);
   *   - raising the limiter tenfold to 100/min fails all three;
   *   - shrinking the alphabet to 24 characters fails all three.
   *
   * The opposite drift — WIDENING the alphabet to buy entropy by adding back
   * `0`, `O`, `1`, `I` or `L` — would pass here and is caught instead by
   * 'excludes every visually ambiguous character' in session-join.test.ts.
   * Entropy bought by making codes harder to read off a projector is paid for
   * in failed joins, which is the thing this limiter punishes.
   */

  const FLOOR_YEARS_SINGLE_ADDRESS = 500
  const FLOOR_YEARS_SMALL_BOTNET = 50
  const FLOOR_DAYS_LARGE_BOTNET = 180

  const remedy =
    'Either lengthen the join code or lower JOIN_FAILURE_LIMIT, then update ' +
    'the table in session/codes.ts to match.'

  test(`a single address needs more than ${FLOOR_YEARS_SINGLE_ADDRESS} years`, () => {
    expect(yearsToFirstHit(SINGLE_ADDRESS), remedy).toBeGreaterThan(
      FLOOR_YEARS_SINGLE_ADDRESS,
    )
  })

  test(`${SMALL_BOTNET} addresses need more than ${FLOOR_YEARS_SMALL_BOTNET} years`, () => {
    // The realistic attacker for this application, and the reason the code is
    // 8 characters rather than 6: at 6, this figure is about 51 days, which is
    // inside a single school term.
    expect(yearsToFirstHit(SMALL_BOTNET), remedy).toBeGreaterThan(
      FLOOR_YEARS_SMALL_BOTNET,
    )
  })

  test(`${LARGE_BOTNET} addresses need more than ${FLOOR_DAYS_LARGE_BOTNET} days`, () => {
    expect(daysToFirstHit(LARGE_BOTNET), remedy).toBeGreaterThan(
      FLOOR_DAYS_LARGE_BOTNET,
    )
  })

  /**
   * The floors above are all expressed against `MODELLED_LIVE_SESSIONS`, so
   * that assumption is itself load-bearing: quietly lowering it would make
   * every figure improve without anything actually getting safer.
   */
  test('the occupancy assumption has not been quietly made more flattering', () => {
    expect(
      MODELLED_LIVE_SESSIONS,
      'Lowering the modelled session count inflates every figure in this file ' +
        'without changing the system. Raise it if the application grows; do not ' +
        'lower it to pass a floor.',
    ).toBeGreaterThanOrEqual(100)
  })
})
