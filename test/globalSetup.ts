import { findChrome, REQUIRE_BROWSER } from './helpers/chrome.js'

const RULE = '─'.repeat(74)

/**
 * Says up front whether this run can actually drive a browser, so a run that
 * skipped its only integration suite never reads as a full pass.
 */
export async function setup(): Promise<void> {
  const preflight = findChrome()

  if (preflight.ok) {
    console.info(`\n  ✓ ${preflight.reason}`)
    console.info('    Browser lifecycle tests will run.\n')
    return
  }

  console.warn(
    [
      '',
      RULE,
      'SKIPPED (environment, not a regression): notebook lifecycle tests',
      `  ${preflight.reason}`,
      '',
      '  These drive the real app in headless Chrome over the DevTools protocol.',
      '  Install Chrome or Edge, or set CHROME_PATH, or re-run with',
      '  REQUIRE_BROWSER=1 to turn this into a failure instead of a skip.',
      RULE,
      '',
    ].join('\n'),
  )

  if (REQUIRE_BROWSER) {
    console.error('  REQUIRE_BROWSER=1 is set — this run will fail rather than skip.\n')
  }
}
