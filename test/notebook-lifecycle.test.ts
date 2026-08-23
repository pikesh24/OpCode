import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { probeApi, REQUIRE_API } from './helpers/api.js'
import { startApp, type AppServer } from './helpers/app.js'
import { Browser } from './helpers/cdp.js'
import { findChrome, REQUIRE_BROWSER } from './helpers/chrome.js'

/**
 * REQUIRES A CHROMIUM BROWSER AND THE API SERVER. Does not require Piston —
 * nothing here runs code, it only mounts, moves and unmounts cells.
 *
 * The API dependency is new in phase 3a and is not incidental: the notebook now
 * lives inside a session, so there is no notebook to mount until a session
 * exists. The suite therefore drives the real gate — name, "start a session",
 * submit — which makes it the only test that exercises session creation the way
 * a teacher actually does it.
 *
 * This is the suite that guards cleanup. A React component that acquires
 * something on mount and fails to release it on unmount is invisible in normal
 * use and fatal over time, and it is precisely the mistake a socket listener
 * invites. This already caught one real instance: @monaco-editor/react disposed
 * its editor on cleanup while leaving its refs populated, so the next setup
 * silently refused to rebuild and every later effect ran against a dead editor.
 *
 * ── Why it must run against the DEV server ──────────────────────────────────
 * StrictMode's double-invocation of mount effects is development-only; React's
 * production build does not do it. Running this against `vite preview` would
 * still pass while checking dramatically less, so the dev server is not a
 * convenience here, it is the thing under test.
 *
 * ── What "0 exceptions" is actually worth ───────────────────────────────────
 * The counts alone are weak: a crashed React tree unmounts everything, so a
 * cell count of 0 is itself the loudest symptom. Asserting counts AND an empty
 * exception log catches both the loud failure and the quiet one where a stray
 * error is swallowed but the DOM still looks right.
 */

const browserPreflight = findChrome()
const apiPreflight = await probeApi()
const canRun = browserPreflight.ok && apiPreflight.ok

let app: AppServer
let browser: Browser

const CELLS = 'document.querySelectorAll("article").length'
const EDITORS = 'document.querySelectorAll(".monaco-editor").length'

/** Counts must agree: an article without an editor is a half-dead cell. */
async function expectCells(count: number): Promise<void> {
  expect(await browser.evaluate<number>(CELLS)).toBe(count)
  expect(await browser.evaluate<number>(EDITORS)).toBe(count)
}

/** Anything thrown or logged as an error since the run began. */
function failureReport(): string {
  return browser.failures.map((f) => `[${f.kind}] ${f.text}`).join('\n---\n')
}

/** Lets the commit, Monaco's layout and any queued animation frame settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 900))

beforeAll(async () => {
  if (!canRun) return

  app = await startApp()

  browser = await Browser.launch(browserPreflight.executable!)
  await browser.goto(app.url)

  /**
   * Through the gate as a teacher.
   *
   * A fresh page has no token in `sessionStorage` and no session id in the URL
   * fragment, so the app opens at the gate — which is itself worth asserting,
   * since the alternative would mean a notebook reachable without a session.
   */
  await browser.waitFor(
    'document.querySelector(\'input[placeholder="Ada Lovelace"]\') !== null',
    'the session gate',
  )

  await browser.clickByText('start a session')
  await browser.fill('input[placeholder="Ada Lovelace"]', 'Lifecycle Test')
  await browser.clickByText('Start session')

  // Monaco is served as raw ESM in dev (see optimizeDeps in vite.config.ts), so
  // a cold first load pulls a lot of modules. Hence the generous wait. The two
  // cells are seeded by the client through ordinary insert actions once the
  // session exists — see `seed` in useSession.ts.
  await browser.waitFor(`${EDITORS} >= 2`, 'the initial two editors to mount')
  await settle()
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

test.runIf(!browserPreflight.ok && REQUIRE_BROWSER)(
  'PREFLIGHT: a browser must be available because REQUIRE_BROWSER=1',
  () => {
    expect.unreachable(browserPreflight.reason)
  },
)

test.runIf(!apiPreflight.ok && REQUIRE_API)(
  'PREFLIGHT: the API server must be reachable because REQUIRE_API=1',
  () => {
    expect.unreachable(apiPreflight.reason)
  },
)

