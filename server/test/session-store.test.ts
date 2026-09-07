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

const NOW = 1_700_000_000_000

const make = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  joinCode: `CODE${id.toUpperCase().padEnd(4, 'X').slice(0, 4)}`,
  language: 'python',
  ownerId: `${id}-owner`,
  notebook: { cells: [], rev: 0 },
  participants: {},
  workspaces: {},
  createdAt: NOW,
  updatedAt: NOW,
  expiresAt: NOW + 3_600_000,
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
      store.claimJoinCode('CODEZZZZ', 'a'),
      store.resolveJoinCode('CODEZZZZ'),
      store.releaseJoinCode('CODEZZZZ', 'a'),
      store.putToken('hash', { sessionId: 'a', participantId: 'p' }),
      store.resolveToken('hash'),
      store.dropTokensForSession('a'),
    ]
    for (const call of calls) {
      expect(typeof (call as Promise<unknown>).then).toBe('function')
    }
    await Promise.all(calls)
  })

  /**
   * The shallow-copy trap, one level down.
   *
   * Phase 2's copy tests could not tell a spread from a `structuredClone`,
   * because a Session was flat. It is not flat any more: it carries the
   * canonical notebook, the participant map and every student's workspace. A
   * shallow copy would share all three, so a handler mutating what it believed
   * was its own copy would be writing into the store — and in the case of
   * `notebook`, writing into the TEACHER'S canonical document from a student's
   * request, without any authorization check being wrong.
   */
  describe('nested state is copied, not shared', () => {
    const withContent = (id: string) =>
      make(id, {
        notebook: {
          cells: [{ id: 'c1', code: 'canonical', originalCode: 'canonical' }],
          rev: 1,
        },
        participants: {
          p1: {
            id: 'p1',
            role: 'student',
            displayName: 'Alice',
            tokenHash: 'deadbeef',
            joinedAt: NOW,
            lastSeenAt: NOW,
          },
        },
        workspaces: {
          p1: {
            cells: [{ id: 'c1', code: 'alice', originalCode: 'canonical' }],
            rev: 1,
          },
        },
      })

    test('mutating a returned notebook does not reach the store', async () => {
      await store.set(withContent('a'))

      const got = await store.get('a')
      got!.notebook.cells[0]!.code = 'HIJACKED'

      const again = await store.get('a')
      expect(again!.notebook.cells[0]!.code).toBe('canonical')
    })

    test('mutating a returned workspace does not reach the store', async () => {
      await store.set(withContent('a'))

      const got = await store.get('a')
      got!.workspaces.p1!.cells[0]!.code = 'HIJACKED'

      const again = await store.get('a')
      expect(again!.workspaces.p1!.cells[0]!.code).toBe('alice')
    })

    test('mutating a returned participant does not reach the store', async () => {
      await store.set(withContent('a'))

      const got = await store.get('a')
      got!.participants.p1!.role = 'teacher'

      const again = await store.get('a')
      expect(again!.participants.p1!.role).toBe('student')
    })

    test('mutating nested state after set does not write through', async () => {
      const session = withContent('a')
      await store.set(session)

      session.notebook.cells[0]!.code = 'HIJACKED'
      session.participants.p1!.role = 'teacher'

      const stored = await store.get('a')
      expect(stored!.notebook.cells[0]!.code).toBe('canonical')
      expect(stored!.participants.p1!.role).toBe('student')
    })
  })

  /**
   * The join-code index.
   *
   * `claimJoinCode` is set-if-absent in ONE step. Written as a `has` then a
   * `set` it would be a race in which two teachers creating sessions in the
   * same tick both see "free" and the second silently steals the first's code —
   * sending one teacher's students into a stranger's classroom. Unreachable on
   * a single Node thread and entirely reachable across two instances, which is
   * what this signature exists to survive.
   */
  describe('join code index', () => {
    test('claim then resolve round-trips', async () => {
      expect(await store.claimJoinCode('ABCD2345', 'session-1')).toBe(true)
      expect(await store.resolveJoinCode('ABCD2345')).toBe('session-1')
    })

    test('resolve returns null for a code never claimed', async () => {
      expect(await store.resolveJoinCode('NOPE2345')).toBeNull()
    })

    test('a second claim of the same code fails and does not steal it', async () => {
      await store.claimJoinCode('ABCD2345', 'session-1')

      expect(await store.claimJoinCode('ABCD2345', 'session-2')).toBe(false)
      expect(await store.resolveJoinCode('ABCD2345')).toBe('session-1')
    })

    test('release puts a code back in circulation', async () => {
      await store.claimJoinCode('ABCD2345', 'session-1')
      expect(await store.releaseJoinCode('ABCD2345', 'session-1')).toBe(true)

      expect(await store.resolveJoinCode('ABCD2345')).toBeNull()
      expect(await store.claimJoinCode('ABCD2345', 'session-2')).toBe(true)
    })

    /**
     * THE ATTACK THE `sessionId` ARGUMENT EXISTS FOR, executed rather than
     * reasoned about.
     *
     * `reap` can in principle run twice for one session. Under the old
     * unconditional signature the second run deleted whatever claim sat under
     * that code at that moment — and if a different classroom had claimed it in
     * between, that classroom's students were routed nowhere while its code
     * went back into circulation. It is the failure `claimJoinCode` is
     * explicitly written to prevent, reached from the release side.
     *
     * So: session-1 releases, session-2 claims, session-1 releases AGAIN. The
     * second release is the double reap, and it must not touch session-2.
     */
    test('a stale release cannot delete a code someone else has re-claimed', async () => {
      await store.claimJoinCode('ABCD2345', 'session-1')
      await store.releaseJoinCode('ABCD2345', 'session-1')
      await store.claimJoinCode('ABCD2345', 'session-2')

      // The double reap of session-1, arriving late.
      expect(await store.releaseJoinCode('ABCD2345', 'session-1')).toBe(false)

      // session-2 still owns its code and its students still arrive.
      expect(await store.resolveJoinCode('ABCD2345')).toBe('session-2')
    })

    test('releasing a code that was never claimed reports it did nothing', async () => {
      expect(await store.releaseJoinCode('NOPE2345', 'session-1')).toBe(false)
    })

    /**
     * Idempotence, which is what lets a cleanup path be called twice without
     * anyone having to prove it never is.
     */
    test('releasing twice is harmless when nobody re-claimed', async () => {
      await store.claimJoinCode('ABCD2345', 'session-1')

      expect(await store.releaseJoinCode('ABCD2345', 'session-1')).toBe(true)
      expect(await store.releaseJoinCode('ABCD2345', 'session-1')).toBe(false)
      expect(await store.resolveJoinCode('ABCD2345')).toBeNull()
    })
  })

  describe('token index', () => {
    test('put then resolve round-trips', async () => {
      await store.putToken('hash-1', { sessionId: 's1', participantId: 'p1' })
      expect(await store.resolveToken('hash-1')).toEqual({
        sessionId: 's1',
        participantId: 'p1',
      })
    })

    test('resolve returns null for an unknown hash', async () => {
      expect(await store.resolveToken('never-issued')).toBeNull()
    })

    /**
     * The identity index is the one table where a stray write is a privilege
     * change, so it must not hand out live references either.
     */
    test('resolve does not hand back a live reference', async () => {
      await store.putToken('hash-1', { sessionId: 's1', participantId: 'p1' })

      const ref = await store.resolveToken('hash-1')
      ref!.participantId = 'someone-else'

      expect((await store.resolveToken('hash-1'))?.participantId).toBe('p1')
    })

    test('dropTokensForSession removes only that session’s tokens', async () => {
      await store.putToken('h1', { sessionId: 's1', participantId: 'p1' })
      await store.putToken('h2', { sessionId: 's1', participantId: 'p2' })
      await store.putToken('h3', { sessionId: 's2', participantId: 'p3' })

      await store.dropTokensForSession('s1')

      expect(await store.resolveToken('h1')).toBeNull()
      expect(await store.resolveToken('h2')).toBeNull()
      expect(await store.resolveToken('h3')).not.toBeNull()
    })
  })
})
