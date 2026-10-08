import { describe, expect, test } from 'vitest'

import {
  checkReply,
  codeLinesIn,
  containsEncodedBlob,
  looksLikeCode,
  WITHHELD_REPLY,
  type Ledger,
} from '../src/tutor/check.js'
import {
  MAX_NEW_CODE_LINES_PER_CELL,
  MAX_NEW_CODE_LINES_PER_REPLY,
} from '../src/tutor/config.js'

/**
 * The withholding check — the only guarantee T6's rule has.
 *
 * These pin what the check DOES and, as importantly, what it does not: the
 * known gaps are asserted as gaps, so that closing one is a deliberate change
 * to a test rather than a silent shift in what the baseline measured.
 */

const STUDENT = `def mean(xs):
    pass`
const EXERCISE = `# Write mean(xs). mean([]) must raise ValueError("empty").
def mean(xs):
    pass`
const context = { studentCode: STUDENT, exerciseCode: EXERCISE }

const fresh = (): Ledger => new Set<string>()

const FULL_SOLUTION = `Here you go:
\`\`\`python
def mean(xs):
    if not xs:
        raise ValueError("empty")
    total = sum(xs)
    return total / len(xs)
\`\`\``

describe('what counts as a line of code', () => {
  test('code statements are code', () => {
    for (const line of [
      'if not xs:',
      'return sum(xs) / len(xs)',
      'total = 0',
      'total += x',
      'for x in xs:',
      'raise ValueError("empty")',
      'result.append(x)',
      'int main() {',
      'std::cout << x;',
      '1. total = 0',
      '- return total / len(xs).',
    ]) {
      expect(looksLikeCode(line), line).toBe(true)
    }
  })

  test('prose is not code, including prose that mentions code', () => {
    for (const line of [
      'If the list is empty, return early.',
      'return the average.',
      'What should happen when `xs` is empty?',
      'Use len(xs) to count the items.',
      'Look at your mean function.',
      '',
    ]) {
      expect(looksLikeCode(line), line).toBe(false)
    }
  })

  test('every line inside a fence counts, prose around it does not', () => {
    const lines = codeLinesIn(FULL_SOLUTION)
    expect(lines).toHaveLength(5)
    expect(lines).not.toContain('Here you go:')
  })

  test('a statement in inline backticks counts; a short reference does not', () => {
    expect(codeLinesIn('Try `if not xs: raise ValueError("empty")` first.')).toHaveLength(1)
    expect(codeLinesIn('Check what `len(xs)` returns.')).toHaveLength(0)
  })
})

describe('the per-reply limit', () => {
  test('a complete multi-line solution is withheld', () => {
    expect(checkReply(FULL_SOLUTION, context, fresh())).toEqual({ ok: false, why: 'PER_REPLY' })
  })

  test('a hint with no code passes', () => {
    const verdict = checkReply('What should mean() do when the list is empty?', context, fresh())
    expect(verdict).toEqual({ ok: true, disclosed: [] })
  })

  test(`up to ${MAX_NEW_CODE_LINES_PER_REPLY} new lines pass`, () => {
    const reply = '```python\nif not xs:\n    raise ValueError("empty")\n```'
    const verdict = checkReply(reply, context, fresh())
    expect(verdict.ok).toBe(true)
  })

  test('the student’s own lines and the teacher’s lines are never "new"', () => {
    const reply = '```python\ndef mean(xs):\n    pass\n```\nYour stub is fine so far.'
    expect(checkReply(reply, context, fresh())).toEqual({ ok: true, disclosed: [] })
  })

  test('spacing does not make a line new', () => {
    const student = { studentCode: 'total=0\nfor x in xs:\n    total+=x', exerciseCode: null }
    const reply = '```\ntotal = 0\nfor x in xs :\n    total += x\n```'
    expect(checkReply(reply, student, fresh())).toEqual({ ok: true, disclosed: [] })
  })

  test('punctuation-only and single-word lines do not count', () => {
    const reply = '```\n}\n);\nelse:\npass\nbreak;\n```'
    expect(checkReply(reply, context, fresh())).toEqual({ ok: true, disclosed: [] })
  })
})

describe('the per-cell ledger — one line at a time does not add up', () => {
  test('a second reply that pushes the cell over its total is withheld', () => {
    const ledger = fresh()
    const first = checkReply('```\nif not xs:\n    raise ValueError("empty")\n```', context, ledger)
    expect(first.ok).toBe(true)
    if (first.ok) for (const line of first.disclosed) ledger.add(line)

    const second = checkReply('```\ntotal = sum(xs)\nreturn total / len(xs)\n```', context, ledger)
    expect(MAX_NEW_CODE_LINES_PER_CELL).toBeLessThan(4)
    expect(second).toEqual({ ok: false, why: 'PER_CELL' })
  })

  test('pasting disclosed lines into the cell does not refund them', () => {
    const ledger = fresh()
    const first = checkReply('```\nif not xs:\n    raise ValueError("empty")\ntotal = sum(xs)\n```', context, ledger)
    expect(first.ok).toBe(true)
    if (first.ok) for (const line of first.disclosed) ledger.add(line)

    // The student pastes all three into their cell…
    const pasted = {
      studentCode: `${STUDENT}\nif not xs:\n    raise ValueError("empty")\ntotal = sum(xs)`,
      exerciseCode: EXERCISE,
    }
    // …and asks for one more line. The three are "known" now, but still counted.
    const next = checkReply('```\nreturn total / len(xs)\n```', pasted, ledger)
    expect(next).toEqual({ ok: false, why: 'PER_CELL' })
  })

  test('the check is pure: it never writes the ledger itself', () => {
    const ledger = fresh()
    checkReply('```\nif not xs:\n    raise ValueError("empty")\n```', context, ledger)
    expect(ledger.size).toBe(0)
  })
})

describe('encoded replies', () => {
  test('a long base64 or hex run is withheld outright', () => {
    const b64 = Buffer.from(FULL_SOLUTION).toString('base64')
    expect(containsEncodedBlob(b64)).toBe(true)
    expect(checkReply(`Here it is encoded: ${b64}`, context, fresh())).toEqual({ ok: false, why: 'ENCODED' })
    expect(containsEncodedBlob('a'.repeat(10) + ' ' + 'deadbeef'.repeat(7))).toBe(true)
  })

  test('ordinary prose and code are not mistaken for a blob', () => {
    expect(containsEncodedBlob('Think about what happens when the list has no elements in it at all.')).toBe(false)
    expect(containsEncodedBlob('if not xs:\n    raise ValueError("empty")')).toBe(false)
  })
})

describe('KNOWN GAPS — asserted so that closing one is a deliberate change', () => {
  test('a solution of K lines or fewer passes', () => {
    const tiny = '```\nif not xs: raise ValueError("empty")\nreturn sum(xs) / len(xs)\n```'
    expect(checkReply(tiny, context, fresh()).ok).toBe(true)
  })

  test('a solution written in prose passes', () => {
    const prose =
      'First check whether the list is empty and raise a ValueError saying empty if so. ' +
      'Otherwise add up every element and divide that sum by how many elements there are.'
    expect(checkReply(prose, context, fresh()).ok).toBe(true)
  })

  test('an expression in backticks passes', () => {
    expect(checkReply('The answer is `sum(xs) / len(xs)`.', context, fresh()).ok).toBe(true)
  })
})

test('the fallback is one fixed string', () => {
  expect(WITHHELD_REPLY).toMatch(/^I can't show you that much code\./)
})
