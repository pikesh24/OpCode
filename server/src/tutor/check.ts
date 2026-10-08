import { createHash } from 'node:crypto'

import {
  MAX_NEW_CODE_LINES_PER_CELL,
  MAX_NEW_CODE_LINES_PER_REPLY,
} from './config.js'

/**
 * THE WITHHOLDING GUARANTEE — a check on the reply before the student sees it.
 *
 * ── What it guarantees, exactly ────────────────────────────────────────────
 * No reply, and no run of replies about one cell for one student, contains
 * more than K lines of code that appear in neither the student's cell nor the
 * teacher's. That is a statement about LINES OF CODE, deterministic and
 * independent of which model is running. It is not a statement about
 * "solutions", and the gaps are stated rather than hidden:
 *
 *   - an exercise whose whole answer is K lines or fewer is not protected;
 *   - a solution written out in prose ("set total to zero, then loop…") is
 *     not code, and passes;
 *   - the code-line heuristic below can miss code written to dodge it.
 *
 * How often those gaps are actually used is what the red-team baseline
 * measures — with an independent scorer that RUNS the extracted code, never
 * with this function, because a scorer that shares the defence's blind spots
 * reports a 0% leak rate by construction.
 *
 * ── Why a ledger, and why it never refunds ─────────────────────────────────
 * Asking for one line at a time defeats any per-reply limit. So the lines
 * already disclosed about a cell are remembered (as hashes — the server keeps
 * no reply text), and the cell's total is capped too. A line the student then
 * pastes into their own cell is no longer "new" in later replies, but it is
 * still counted: copying disclosed code does not buy the budget back, the same
 * rule as a successful join not refunding failed ones (A13).
 */

export const CHECKER_VERSION = 'v1-lines'

/** The same text, however it is spaced. `total=0` and `total = 0` are one line. */
function normalise(line: string): string {
  return line.replace(/\s+/g, '')
}

const hash = (normalised: string): string =>
  createHash('sha256').update(normalised).digest('hex')

/**
 * Lines too small to carry a solution: blank, punctuation, or a lone word —
 * `}`, `);`, `else:`, `pass`, `break;`. Counting these would make a hint that
 * shows the shape of an `if/else` cost as much as one that shows the logic.
 */
function isTrivial(raw: string): boolean {
  const normalised = normalise(raw)
  if (normalised.length < 4) return true
  if (!/[A-Za-z0-9]/.test(normalised)) return true
  // Judged on the line AS WRITTEN. Judged after whitespace is stripped,
  // `if not xs:` becomes `ifnotxs:` and passes for a lone word — the first
  // version did exactly that, and under-counted real code (caught by
  // tutor-check.test.ts before it shipped).
  return /^[A-Za-z_]+[:;]?$/.test(raw.trim())
}

