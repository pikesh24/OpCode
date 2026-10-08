import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * A minimal Chrome DevTools Protocol client.
 *
 * Hand-rolled rather than pulling in Playwright or Puppeteer, which would add a
 * large dependency and a browser download to a repo that needs exactly one page
 * driven in exactly one way. Node 22 ships a WebSocket client and Chrome is
 * already installed, so this costs nothing at install time.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface ConsoleFailure {
  kind: 'exception' | 'console.error'
  text: string
}

export class Browser {
  #process: ChildProcess
  #socket: WebSocket
  #profileDir: string
  #sessionId!: string
  #nextId = 1
  #pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()

  /** Everything the page threw or logged as an error, in order. */
  readonly failures: ConsoleFailure[] = []

  private constructor(proc: ChildProcess, socket: WebSocket, profileDir: string) {
    this.#process = proc
    this.#socket = socket
    this.#profileDir = profileDir
  }

  static async launch(executable: string): Promise<Browser> {
    const profileDir = mkdtempSync(path.join(tmpdir(), 'opcode-cdp-'))

    // Port 0 lets Chrome pick a free one; it writes the choice to
    // DevToolsActivePort. Hardcoding a port makes concurrent runs collide.
    const proc = spawn(
      executable,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,900',
        'about:blank',
      ],
      { stdio: 'ignore' },
    )

    const port = await readDevToolsPort(profileDir)
    const versionResponse = await fetch(`http://127.0.0.1:${port}/json/version`)
    const { webSocketDebuggerUrl } = (await versionResponse.json()) as {
      webSocketDebuggerUrl: string
    }

    const socket = new WebSocket(webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error('CDP websocket failed to open'))
    })

    const browser = new Browser(proc, socket, profileDir)
    browser.#listen()
    await browser.#attach()
    return browser
  }

  #listen(): void {
    this.#socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number
        error?: unknown
        result?: unknown
        method?: string
        params?: Record<string, never>
      }

      if (message.id !== undefined && this.#pending.has(message.id)) {
        const { resolve, reject } = this.#pending.get(message.id)!
        this.#pending.delete(message.id)
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else resolve(message.result)
        return
      }

      if (message.method === 'Runtime.exceptionThrown') {
        const details = (message.params as never as {
          exceptionDetails: { exception?: { description?: string }; text?: string }
        }).exceptionDetails
        this.failures.push({
          kind: 'exception',
          text: details.exception?.description ?? details.text ?? 'unknown exception',
        })
      }

      if (
        message.method === 'Runtime.consoleAPICalled' &&
        (message.params as never as { type: string }).type === 'error'
      ) {
        const args = (message.params as never as {
          args: { description?: string; value?: unknown }[]
        }).args
        this.failures.push({
          kind: 'console.error',
          text: args.map((a) => a.description ?? String(a.value)).join(' '),
        })
      }
    }
  }

  async #attach(): Promise<void> {
    const { targetId } = (await this.send('Target.createTarget', {
      url: 'about:blank',
    })) as { targetId: string }
    const { sessionId } = (await this.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    })) as { sessionId: string }
    this.#sessionId = sessionId
    await this.send('Runtime.enable')
    await this.send('Page.enable')
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#socket.send(
        JSON.stringify({ id, method, params, sessionId: this.#sessionId }),
      )
    })
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result: { value: T }
      exceptionDetails?: { exception?: { description?: string }; text?: string }
    }

    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          'evaluate failed',
      )
    }
    return result.result.value
  }

  async goto(url: string): Promise<void> {
    await this.send('Page.navigate', { url })
  }

  /** Polls an expression until it is truthy. */
  async waitFor(expression: string, label: string, timeoutMs = 45_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let lastError = ''
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate<boolean>(expression)) return
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
      await sleep(200)
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for ${label}.` +
        (lastError ? ` Last error: ${lastError}` : ''),
    )
  }

  /**
   * Clicks the nth element with this aria-label, via a real event so React's
   * synthetic handlers actually fire.
   */
  async clickByLabel(label: string, index = 0): Promise<void> {
    const outcome = await this.evaluate<string>(`(() => {
      const els = [...document.querySelectorAll('[aria-label="${label}"]')];
      const el = els[${index}];
      if (!el) return 'MISSING';
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return 'ok';
    })()`)

    if (outcome === 'MISSING') {
      throw new Error(`No element with aria-label "${label}" at index ${index}`)
    }
  }

  /**
   * Clicks the first element whose trimmed text content matches exactly.
   *
   * Exact match rather than `includes`, because the gate's two mode buttons
   * ("join a session" / "start a session") would both match a loose search for
   * "session" and the test would silently drive the wrong one.
   */
  async clickByText(text: string): Promise<void> {
    const outcome = await this.evaluate<string>(`(() => {
      const el = [...document.querySelectorAll('button')]
        .find(b => b.textContent?.trim() === ${JSON.stringify(text)});
      if (!el) return 'MISSING';
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return 'ok';
    })()`)

    if (outcome === 'MISSING') throw new Error(`No button with text "${text}"`)
  }

  /**
   * Types into a React-controlled input.
   *
   * Assigning to `el.value` is not enough and this is the classic trap: React
   * overrides the `value` property on the element instance to track its own
   * state, so a direct assignment updates what the user sees while React's
   * `onChange` never fires — the component's state stays empty and the form
   * submits blank. Calling the PROTOTYPE's setter writes through the override,
   * after which a bubbling `input` event is what React actually listens for.
   */
  async fill(selector: string, value: string): Promise<void> {
    const outcome = await this.evaluate<string>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'MISSING';
      // The element's OWN prototype: the input setter throws "Illegal
      // invocation" on a <textarea>.
      const proto = el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`)

    if (outcome === 'MISSING') throw new Error(`No element matching "${selector}"`)
  }

  /** Focuses an element, so keyboard input has somewhere to land. */
  async focus(selector: string): Promise<void> {
    const outcome = await this.evaluate<string>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'MISSING';
      el.focus();
      return 'ok';
    })()`)
    if (outcome === 'MISSING') throw new Error(`No element matching "${selector}"`)
  }

  /**
   * Types into whatever is focused, through the BROWSER rather than through the
   * DOM.
   *
   * `Input.insertText` is a real input event from Chrome's perspective, which is
   * what Monaco needs: it listens on a hidden textarea and reconciles its model
   * from input events, so setting `.value` on that textarea would change nothing
   * the editor ever reads. This is the same trap `fill` documents for React
   * inputs, one layer further down.
   */
  async insertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text })
  }

  async close(): Promise<void> {
    try {
      this.#socket.close()
    } catch {
      /* already gone */
    }
    this.#process.kill()
    // Chrome holds the profile briefly after kill; losing this cleanup is not
    // worth failing a run over.
    await sleep(300)
    try {
      rmSync(this.#profileDir, { recursive: true, force: true })
    } catch {
      /* temp dir, it will be reaped */
    }
  }
}

async function readDevToolsPort(profileDir: string): Promise<string> {
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + 30_000

  while (Date.now() < deadline) {
    try {
      const [port] = readFileSync(portFile, 'utf8').split('\n')
      if (port) return port.trim()
    } catch {
      /* not written yet */
    }
    await sleep(150)
  }
  throw new Error('Chrome never reported a DevTools port — did it fail to start?')
}
