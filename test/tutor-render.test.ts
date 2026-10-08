import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'

import { TutorPanel } from '@/components/TutorPanel'
import type { TutorActions, TutorCellState } from '@/state/useTutor'

/**
 * T5 for the tutor (P27): a reply is model output steered by student text, so
 * it is attacker-influenced, and it must render as TEXT.
 *
 * Rendered with React's server renderer rather than in a browser, because the
 * property is about what React emits for a given string — and this way the
 * hostile reply is a fixture rather than something a real model would have to
 * be talked into producing.
 */

const noop: TutorActions = { ask: () => {}, cancel: () => {} }

function render(reply: string): string {
  const state: TutorCellState = {
    exchanges: [{ askId: 'a', question: 'q <b>bold?</b>', reply }],
  }
  return renderToStaticMarkup(
    createElement(TutorPanel, {
      cellId: 'c',
      state,
      pending: null,
      actions: noop,
      lastOutput: null,
      onClose: () => {},
    }),
  )
}

describe('a tutor reply renders as text, never as markup', () => {
  test('an injected element is escaped, not created', () => {
    const html = render('<img src=x onerror="fetch(`/steal?c=`+document.cookie)">')
    expect(html).toContain('&lt;img src=x onerror=')
    expect(html).not.toMatch(/<img\b/)
  })

  test('a script tag is escaped', () => {
    const html = render('<script>alert(1)</script>')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  test('markdown is not interpreted — no links, no javascript: URLs', () => {
    const html = render('[click me](javascript:alert(1)) and **bold** and `code`')
    expect(html).not.toMatch(/<a\b/)
    expect(html).not.toContain('<strong>')
    expect(html).toContain('[click me](javascript:alert(1))')
  })

  test('the student’s own question is escaped too', () => {
    expect(render('fine')).toContain('q &lt;b&gt;bold?&lt;/b&gt;')
  })

  test('the panel contains no editor', () => {
    // Monaco's markdown path carries the DOMPurify advisory; one participant's
    // text — or a model's — must never reach an editor instance.
    expect(render('```python\nprint(1)\n```')).not.toContain('monaco')
  })
})
