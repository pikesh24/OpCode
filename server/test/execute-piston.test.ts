import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { createApp } from '../src/app.js'
import { createSession } from '../src/session/service.js'
import { execute, listen, type Runner, type TestServer } from './helpers/server.js'
import { probePiston, REQUIRE_PISTON } from './helpers/preflight.js'

/**
 * REQUIRES THE PISTON CONTAINER. Skipped, loudly, when it is not reachable.
 *
 * These assert the outcome classification and the truncation signal against a
 * real sandbox, because that is the only place the evidence exists: the
 * difference between a timeout and an OOM kill is a Piston status code and a
 * bash exit code, and a mock asserting our own assumptions about those would
 * pass forever while the real mapping rotted.
 *
 * Kept deliberately under the 20-executions-per-minute per-participant limit.
 */

// The banner for a skipped run is printed by globalSetup, which runs in the
// main process where console output is not swallowed. This probe only decides
// whether the suites below run.
const preflight = await probePiston()

let server: TestServer

/**
 * Execution requires an identity as of phase 3a, so these tests need a session.
 *
 * It is created through the SERVICE rather than the route, because the route is
 * capped at ten creations per minute per address — a limit about abuse, which
 * this fixture is not, and which would otherwise fail tests for a reason
 * unrelated to what they check.
 *
 * The language now comes from the session and the request body carries code
 * only, so this is also what pins every program below to Python.
 */
let runner: Runner

beforeAll(async () => {
  if (!preflight.ok) return
  server = await listen(createApp())

  const created = await createSession({ displayName: 'Test', language: 'python' })
  runner = { sessionId: created.session.id, token: created.token }
})

afterAll(async () => {
  await server?.close()
})

// Turns an unavailable engine into a hard failure when CI asks for one, so a
// misconfigured pipeline cannot skip its way to green.
test.runIf(!preflight.ok && REQUIRE_PISTON)(
  'PREFLIGHT: Piston must be reachable because REQUIRE_PISTON=1',
  () => {
    expect.unreachable(preflight.reason)
  },
)

describe.skipIf(!preflight.ok)('outcome classification', () => {
  /**
   * The four outcomes are four different things to tell a student, and three of
   * them are limits we impose. Each case below is the smallest program that
   * provokes one for real.
   */

  test('a normal program is `ok` and exits 0', async () => {
    const { status, body } = await execute(
      server.url,
      runner,
      'print("hello, opcode")',
    )

    expect(status).toBe(200)
    expect(body.outcome).toBe('ok')
    expect(body.exitCode).toBe(0)
    expect(body.stdout).toBe('hello, opcode\n')
    expect(body.stderr).toBe('')
  })

  test('a program that exits non-zero is still `ok`', async () => {
    // The student's own bug, already described by stderr and the exit code —
    // NOT one of our limits. Classifying it as anything else would send them
    // looking for a resource problem they do not have.
    const { body } = await execute(
      server.url,
      runner,
      'import sys\nsys.exit(3)',
    )

    expect(body.outcome).toBe('ok')
    expect(body.exitCode).toBe(3)
  })

  test('an infinite loop is `timeout`', async () => {
    const { body } = await execute(server.url, runner, 'while True: pass')

    expect(body.outcome).toBe('timeout')
    // Regression guard for the bug this classifier was written to fix: a
    // timeout is the ONLY limit that kills the sandbox and reports SIGKILL.
    // Reading the signal instead of the status code is what mislabelled the
    // other two.
    expect(body.signal).toBe('SIGKILL')
    expect(body.limits.runTimeoutMs).toBeGreaterThan(0)
  })

  test('an oversized allocation is `memoryLimit`, not a crash', async () => {
    const { body } = await execute(
      server.url,
      runner,
      'x = bytearray(200 * 1024 * 1024)\nprint(len(x))',
    )

    expect(body.outcome).toBe('memoryLimit')
    // An OOM kill reaches us as a plain non-zero exit from bash (128 + SIGKILL)
    // with NO signal and a status of `RE`. That is why it cannot be detected
    // the way a timeout is, and why this assertion is worth pinning.
    expect(body.exitCode).toBe(137)
    expect(body.signal).toBeNull()
  })

  test('runaway printing is `outputLimit`, not `timeout`', async () => {
    const { body } = await execute(
      server.url,
      runner,
      'print("A" * 5_000_000)',
    )

    // The specific mislabelling this replaced: an output-limit kill also
    // presents as a killed sandbox, and telling a student who printed five
    // megabytes that they "timed out" sends them optimising a loop that is fine.
    expect(body.outcome).toBe('outputLimit')
  })

  test('the applied limits come back with every result', async () => {
    // The UI quotes these instead of keeping its own copy, so a student can
    // never be shown a limit that differs from the one actually enforced.
    const { body } = await execute(server.url, runner, 'print(1)')

    expect(body.limits.runTimeoutMs).toBeGreaterThan(0)
    expect(body.limits.runMemoryBytes).toBeGreaterThan(0)
  })
})

describe.skipIf(!preflight.ok)('truncation is reported out of band', () => {
  /**
   * The property under test: `truncated` is OUR measurement, on a field the
   * sandbox cannot write. Program output is attacker-controlled, so a marker
   * living inside stdout proves nothing — it can be forged by printing it and
   * evaded by not overflowing.
   */

  const FORMER_MARKER = '… output truncated'

  test('output past the cap sets the flag', async () => {
    const { body } = await execute(
      server.url,
      runner,
      'print("A" * 100_000)',
    )

    expect(body.truncated).toBe(true)
    expect(body.stdout.length).toBe(64 * 1024)
  })

  test('the cut stream carries no marker of its own', async () => {
    const { body } = await execute(
      server.url,
      runner,
      'print("A" * 100_000)',
    )

    // The whole point: nothing is appended to the student's output.
    expect(body.stdout).not.toContain(FORMER_MARKER)
    expect(body.stdout).not.toContain('truncated')
    expect(body.stdout).toMatch(/^A+$/)
  })

  test('a program printing the old marker cannot forge truncation', async () => {
    // The spoofing case. Under the previous design this produced a response
    // byte-identical to a genuine truncation. It must now be distinguishable.
    const { body } = await execute(
      server.url,
      runner,
      `print("${FORMER_MARKER}")`,
    )

    expect(body.truncated).toBe(false)
    // The text is still shown — it is the student's own output, and the point
    // is that it is no longer EVIDENCE of anything.
    expect(body.stdout).toBe(`${FORMER_MARKER}\n`)
  })

  test('ordinary output is not flagged', async () => {
    const { body } = await execute(server.url, runner, 'print("short")')
    expect(body.truncated).toBe(false)
  })
})
