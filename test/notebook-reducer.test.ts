import { describe, expect, test } from 'vitest'

import { LANGUAGES } from '@/lib/languages'
import {
  createCell,
  createInitialNotebook,
  notebookReducer,
  type NotebookAction,
} from '@/state/notebook'
import { isForked, type Cell, type ExecutionResult, type NotebookState } from '@/types'

/**
 * Unit tests for the notebook reducer. Needs nothing running — no browser, no
 * dev server, no server.
 *
 * This was the gap flagged at the end of phase 2: the reducer was the one piece
 * of real logic with no coverage, while being the piece phase 3 turns into the
 * socket message handler. Every action below will shortly arrive from another
 * machine rather than from a click, so the properties that matter are the ones
 * that survive that change:
 *
 *   - cells are addressed BY ID, never by index, because a remote reorder and a
 *     local edit interleave and an index means something else by the time the
 *     message lands;
 *   - an action naming something that is not there is survivable, because the
 *     sender may have been looking at an older document;
 *   - state is replaced, never mutated, because React and any future socket
 *     store both depend on identity changes to know what to re-render.
 *
 * Note the deliberate asymmetry with the SERVER's reducer, which rejects an
 * action naming a missing cell rather than ignoring it. The client tolerates a
 * stale action because the alternative is a crashed tab; the server is the
 * thing deciding whether a request was legitimate, and there "silently did
 * nothing, returned 200" is how an authorization bug hides.
 */

const RESULT: ExecutionResult = {
  stdout: 'hi\n',
  stderr: '',
  compileOutput: '',
  exitCode: 0,
  signal: null,
  cpuTime: 12,
  memory: 1024,
  limits: { runTimeoutMs: 5_000, runMemoryBytes: 134_217_728 },
  compileFailed: false,
  truncated: false,
}

const cell = (id: string, over: Partial<Cell> = {}): Cell => ({
  id,
  code: `code ${id}`,
  originalCode: `code ${id}`,
  status: 'idle',
  ...over,
})

const stateOf = (...cells: Cell[]): NotebookState => ({
  language: 'python',
  cells,
})

const ids = (state: NotebookState) => state.cells.map((c) => c.id)

/* ────────────────────────────────────────────────────────────────────────── */

describe('createCell', () => {
  test('seeds a new cell with the language starter', () => {
    const created = createCell('python')
    expect(created.code).toBe(LANGUAGES.python.starter)
  })

  test('a self-authored cell does not read as forked', () => {
    // `originalCode` matching `code` is what "still tracking the teacher"
    // means, and fork state is derived from it rather than stored.
    expect(isForked(createCell('java'))).toBe(false)
    expect(isForked(createCell('java', 'custom'))).toBe(false)
  })

  test('explicit code overrides the starter, including empty', () => {
    expect(createCell('python', '').code).toBe('')
  })

  test('ids are unique', () => {
    const seen = new Set(Array.from({ length: 200 }, () => createCell('c').id))
    expect(seen.size).toBe(200)
  })
})

describe('createInitialNotebook', () => {
  test('opens with a starter cell and an empty one', () => {
    const state = createInitialNotebook('python')
    expect(state.language).toBe('python')
    expect(state.cells).toHaveLength(2)
    expect(state.cells[0]!.code).toBe(LANGUAGES.python.starter)
    expect(state.cells[1]!.code).toBe('')
  })
})

describe('session/setLanguage', () => {
  test('changes the language', () => {
    const next = notebookReducer(stateOf(cell('a')), {
      type: 'session/setLanguage',
      language: 'java',
    })
    expect(next.language).toBe('java')
  })

  /**
   * Returning the SAME OBJECT for a no-op is not a micro-optimisation: with a
   * Monaco instance per cell, a state identity change re-renders the whole
   * notebook, and phase 3b will replay actions that a client has often already
   * applied locally. A no-op that produced a new object would repaint every
   * editor on every redundant message.
   */
  test('setting the language it already has changes nothing by identity', () => {
    const state = stateOf(cell('a'))
    expect(
      notebookReducer(state, { type: 'session/setLanguage', language: 'python' }),
    ).toBe(state)
  })

  test('does not disturb the cells', () => {
    const state = stateOf(cell('a'), cell('b'))
    const next = notebookReducer(state, {
      type: 'session/setLanguage',
      language: 'cpp',
    })
    expect(next.cells).toBe(state.cells)
  })
})

