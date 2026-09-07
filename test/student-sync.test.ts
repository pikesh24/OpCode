import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { API_URL, probeApi, REQUIRE_API } from './helpers/api.js'
import { startApp, type AppServer } from './helpers/app.js'
import { Browser } from './helpers/cdp.js'
import { findChrome, REQUIRE_BROWSER } from './helpers/chrome.js'

/**
 * The student's side of the feature, in a real browser.
 *
 * REQUIRES A CHROMIUM BROWSER AND THE API SERVER. Nothing here runs code, so
 * Piston is not needed.
 *
 * ── Why this exists separately from the lifecycle suite ────────────────────
 * That suite drives a TEACHER, and a teacher never sees the canonical pane —
 * their own document is the canonical one. So the entire student-facing half of
 * this phase (a live read-only view of the teacher's notebook, arriving over a
 * socket, rendered outside Monaco) had no browser coverage at all: every
 * server-side test proves the message is SENT, and none of them proves anything
 * renders when it arrives.
 *
 * The teacher here is driven over HTTP from Node rather than in a second
 * browser. That is deliberate and stronger than it looks: it means the push
 * being observed originates from the event bus inside `applyAction` rather than
 * from a socket handler, so this is the browser-side counterpart of
 * `socket-broadcast.test.ts`'s first test.
 */

const browserPreflight = findChrome()
const apiPreflight = await probeApi()
const canRun = browserPreflight.ok && apiPreflight.ok

let app: AppServer
let browser: Browser
let sessionId: string
let teacherToken: string
let cellId: string

/** The canonical pane's rendered text, as a student sees it. */
const PANE_TEXT =
  'document.querySelector("aside")?.innerText ?? ""'

const settle = () => new Promise((resolve) => setTimeout(resolve, 900))

/** Opens a second connection on this participant's token and edits from it. */
const SIBLING_TAB_EDIT = `(() => {
  const R = window.__opcodeRealtime
  const sid = location.hash.slice(2)
  const tok = sessionStorage.getItem('opcode.participant.' + sid)

  // Count what the APP's socket receives. One remote change must arrive once.
  window.__echo = []
  R.socket.on('notebook:changed', p => window.__echo.push(p.rev))

  // An independent connection on the same token: one participant, two sockets.
  const s = R.connect({ sessionId: sid, token: tok })
  s.on('connect', () => {
    s.once('session:snapshot', snap => {
      s.emit('notebook:action', {
        actionId: crypto.randomUUID(),
        action: {
          type: 'cell/edit',
          id: snap.notebook.cells[0].id,
          code: 'SIBLING TAB ' + Date.now(),
        },
      })
      setTimeout(() => s.close(), 1200)
    })
    s.emit('session:resync')
  })
  return 1
})()`


async function teacherEdits(code: string): Promise<void> {
  const response = await fetch(`${API_URL}/api/sessions/${sessionId}/actions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${teacherToken}`,
    },
    body: JSON.stringify({ action: { type: 'cell/edit', id: cellId, code } }),
  })
  if (!response.ok) throw new Error(`teacher edit failed: ${response.status}`)
}