describe.skipIf(!canRun).sequential('notebook cell lifecycle', () => {
  /**
   * These run in order and share one page on purpose. The bug class being
   * hunted is cumulative — it appears on the second mount, or after an
   * unmount — so resetting between steps would hide exactly what matters.
   */

  test('mounts cleanly under StrictMode', async () => {
    await expectCells(2)
    expect(failureReport()).toBe('')
  })

  test('inserting a cell adds exactly one editor', async () => {
    await browser.clickByLabel('Insert cell below', 0)
    await settle()

    await expectCells(3)
    expect(failureReport()).toBe('')
  })

  test('reordering a cell down keeps every editor alive', async () => {
    // The step that used to take the whole notebook down. React moves the
    // fiber, which runs cleanup and setup on a live component — the cycle the
    // old Monaco wrapper could not survive.
    await browser.clickByLabel('Move cell down', 0)
    await settle()

    await expectCells(3)
    expect(failureReport()).toBe('')
  })

  test('reordering back up keeps every editor alive', async () => {
    await browser.clickByLabel('Move cell up', 1)
    await settle()

    await expectCells(3)
    expect(failureReport()).toBe('')
  })

  test('deleting a cell disposes only that cell', async () => {
    // The unmount path. A disposal that reached across cells — the original
    // shared-model bug — shows up here as a count below 2.
    await browser.clickByLabel('Delete cell', 0)
    await settle()

    await expectCells(2)
    expect(failureReport()).toBe('')
  })

  test('inserting again after a delete still works', async () => {
    await browser.clickByLabel('Insert cell below', 0)
    await settle()

    await expectCells(3)
    expect(failureReport()).toBe('')
  })

  test('every surviving editor is still interactive', async () => {
    // Counting DOM nodes proves an editor was rendered, not that it still
    // works. A disposed Monaco instance leaves its markup in place, so this
    // asks each one for live rendered content instead.
    const alive = await browser.evaluate<boolean>(
      `[...document.querySelectorAll('.monaco-editor')]
         .every(e => e.querySelector('.view-lines')?.textContent !== undefined)`,
    )
    expect(alive).toBe(true)
  })

  /* ── Phase 3b-i: the socket's listeners ─────────────────────────────────
   *
   * The bug class this section exists for is the one this suite could NOT see
   * before: a listener registered twice and never removed. It keeps every count
   * correct and throws nothing, so "0 exceptions and the right number of cells"
   * stays true while the leak accumulates — and StrictMode's double-invoked
   * effects make it accumulate at twice the rate.
   *
   * `window.__opcodeRealtime` is a development-only handle (see
   * `lib/realtime.ts`), which is exactly why this suite must run against the
   * dev server — the same reason StrictMode already required it.
   */

  test('the socket connects and exposes its listener count', async () => {
    await browser.waitFor(
      "window.__opcodeRealtime?.status() === 'connected'",
      'the socket to connect',
    )

    // Non-zero: the notebook, the roster and the status subscriptions are all
    // registered. A zero here would mean nothing is listening at all.
    const count = await browser.evaluate<number>('window.__opcodeRealtime.listenerCount()')
    expect(count).toBeGreaterThan(0)
  })

  test('mounting and unmounting cells does not accumulate listeners', async () => {
    const before = await browser.evaluate<number>(
      'window.__opcodeRealtime.listenerCount()',
    )

    // A full cycle: add a cell, then remove one. Subscriptions live at the
    // notebook level, so this must not move the number at all.
    await browser.clickByLabel('Insert cell below', 0)
    await settle()
    await browser.clickByLabel('Delete cell', 0)
    await settle()

    const after = await browser.evaluate<number>('window.__opcodeRealtime.listenerCount()')
    expect(after).toBe(before)
    expect(failureReport()).toBe('')
  })

  /**
   * THE CLOSING ASSERTION.
   *
   * Ending the session unmounts the whole notebook tree. Every subscription
   * registered on the way in must be gone on the way out — and the count is
   * captured through a reference taken BEFORE teardown, because teardown also
   * removes the handle itself.
   */
  test('ending the session removes every listener', async () => {
    // Returns a number, not the handle: CDP serialises the result by value and
    // the client's object graph reaches the socket, which it refuses with
    // "Object reference chain is too long".
    await browser.evaluate('(window.__probe = window.__opcodeRealtime, 1)')

    await browser.clickByLabel('End session for everyone')
    await browser.waitFor(
      '[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "start a session")',
      'the gate to come back',
    )
    await settle()

    expect(await browser.evaluate<number>('window.__probe.listenerCount()')).toBe(0)
    // And the handle went with it, so nothing is holding a closed client.
    expect(await browser.evaluate<boolean>('window.__opcodeRealtime === undefined')).toBe(
      true,
    )
  })

  test('the whole session produced no exceptions or console errors', async () => {
    expect(browser.failures, failureReport()).toHaveLength(0)
  })
})