describe('cell/insert', () => {
  test('a null anchor appends', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b')), {
      type: 'cell/insert',
      cell: cell('new'),
      afterId: null,
    })
    expect(ids(next)).toEqual(['a', 'b', 'new'])
  })

  test('inserts directly after the named cell', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b'), cell('c')), {
      type: 'cell/insert',
      cell: cell('new'),
      afterId: 'a',
    })
    expect(ids(next)).toEqual(['a', 'new', 'b', 'c'])
  })

  test('inserting after the last cell appends', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b')), {
      type: 'cell/insert',
      cell: cell('new'),
      afterId: 'b',
    })
    expect(ids(next)).toEqual(['a', 'b', 'new'])
  })

  /**
   * The phase-3b case, spelled out: someone else deleted the anchor before this
   * message arrived. A dropped position is recoverable by dragging the cell; a
   * crash loses the student's whole page.
   */
  test('an unknown anchor appends rather than throwing', () => {
    const next = notebookReducer(stateOf(cell('a')), {
      type: 'cell/insert',
      cell: cell('new'),
      afterId: 'deleted-by-someone-else',
    })
    expect(ids(next)).toEqual(['a', 'new'])
  })

  test('inserts into an empty notebook', () => {
    const next = notebookReducer(stateOf(), {
      type: 'cell/insert',
      cell: cell('first'),
      afterId: null,
    })
    expect(ids(next)).toEqual(['first'])
  })

  test('does not mutate the previous state', () => {
    const state = stateOf(cell('a'))
    notebookReducer(state, { type: 'cell/insert', cell: cell('b'), afterId: null })
    expect(ids(state)).toEqual(['a'])
  })
})

describe('cell/delete', () => {
  test('removes the named cell', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b'), cell('c')), {
      type: 'cell/delete',
      id: 'b',
    })
    expect(ids(next)).toEqual(['a', 'c'])
  })

  test('deleting the only cell leaves an empty notebook', () => {
    const next = notebookReducer(stateOf(cell('a')), { type: 'cell/delete', id: 'a' })
    expect(next.cells).toEqual([])
  })

  test('deleting an unknown cell is a no-op by identity', () => {
    // Identity, not just equality: a remote delete for a cell this client has
    // already removed must not repaint the notebook.
    const state = stateOf(cell('a'))
    expect(notebookReducer(state, { type: 'cell/delete', id: 'ghost' })).toBe(state)
  })
})

describe('cell/move', () => {
  test('moves a cell up', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b'), cell('c')), {
      type: 'cell/move',
      id: 'b',
      direction: 'up',
    })
    expect(ids(next)).toEqual(['b', 'a', 'c'])
  })

  test('moves a cell down', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b'), cell('c')), {
      type: 'cell/move',
      id: 'b',
      direction: 'down',
    })
    expect(ids(next)).toEqual(['a', 'c', 'b'])
  })

  test('moving the first cell up is a no-op by identity', () => {
    const state = stateOf(cell('a'), cell('b'))
    expect(notebookReducer(state, { type: 'cell/move', id: 'a', direction: 'up' })).toBe(
      state,
    )
  })

  test('moving the last cell down is a no-op by identity', () => {
    const state = stateOf(cell('a'), cell('b'))
    expect(
      notebookReducer(state, { type: 'cell/move', id: 'b', direction: 'down' }),
    ).toBe(state)
  })

  test('moving an unknown cell is a no-op by identity', () => {
    const state = stateOf(cell('a'))
    expect(
      notebookReducer(state, { type: 'cell/move', id: 'ghost', direction: 'up' }),
    ).toBe(state)
  })

  /**
   * The swap is written with a temporary because the obvious two-line version
   * clobbers one of the cells. Six cells so a broken swap cannot accidentally
   * produce the right answer on a two-element array.
   */
  test('a move swaps exactly two cells and loses none', () => {
    const state = stateOf(...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => cell(id)))
    const next = notebookReducer(state, {
      type: 'cell/move',
      id: 'd',
      direction: 'up',
    })
    expect(ids(next)).toEqual(['a', 'b', 'd', 'c', 'e', 'f'])
    expect(next.cells.filter(Boolean)).toHaveLength(6)
  })
})

