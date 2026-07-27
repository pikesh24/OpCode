import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, test } from 'vitest'

/**
 * A TRIPWIRE, not a behavioural test. Needs nothing running.
 *
 * The lifecycle suite's value depends entirely on StrictMode being on: its
 * double-invocation of mount effects is what forces a cleanup to run while the
 * component is still alive, which is how a cleanup bug becomes visible on the
 * first mount instead of after twenty socket handlers have been written.
 *
 * If StrictMode were removed, that suite would keep passing while checking far
 * less — a green run quietly worth less than it looks. There is no clean way to
 * observe StrictMode from inside the page, so this asserts on the source
 * instead. It is coarse by design: it exists to make an intentional decision
 * hard to undo by accident, and its failure message should be read as "the
 * browser suite just got weaker", not "this string moved".
 */

const mainPath = path.resolve(import.meta.dirname, '../src/main.tsx')
const source = readFileSync(mainPath, 'utf8')

describe('StrictMode', () => {
  test('main.tsx imports StrictMode from react', () => {
    expect(source).toMatch(/import\s*\{[^}]*\bStrictMode\b[^}]*\}\s*from\s*['"]react['"]/)
  })

  test('the app is rendered inside StrictMode', () => {
    // Tolerant of formatting, strict about the nesting that matters.
    const rendersInsideStrictMode = /<StrictMode>\s*<App\s*\/>\s*<\/StrictMode>/.test(
      source,
    )
    expect(
      rendersInsideStrictMode,
      'src/main.tsx must render <App /> inside <StrictMode>. Removing it silently ' +
        'weakens test/notebook-lifecycle.test.ts, which relies on StrictMode ' +
        'double-invoking mount effects to surface cleanup bugs.',
    ).toBe(true)
  })
})
