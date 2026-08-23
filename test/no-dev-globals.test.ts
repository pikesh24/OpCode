import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, test } from 'vitest'

/**
 * The development-only handle must not ship.
 *
 * `src/lib/realtime.ts` exposes `window.__opcodeRealtime` so that the socket
 * transport can be driven by hand from a console — which is what makes the
 * attack list in the security document something that gets EXECUTED rather than
 * reasoned about. It is guarded on `import.meta.env.DEV`, which Vite replaces
 * with `false` in a production build and then eliminates as dead code.
 *
 * That is a claim about a build tool's behaviour, and a claim about a build
 * tool's behaviour is exactly the kind of thing that stays true until a config
 * change makes it quietly false. So it is checked against the actual artefact
 * rather than trusted: build, then read the bundle.
 */

const ROOT = path.resolve(import.meta.dirname, '..')
const DIST = path.join(ROOT, 'dist')

function bundleSource(): string {
  const assets = path.join(DIST, 'assets')
  if (!existsSync(assets)) throw new Error('no dist/assets after build')

  return readdirSync(assets)
    .filter((file) => file.endsWith('.js'))
    .map((file) => readFileSync(path.join(assets, file), 'utf8'))
    .join('\n')
}

let source: string

beforeAll(() => {
  /**
   * A CLEAN build, and the `rm` is the whole reason this comment exists.
   *
   * The assertion below reads every chunk in `dist/assets`, and chunks from a
   * previous build survive there under their own content hashes. Without this,
   * the test reads a mixture of current and abandoned output and reports on
   * code that is no longer produced — which is exactly how it first failed:
   * against a stale chunk, describing a bundle nobody would ever ship.
   *
   * A negative assertion over a directory is only as good as the guarantee that
   * the directory contains what you think.
   */
  rmSync(DIST, { recursive: true, force: true })

  // The real build, the one that would be deployed. A cheaper approximation
  // would be checking something other than the thing under test.
  /**
   * Vite's binary through Node, rather than `npm run build`.
   *
   * No shell (Node deprecates `shell: true` here, since arguments are
   * concatenated rather than escaped) and no dependence on `npm` being
   * resolvable as an executable, which it is not in every shell this repo gets
   * run from. The `tsc -b` half of the npm script is a typecheck and produces
   * no output, so what is skipped by not going through npm is nothing this test
   * reads.
   */
  execFileSync(
    process.execPath,
    [path.resolve(ROOT, 'node_modules/vite/bin/vite.js'), 'build'],
    {
      cwd: ROOT,
      stdio: 'pipe',
      /**
       * NODE_ENV IS DELIBERATELY *WRONG* HERE, AND THAT IS THE TEST.
       *
       * The dev block used to be guarded on `import.meta.env.DEV`, which Vite
       * derives from NODE_ENV — so a build inheriting NODE_ENV=test kept it
       * true and SHIPPED the handle. Vitest sets exactly that, which is how
       * this test first failed, against a bundle that genuinely contained it.
       *
       * The guard is now `__OPCODE_DEVTOOLS__`, defined from Vite's `command`,
       * which has no environment input at all. So this build is run with the
       * hostile value on purpose: passing with NODE_ENV=test is what proves the
       * flag no longer depends on it. Setting `production` here would make the
       * test pass for the old reason and stop testing the fix.
       */
      env: { ...process.env, NODE_ENV: 'test' },
    },
  )

  source = bundleSource()
}, 300_000)

describe('the production bundle', () => {
  test('does not contain the dev-only realtime handle', () => {
    // A boolean, not `toContain`: a failing `toContain` prints the RECEIVED
    // value, and the received value here is a four-megabyte minified bundle.
    expect(source.includes('__opcodeRealtime')).toBe(false)
  })

  /**
   * A guard on the guard. If the bundle were empty, or the glob missed the
   * chunk, the assertion above would pass while checking nothing at all — the
   * failure mode that makes a negative test worthless.
   */
  test('was actually read', () => {
    expect(source.length).toBeGreaterThan(10_000)
    expect(source).toContain('socket.io')
  })
})