beforeAll(async () => {
  if (!canRun) return

  // A classroom, created over the API the way a teacher's client would.
  const created = await fetch(`${API_URL}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: 'Sync Teacher', language: 'python' }),
  })
  const session = (await created.json()) as {
    token: string
    session: { sessionId: string; joinCode: string }
  }
  teacherToken = session.token
  sessionId = session.session.sessionId

  cellId = crypto.randomUUID()
  await fetch(`${API_URL}/api/sessions/${sessionId}/actions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${teacherToken}`,
    },
    body: JSON.stringify({
      action: {
        type: 'cell/insert',
        cell: { id: cellId, code: 'LESSON ZERO' },
        afterId: null,
      },
    }),
  })

  app = await startApp()
  browser = await Browser.launch(browserPreflight.executable!)
  await browser.goto(app.url)

  await browser.waitFor(
    'document.querySelector(\'input[placeholder="ABCD-EFGH"]\') !== null',
    'the join gate',
  )

  await browser.fill('input[placeholder="Ada Lovelace"]', 'Sync Student')
  await browser.fill('input[placeholder="ABCD-EFGH"]', session.session.joinCode)
  await browser.clickByText('Join session')

  await browser.waitFor('document.querySelector("aside") !== null', 'the teacher pane')
  await settle()
}, 180_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()

  if (sessionId && teacherToken) {
    await fetch(`${API_URL}/api/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${teacherToken}` },
    }).catch(() => {})
  }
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

describe.skipIf(!canRun).sequential('a student sees the teacher', () => {
  test('the canonical pane renders the teacher notebook', async () => {
    expect(await browser.evaluate<string>(PANE_TEXT)).toContain('LESSON ZERO')
  })

  /**
   * The pane must NOT be a Monaco instance. `monaco-editor` ships a vulnerable
   * `dompurify`, and what keeps that unreachable today is that Monaco is only
   * ever fed the local user's own text. This is the assertion that stops
   * somebody "improving" the pane with syntax highlighting and quietly making
   * one participant's input reach another participant's editor.
   */
  test('the pane is not a Monaco editor', async () => {
    const insidePane = await browser.evaluate<number>(
      'document.querySelectorAll("aside .monaco-editor").length',
    )
    expect(insidePane).toBe(0)

    // The student's OWN cell is still a real editor, so this is not passing
    // because nothing rendered.
    const own = await browser.evaluate<number>(
      'document.querySelectorAll("main .monaco-editor").length',
    )
    expect(own).toBeGreaterThan(0)
  })

  test('a teacher edit arrives live, with no refresh', async () => {
    await teacherEdits('LESSON ONE ARRIVED LIVE')
    await settle()

    expect(await browser.evaluate<string>(PANE_TEXT)).toContain(
      'LESSON ONE ARRIVED LIVE',
    )
  })

  /**
   * THE PROPERTY THE WHOLE DESIGN IS FOR. The student's own document is not
   * touched by a teacher's edit — no merge, no reconciliation, nothing to get
   * wrong per action type.
   */
  test("the student's own copy is untouched by the teacher's edit", async () => {
    /**
     * Non-breaking spaces normalised: Monaco renders each space in the editor
     * as U+00A0, so `innerText` from a cell never matches a plain-ASCII
     * expectation. The canonical pane needs no such treatment, which is itself
     * a small confirmation that it is not a Monaco instance.
     */
    const own = (
      await browser.evaluate<string>(
        'document.querySelector("main article")?.innerText ?? ""',
      )
    ).replace(/\u00A0/g, ' ')
    expect(own).toContain('LESSON ZERO')
    expect(own).not.toContain('LESSON ONE ARRIVED LIVE')
  })

  /**
   * A second connection for the SAME participant — two tabs, in a browser.
   *
   * And a regression test for a feedback loop this suite could not previously
   * see. Monaco's `onDidChangeModelContent` does not distinguish a keystroke
   * from a programmatic `setValue`, so applying a remote change used to be
   * reported back up as a local edit and written straight to the server. It
   * self-limited after one round trip, so it never looked like a loop — it
   * looked like every remote change costing an extra revision, which is exactly
   * how it was found: one teacher edit reaching another participant as two
   * `canonical:changed` events carrying byte-identical text.
   *
   * The damage is not the wasted write. It is that the receiving tab writes the
   * text back AS ITS OWN, so a person typing in one tab can lose an update to
   * the other tab's echo of older text.
   */
  test('a sibling tab edit is applied once, not echoed back', async () => {
    await browser.evaluate(SIBLING_TAB_EDIT)

    // Well past the 500ms edit debounce, so a spurious write-back would have
    // been sent and come back by now.
    await settle()
    await settle()

    const echoes = await browser.evaluate<number[]>('window.__echo')
    expect(echoes).toHaveLength(1)

    const main = (
      await browser.evaluate<string>('document.querySelector("main").innerText')
    ).replace(/\u00A0/g, ' ')
    expect(main).toContain('SIBLING TAB')
  })

  /**
   * The offline-loss path, end to end in a real browser.
   *
   * This is the one behaviour in the phase that costs a student their work, so
   * it is the one that most needs to be exercised rather than reasoned about.
   * The socket is dropped, real keystrokes go in through Chrome, and the resync
   * that follows reconnection is allowed to do exactly what it does in
   * production.
   */
  test('text typed while disconnected is offered back after resync', async () => {
    /**
     * `.native-edit-context`, not the textarea.
     *
     * Monaco 0.56 uses the EditContext API in Chromium, so the element that
     * actually receives text is a plain div; the `ime-text-area` textarea is
     * only there for IME composition and swallows `Input.insertText` without
     * changing the model. Focusing the textarea "works" — it really is the
     * active element afterwards — and types nothing, which is why this needed
     * a diagnostic rather than a guess.
     */
    await browser.focus('.monaco-editor .native-edit-context')
    // Comma-expression returning a number: CDP serialises the result by value
    // and a Socket's object graph is too deep for it to encode.
    await browser.evaluate('(window.__opcodeRealtime.socket.disconnect(), 1)')
    await browser.waitFor(
      'window.__opcodeRealtime.status() === "disconnected"',
      'the socket to drop',
    )

    await browser.insertText('OFFLINE WORK ')

    /**
     * That the keystrokes landed, asserted separately.
     *
     * The offline banner is NOT evidence of this — it renders whenever the
     * socket is down, edit or no edit — so checking for it would pass whether
     * or not anything was typed, and would then blame the rescue buffer for a
     * broken `insertText`.
     */
    await settle()
    const typed = (
      await browser.evaluate<string>('document.querySelector("main").innerText')
    ).replace(/\u00A0/g, ' ')
    expect(typed).toContain('OFFLINE WORK')

    // And past the 500ms edit debounce, so the send was actually attempted and
    // failed — which is what puts the text in the ledger.
    expect(await browser.evaluate<string>('document.body.innerText')).toContain(
      'not being saved',
    )

    await browser.evaluate('(window.__opcodeRealtime.socket.connect(), 1)')
    await browser.waitFor(
      'document.body.innerText.includes("your unsaved text was replaced")',
      'the rescue offer',
    )

    const bar = await browser.evaluate<string>(
      'document.body.innerText.slice(document.body.innerText.indexOf("your unsaved text was replaced"))',
    )
    expect(bar.replace(/\u00A0/g, ' ')).toContain('OFFLINE WORK')
  })

  test('restoring puts the text back and clears the offer', async () => {
    await browser.clickByText('restore')
    await settle()

    const main = (
      await browser.evaluate<string>('document.querySelector("main").innerText')
    ).replace(/\u00A0/g, ' ')

    expect(main).toContain('OFFLINE WORK')
    expect(main).not.toContain('your unsaved text was replaced')
  })

  /**
   * Hitting the resync ceiling must not become a flood.
   *
   * The client answers a rejected message by resyncing, which is right for
   * "that change no longer applies" and catastrophic for "you are going too
   * fast": the resync is refused for the same reason, the refusal arrives here,
   * and the loop runs at network speed. Silent — nothing throws, nothing logs,
   * and the only visible symptom is a client that stopped updating.
   *
   * Deliberately near the end of the suite: it exhausts this participant's
   * resync budget for the rest of the minute.
   */
  test('exhausting the resync budget does not start a retry loop', async () => {
    await browser.evaluate(`(() => {
      window.__rejects = []
      window.__opcodeRealtime.socket.on('action:rejected', p =>
        window.__rejects.push(p.reason),
      )
      for (let i = 0; i < 70; i++) {
        window.__opcodeRealtime.socket.emit('session:resync')
      }
      return 1
    })()`)

    await settle()
    const first = await browser.evaluate<number>('window.__rejects.length')
    await settle()
    await settle()
    const later = await browser.evaluate<number>('window.__rejects.length')

    // Some of the seventy are refused — that is the budget working. What must
    // NOT happen is the count continuing to climb once we have stopped asking.
    expect(first).toBeGreaterThan(0)
    expect(later).toBe(first)
    expect(later).toBeLessThanOrEqual(70)

    /**
     * The burst leaves the client UP TO DATE, and that is correct rather than a
     * gap in the test: rejections are emitted synchronously while snapshots
     * wait on a store read, so the successful ones land last. The redundant
     * requests were refused; the document is current.
     */
    expect(await browser.evaluate<boolean>('window.__opcodeRealtime.stale()')).toBe(false)

    /**
     * Now one more, against an exhausted budget and with no snapshot behind it.
     * THIS is the state that must never be silent — behind, and unable to ask.
     */
    await browser.evaluate(
      '(window.__opcodeRealtime.socket.emit("session:resync"), 1)',
    )
    await settle()

    expect(await browser.evaluate<boolean>('window.__opcodeRealtime.stale()')).toBe(true)
    expect(await browser.evaluate<string>('document.body.innerText')).toContain(
      'catching up',
    )
  })

  /**
   * THE SAME RULE, ON THE EXECUTION MESSAGE — phase 3b-ii.
   *
   * T9's flood existed because the client answered every refused resync with
   * another resync. Execution is the next thing that can be refused, for two
   * reasons now (the execute budget, and the queue being full), so the rule has
   * to be re-checked rather than assumed to have been inherited.
   *
   * Two things are asserted, and the second is the one that would be easy to
   * get wrong. First, refusals stop arriving once this test stops asking —
   * nothing in the chain answers a refusal with more traffic. Second, a refused
   * RUN does not make the client think it is stale: run rejections carry their
   * `runId` in `actionId`, and the staleness handler keys on `actionId === null`
   * precisely so that a throttled run is never mistaken for a throttled resync
   * and never provokes the recovery path.
   *
   * ORDERED AFTER THE RESYNC TEST DELIBERATELY. An earlier draft sat before
   * it and broke it: this test leaves refusals and job updates still flowing,
   * and the resync test depends on a documented timing property (snapshots
   * resolve after synchronous rejections, so the successful one lands last).
   * Both tests exhaust a per-minute budget, so both belong at the end — and
   * the one whose assertion is timing-sensitive goes first.
   */
  test('exhausting the run budget does not start a retry loop', async () => {
    const staleBefore = await browser.evaluate<boolean>(
      'window.__opcodeRealtime.stale()',
    )

    await browser.evaluate(`(() => {
      window.__runRejects = []
      const s = window.__opcodeRealtime.socket
      s.on('action:rejected', p => window.__runRejects.push(p.reason))

      /**
       * Counts every message THIS TAB sends, which is the measurement that
       * actually catches a retry loop. Counting rejections does not: a client
       * that answers a refusal by fetching something ELSE — a whole document,
       * say — emits traffic without producing another rejection, and a
       * rejection-only assertion sits there reading green.
       *
       * That is not hypothetical. The hand-run Q13 attack found exactly one
       * such emit, a full document resync provoked by QUEUE_FULL, which this
       * assertion is the regression guard for.
       */
      window.__outbound = 0
      const orig = s.emit.bind(s)
      s.emit = (...a) => { window.__outbound++; return orig(...a) }

      const uuid = () => crypto.randomUUID()
      // Well past both the execute budget and the queue depth cap.
      for (let i = 0; i < 60; i++) {
        s.emit('run:submit', { runId: uuid(), cellId: uuid(), code: 'print(1)' })
      }
      window.__afterBurst = window.__outbound
      return 1
    })()`)

    await settle()
    const first = await browser.evaluate<number>('window.__runRejects.length')
    const outboundFirst = await browser.evaluate<number>(
      'window.__outbound - window.__afterBurst',
    )
    await settle()
    await settle()
    const later = await browser.evaluate<number>('window.__runRejects.length')
    const outboundLater = await browser.evaluate<number>(
      'window.__outbound - window.__afterBurst',
    )

    /**
     * NOT ONE MESSAGE beyond the burst. A refused run tells this client nothing
     * about its document, so nothing — not a retry, not a resync — may follow
     * from it.
     */
    expect(outboundFirst).toBe(0)
    expect(outboundLater).toBe(0)

    // Some of the sixty are refused — that is the budget and the cap working.
    // What must NOT happen is the count climbing once we have stopped asking.
    expect(first).toBeGreaterThan(0)
    expect(later).toBe(first)
    expect(later).toBeLessThanOrEqual(60)

    /**
     * A refused run is not a reason to think the DOCUMENT is behind, so the
     * recovery path is never entered and staleness is left exactly as it was.
     *
     * Asserted as UNCHANGED rather than as `false`, because whether this client
     * is stale on arrival depends on which tests ran before it — and a test
     * that only holds in one ordering is testing the ordering. What must be
     * true in every ordering is that sixty refused runs move it neither way.
     */
    expect(await browser.evaluate<boolean>('window.__opcodeRealtime.stale()')).toBe(
      staleBefore,
    )
  })

  test('ending the session drops the student back to the gate', async () => {
    await fetch(`${API_URL}/api/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${teacherToken}` },
    })

    await browser.waitFor(
      '[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "start a session")',
      'the gate after the session ended',
    )
  })

  test('no exceptions or console errors', () => {
    const report = browser.failures.map((f) => `[${f.kind}] ${f.text}`).join('\n---\n')
    expect(browser.failures, report).toHaveLength(0)
  })
})