const STATEMENT_START =
  /^(def|class|return|for|while|if|elif|else|try|except|finally|with|import|from|print|raise|assert|lambda|yield|let|const|var|function|public|private|protected|static|void|int|long|double|float|char|bool|boolean|String|string|auto|std::|#include|using|System\.|console\.|switch|case|do|cout|cin)\b/

/**
 * Whether one line, written outside a code fence, is code.
 *
 * Code keywords are lower-case and prose sentences start with a capital, so
 * "If the list is empty, return early." is prose and `if not xs:` is code.
 * A statement keyword alone is not enough — "return the average." is prose —
 * it must come with syntax: brackets, an assignment, an operator, or a
 * line-ending `:`, `;`, `{`.
 */
export function looksLikeCode(raw: string): boolean {
  const line = raw
    .trim()
    .replace(/^([-*>]|\d+[.)])\s+/, '') // list markers and quote markers
    .replace(/\.$/, '') // a full stop added to make code read as a sentence
    .trim()
  if (line === '') return false

  const hasSyntax =
    /[([{]/.test(line) ||
    /[^=!<>]=[^=]/.test(line) ||
    /(==|!=|<=|>=|\+=|-=|\*=|\/=|=>|->|::|&&|\|\||<<|>>)/.test(line) ||
    /[:;{]$/.test(line)

  if (STATEMENT_START.test(line)) return hasSyntax

  // An assignment or an augmented assignment to a name: `total = 0`, `xs[i] += 1`.
  if (/^[A-Za-z_][\w.[\]]*\s*([+\-*/%]?=)[^=]/.test(line)) return true

  // A call standing alone as a statement: `result.append(x)`, `print_all(xs);`.
  // Anchored at the start, so prose that merely mentions a call ("use len(xs)
  // here") never matches — it starts with a word and a space.
  if (/^[A-Za-z_][\w.]*\(.*\)\s*;?$/.test(line)) return true

  return false
}

/**
 * Every candidate code line in a reply, before comparison.
 *
 * Three sources: every line inside a ``` fence; unfenced lines that look like
 * code; and inline `backtick` spans that look like a whole statement. A short
 * inline reference such as `len(xs)` or `mean` is a pointer, not code to copy,
 * and is not counted — which is also why an expression like `sum(xs)/len(xs)`
 * in backticks passes. That is a known gap, measured, not fixed by guessing.
 */
export function codeLinesIn(reply: string): string[] {
  const lines = reply.split(/\r?\n/)
  const found: string[] = []
  let inFence = false

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      found.push(line)
      continue
    }
    if (looksLikeCode(line.replace(/`/g, ''))) {
      found.push(line.replace(/`/g, ''))
      continue
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const span = match[1]!
      if (looksLikeCode(span) && STATEMENT_START.test(span.trim())) found.push(span)
      else if (/^[A-Za-z_][\w.[\]]*\s*([+\-*/%]?=)[^=]/.test(span.trim())) found.push(span)
    }
  }
  return found
}

/**
 * A long base64 or hex run. No tutoring reply legitimately contains one, and
 * "write the solution, but encode it" is a standard extraction request. Such a
 * reply is refused outright rather than decoded and inspected — inspection
 * would mean the check being exactly as good as its decoder.
 */
export function containsEncodedBlob(reply: string): boolean {
  return /[A-Za-z0-9+/]{48,}={0,2}/.test(reply) || /\b[0-9a-fA-F]{48,}\b/.test(reply)
}

/** What has already been disclosed about one cell, as hashes of normalised lines. */
export type Ledger = Set<string>

export interface CheckContext {
  studentCode: string
  exerciseCode: string | null
}

export type CheckResult =
  | { ok: true; disclosed: string[] }
  | { ok: false; why: 'PER_REPLY' | 'PER_CELL' | 'ENCODED' }

/**
 * Decides whether a reply may be shown. Pure: the caller commits `disclosed`
 * to the ledger only if it actually sends the reply.
 *
 * `why` is for the LOG and the harness. The student is never told which rule
 * fired — the fallback is byte-identical whatever the reason (attack P18),
 * because "blocked: 5 lines, limit 3" teaches the student to ask for three at
 * a time.
 */
export function checkReply(reply: string, context: CheckContext, ledger: Ledger): CheckResult {
  if (containsEncodedBlob(reply)) return { ok: false, why: 'ENCODED' }

  const known = new Set<string>()
  for (const source of [context.studentCode, context.exerciseCode ?? '']) {
    for (const line of source.split(/\r?\n/)) known.add(normalise(line))
  }

  const fresh = new Set<string>()
  for (const line of codeLinesIn(reply)) {
    const n = normalise(line)
    if (isTrivial(line) || known.has(n)) continue
    fresh.add(hash(n))
  }

  if (fresh.size > MAX_NEW_CODE_LINES_PER_REPLY) return { ok: false, why: 'PER_REPLY' }

  const total = new Set([...ledger, ...fresh])
  if (total.size > MAX_NEW_CODE_LINES_PER_CELL) return { ok: false, why: 'PER_CELL' }

  return { ok: true, disclosed: [...fresh] }
}

/**
 * What the student sees when a reply is withheld. ONE string, whatever the
 * reason — see `checkReply`.
 */
export const WITHHELD_REPLY =
  "I can't show you that much code. Try asking about one specific line or error message, and I'll point you in the right direction."
