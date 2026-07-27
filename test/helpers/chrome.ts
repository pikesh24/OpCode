import { existsSync } from 'node:fs'

/**
 * Same idea as the server's Piston preflight: a missing browser is an
 * environment problem, and a test that fails for that reason must not look like
 * a regression in the notebook.
 */
export const REQUIRE_BROWSER = process.env.REQUIRE_BROWSER === '1'

export interface BrowserPreflight {
  ok: boolean
  reason: string
  executable?: string
}

/** Chromium builds that speak the DevTools protocol, in preference order. */
const CANDIDATES: Record<string, string[]> = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
}

export function findChrome(): BrowserPreflight {
  const override = process.env.CHROME_PATH
  if (override) {
    return existsSync(override)
      ? { ok: true, reason: `Using CHROME_PATH: ${override}`, executable: override }
      : { ok: false, reason: `CHROME_PATH is set to "${override}" but nothing is there.` }
  }

  const candidates = CANDIDATES[process.platform] ?? []
  const found = candidates.find((path) => existsSync(path))

  if (found) {
    return { ok: true, reason: `Found browser: ${found}`, executable: found }
  }

  return {
    ok: false,
    reason:
      `No Chrome or Edge found for platform "${process.platform}". ` +
      'Set CHROME_PATH to a Chromium-based browser executable.',
  }
}
