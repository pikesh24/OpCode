import { probePiston, reportPreflight, REQUIRE_PISTON } from './helpers/preflight.js'

/**
 * Runs once, in Vitest's main process, before any test file is collected.
 *
 * Its only job is to say out loud what this run is actually able to check. A
 * suite that silently skips a third of itself when Docker is off reports green
 * and means much less than it appears to, which is the specific way a test
 * suite becomes worse than no test suite.
 */
export async function setup(): Promise<void> {
  const preflight = await probePiston()

  if (preflight.ok) {
    console.info(`\n  ✓ ${preflight.reason}`)
    console.info('    Execution tests will run.\n')
    return
  }

  reportPreflight('server execution tests (execute-piston.test.ts)', preflight)

  if (REQUIRE_PISTON) {
    console.error('  REQUIRE_PISTON=1 is set — this run will fail rather than skip.\n')
  }
}
