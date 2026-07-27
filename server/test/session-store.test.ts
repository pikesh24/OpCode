import { beforeEach, describe, expect, test } from 'vitest'

import { MemorySessionStore } from '../src/session/memoryStore.js'
import type { Session, SessionStore } from '../src/session/store.js'

/**
 * Needs nothing running — pure in-process state.
 *
 * These are written against the `SessionStore` INTERFACE, not against the Map
 * inside the memory implementation, so the same file is the acceptance test for
 * a Redis implementation later. If a swap breaks one of these, it breaks in the
 * store rather than in whichever handler happened to depend on the difference.
 */

const make = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  language: 'python',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...over,
})

describe('MemorySessionStore', () => {
  let store: SessionStore

  beforeEach(() => {
    store = new MemorySessionStore()
  })

  test('get returns null for an id it has never seen', async () => {
    expect(await store.get('nope')).toBeNull()
  })

  test('set then get round-trips the session', async () => {
    await store.set(make('a'))
    const got = await store.get('a')
    expect(got).toMatchObject({ id: 'a', language: 'python' })
  })

  test('set overwrites an existing session', async () => {
    await store.set(make('a'))
    await store.set(make('a', { language: 'java' }))
    expect((await store.get('a'))?.language).toBe('java')
  })

  /**
   * The two that matter most.
   *
   * A Map hands back the object it stored, so a caller can mutate a session and
   * have it "persist" without ever calling `set`. Redis hands back a fresh
   * deserialised copy, so identical code silently loses the write. If these two
   * ever start failing, the store has grown a shortcut that will not survive
   * the move to Redis — and the resulting bug would surface far away, in
   * whichever handler took it.
   */
  test('get does not hand back a live reference to stored state', async () => {
    const original = make('a')
    await store.set(original)

    const got = await store.get('a')
    expect(got).not.toBe(original)

    got!.language = 'java'
    expect((await store.get('a'))?.language).toBe('python')
  })

  test('mutating the object passed to set does not write through', async () => {
    const session = make('a')
    await store.set(session)

    session.language = 'cpp'

    expect((await store.get('a'))?.language).toBe('python')
  })

  test('list does not hand back live references either', async () => {
    await store.set(make('a'))

    const [listed] = await store.list()
    listed!.language = 'java'

    expect((await store.get('a'))?.language).toBe('python')
  })

  test('list returns every stored session', async () => {
    await store.set(make('a'))
    await store.set(make('b'))

    const ids = (await store.list()).map((s) => s.id).sort()
    expect(ids).toEqual(['a', 'b'])
  })

  test('list reflects a delete', async () => {
    await store.set(make('a'))
    await store.set(make('b'))
    await store.delete('a')

    expect((await store.list()).map((s) => s.id)).toEqual(['b'])
  })

  test('delete reports true when it removed something', async () => {
    await store.set(make('a'))
    expect(await store.delete('a')).toBe(true)
  })

  test('delete reports false for an unknown id', async () => {
    expect(await store.delete('ghost')).toBe(false)
  })

  test('a deleted session is gone', async () => {
    await store.set(make('a'))
    await store.delete('a')
    expect(await store.get('a')).toBeNull()
  })

  test('list is empty on a fresh store', async () => {
    expect(await store.list()).toEqual([])
  })

  /**
   * Guards the decision that makes a Redis swap a one-file change. If any of
   * these stopped returning a promise, callers would start relying on a
   * synchronous result and every one of them would need rewriting the day the
   * store went over a socket.
   */
  test('every method is async, so a networked store is a drop-in', async () => {
    const calls = [
      store.get('a'),
      store.set(make('a')),
      store.delete('a'),
      store.list(),
    ]
    for (const call of calls) {
      expect(typeof (call as Promise<unknown>).then).toBe('function')
    }
    await Promise.all(calls)
  })
})