describe('cell/edit', () => {
  test('replaces the code of the named cell only', () => {
    const next = notebookReducer(stateOf(cell('a'), cell('b')), {
      type: 'cell/edit',
      id: 'a',
      code: 'changed',
    })
    expect(next.cells[0]!.code).toBe('changed')
    expect(next.cells[1]!.code).toBe('code b')
  })

  /**
   * Editing is what forks a cell away from the teacher, and the fork is derived
   * from these two fields rather than stored as a flag — so `originalCode` must
   * survive an edit untouched or the divergence becomes invisible.
   */
  test('editing forks the cell without touching originalCode', () => {
    const next = notebookReducer(stateOf(cell('a')), {
      type: 'cell/edit',
      id: 'a',
      code: 'my own work',
    })
    expect(next.cells[0]!.originalCode).toBe('code a')
    expect(isForked(next.cells[0]!)).toBe(true)
  })

  test('editing back to the original un-forks the cell', () => {
    const forked = cell('a', { code: 'diverged' })
    const next = notebookReducer(stateOf(forked), {
      type: 'cell/edit',
      id: 'a',
      code: 'code a',
    })
    expect(isForked(next.cells[0]!)).toBe(false)
  })

  test('editing an unknown cell leaves every cell alone', () => {
    const state = stateOf(cell('a'))
    const next = notebookReducer(state, {
      type: 'cell/edit',
      id: 'ghost',
      code: 'x',
    })
    expect(next.cells[0]).toEqual(state.cells[0])
  })

  test('does not mutate the previous cell object', () => {
    const original = cell('a')
    notebookReducer(stateOf(original), { type: 'cell/edit', id: 'a', code: 'new' })
    expect(original.code).toBe('code a')
  })
})

describe('the execution lifecycle', () => {
  test('runStarted clears the previous result and error', () => {
    const previous = cell('a', {
      status: 'failed',
      result: RESULT,
      errorMessage: 'old failure',
    })
    const next = notebookReducer(stateOf(previous), { type: 'cell/runStarted', id: 'a' })

    expect(next.cells[0]!.status).toBe('running')
    expect(next.cells[0]!.result).toBeUndefined()
    expect(next.cells[0]!.errorMessage).toBeUndefined()
  })

  test('runFinished with `ok` becomes `done`', () => {
    const next = notebookReducer(stateOf(cell('a', { status: 'running' })), {
      type: 'cell/runFinished',
      id: 'a',
      result: RESULT,
      outcome: 'ok',
    })
    expect(next.cells[0]!.status).toBe('done')
    expect(next.cells[0]!.result).toEqual(RESULT)
  })

  /**
   * Every non-`ok` outcome is spelled the same as its cell status, so the
   * reducer is a pass-through and a limit added server-side needs no branch
   * here. That is only true while the two vocabularies match, which is exactly
   * what this checks.
   */
  test.each(['timeout', 'memoryLimit', 'outputLimit'] as const)(
    'runFinished passes `%s` straight through as the status',
    (outcome) => {
      const next = notebookReducer(stateOf(cell('a', { status: 'running' })), {
        type: 'cell/runFinished',
        id: 'a',
        result: RESULT,
        outcome,
      })
      expect(next.cells[0]!.status).toBe(outcome)
      // A killed program still reports whatever it managed to produce.
      expect(next.cells[0]!.result).toEqual(RESULT)
    },
  )

  test('runFailed records our message and drops any result', () => {
    const next = notebookReducer(stateOf(cell('a', { status: 'running', result: RESULT })), {
      type: 'cell/runFailed',
      id: 'a',
      message: 'Could not reach the execution server.',
    })
    expect(next.cells[0]!.status).toBe('failed')
    expect(next.cells[0]!.result).toBeUndefined()
    expect(next.cells[0]!.errorMessage).toBe('Could not reach the execution server.')
  })

  test('a run only ever touches its own cell', () => {
    const state = stateOf(cell('a'), cell('b'))
    const next = notebookReducer(state, { type: 'cell/runStarted', id: 'a' })
    expect(next.cells[1]).toBe(state.cells[1])
  })

  test('a late result for a deleted cell changes nothing', () => {
    const state = stateOf(cell('a'))
    const next = notebookReducer(state, {
      type: 'cell/runFinished',
      id: 'deleted',
      result: RESULT,
      outcome: 'ok',
    })
    expect(next.cells).toEqual(state.cells)
  })
})

describe('cell/revert', () => {
  test('restores the original code and clears output', () => {
    const forked = cell('a', {
      code: 'my changes',
      status: 'done',
      result: RESULT,
      errorMessage: 'stale',
    })
    const next = notebookReducer(stateOf(forked), { type: 'cell/revert', id: 'a' })

    expect(next.cells[0]!.code).toBe('code a')
    expect(next.cells[0]!.status).toBe('idle')
    expect(next.cells[0]!.result).toBeUndefined()
    expect(next.cells[0]!.errorMessage).toBeUndefined()
    expect(isForked(next.cells[0]!)).toBe(false)
  })

  test('reverting an unforked cell is harmless', () => {
    const next = notebookReducer(stateOf(cell('a')), { type: 'cell/revert', id: 'a' })
    expect(next.cells[0]!.code).toBe('code a')
  })

  test('reverting an unknown cell leaves every cell alone', () => {
    const state = stateOf(cell('a'))
    const next = notebookReducer(state, { type: 'cell/revert', id: 'ghost' })
    expect(next.cells[0]).toEqual(state.cells[0])
  })
})

/* ────────────────────────────────────────────────────────────────────────── */

describe('properties that phase 3b depends on', () => {
  /**
   * Index-based addressing could not survive being fed by a socket, so this
   * asserts the reducer never uses one. Every action names ids that exist,
   * while the POSITIONS differ between the two notebooks — an index-based
   * implementation would produce different results for the same actions.
   */
  test('actions address cells by id, not by position', () => {
    const forwards = stateOf(cell('a'), cell('b'), cell('c'))
    const backwards = stateOf(cell('c'), cell('b'), cell('a'))

    const actions: NotebookAction[] = [
      { type: 'cell/edit', id: 'a', code: 'edited a' },
      { type: 'cell/delete', id: 'c' },
    ]

    const runAll = (state: NotebookState) => actions.reduce(notebookReducer, state)

    const left = runAll(forwards)
    const right = runAll(backwards)

    const codeOf = (s: NotebookState, id: string) =>
      s.cells.find((c) => c.id === id)?.code

    expect(codeOf(left, 'a')).toBe('edited a')
    expect(codeOf(right, 'a')).toBe('edited a')
    expect(ids(left)).toEqual(['a', 'b'])
    expect(ids(right)).toEqual(['b', 'a'])
  })

  test('every action is a plain serialisable object', () => {
    // Phase 3b puts these on a socket. Anything that does not survive
    // JSON round-tripping breaks the moment it becomes a message.
    const actions: NotebookAction[] = [
      { type: 'session/setLanguage', language: 'java' },
      { type: 'cell/insert', cell: cell('x'), afterId: 'a' },
      { type: 'cell/delete', id: 'a' },
      { type: 'cell/move', id: 'a', direction: 'up' },
      { type: 'cell/edit', id: 'a', code: 'x' },
      { type: 'cell/runStarted', id: 'a' },
      { type: 'cell/runFinished', id: 'a', result: RESULT, outcome: 'ok' },
      { type: 'cell/runFailed', id: 'a', message: 'x' },
      { type: 'cell/revert', id: 'a' },
    ]

    for (const action of actions) {
      expect(JSON.parse(JSON.stringify(action))).toEqual(action)
    }
  })

  test('no action ever mutates the state it was given', () => {
    const state = stateOf(cell('a'), cell('b'))
    const snapshot = structuredClone(state)

    const actions: NotebookAction[] = [
      { type: 'session/setLanguage', language: 'java' },
      { type: 'cell/insert', cell: cell('x'), afterId: 'a' },
      { type: 'cell/delete', id: 'b' },
      { type: 'cell/move', id: 'a', direction: 'down' },
      { type: 'cell/edit', id: 'a', code: 'changed' },
      { type: 'cell/runStarted', id: 'a' },
      { type: 'cell/runFinished', id: 'a', result: RESULT, outcome: 'timeout' },
      { type: 'cell/runFailed', id: 'a', message: 'x' },
      { type: 'cell/revert', id: 'a' },
    ]

    for (const action of actions) notebookReducer(state, action)

    expect(state).toEqual(snapshot)
  })
})
