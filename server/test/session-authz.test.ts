import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import type { NotebookDoc } from '../src/session/notebook.js'
import { createSession } from '../src/session/service.js'
import {
  api,
  cellIds,
  codeOf,
  makeClassroom,
  readOwnDoc,
  type Classroom,
} from './helpers/session.js'

/**
 * The authorization suite. Needs nothing running — no Piston, no browser.
 *
 * Every test here attempts an actual violation and asserts it was REFUSED and
 * that nothing changed. A positive-path test proves a feature works; only a
 * negative one proves a control exists. The distinction matters because the
 * failure mode of broken access control is that the happy path keeps working
 * perfectly while the guard does nothing.
 *
 * Where a check could plausibly be satisfied by a 403 that nevertheless wrote
 * the change, the test reads the victim's state back afterwards. A rejected
 * status code is not by itself evidence that a write did not happen.
 */

let room: Classroom

beforeEach(async () => {
  room = await makeClassroom()
})

afterEach(async () => {
  await room.server.close()
})

/* ────────────────────────────────────────────────────────────────────────────
 * The precondition that makes the rest of the file meaningful
 * ────────────────────────────────────────────────────────────────────────── */

describe('forks share cell ids with the canonical notebook', () => {
  /**
   * Not a security property — the OPPOSITE. This test exists to document that
   * cell ids are public knowledge shared by every participant, because that is
   * the precondition for every attack below. If forks ever start regenerating
   * ids, these tests would still pass while no longer testing anything, so this
   * one fails loudly to say the threat model changed.
   */
  test('every student can name a cell that exists in every other fork', async () => {
    const aliceDoc = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    const bobDoc = await readOwnDoc(room.server.url, room.sessionId, room.bob.token)

    expect(cellIds(aliceDoc)).toEqual(room.sharedCellIds)
    expect(cellIds(bobDoc)).toEqual(room.sharedCellIds)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Authentication
 * ────────────────────────────────────────────────────────────────────────── */

describe('authentication', () => {
  const paths = (sessionId: string) => [
    `/api/sessions/${sessionId}`,
    `/api/sessions/${sessionId}/workspace`,
    `/api/sessions/${sessionId}/participants`,
  ]

  test('no Authorization header is refused on every authenticated route', async () => {
    for (const path of paths(room.sessionId)) {
      const result = await api(room.server.url, path)
      expect(result.status, path).toBe(404)
    }
  })

  test('a random token is refused', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/workspace`, {
      token: 'not-a-real-token-at-all',
    })
    expect(result.status).toBe(404)
  })

  test('a malformed Authorization scheme is refused', async () => {
    for (const raw of [
      room.alice.token, // no scheme
      `Basic ${room.alice.token}`,
      `bearer ${room.alice.token}`, // case matters
      `Bearer  ${room.alice.token}`, // two spaces
      `Bearer ${room.alice.token} extra`,
    ]) {
      const result = await api(room.server.url, `/api/sessions/${room.sessionId}/workspace`, {
        rawAuthorization: raw,
      })
      expect(result.status, raw).toBe(404)
    }
  })

  /**
   * The enumeration oracle this design is built to avoid.
   *
   * A student holding a perfectly valid token for their own session must not be
   * able to learn whether some OTHER session id is real. If "valid token, wrong
   * session" answered 403 while "no such session" answered 404, any student
   * could walk the id space and map every live classroom.
   */
  test('a valid token cannot be used to probe whether another session exists', async () => {
    const other = await createSession({ displayName: 'Someone else', language: 'java' })

    const real = await api(room.server.url, `/api/sessions/${other.session.id}/workspace`, {
      token: room.alice.token,
    })
    const imaginary = await api(room.server.url, `/api/sessions/${randomUUID()}/workspace`, {
      token: room.alice.token,
    })

    expect(real.status).toBe(404)
    expect(imaginary.status).toBe(404)
    // Byte-identical, not merely both-4xx.
    expect(real.body).toEqual(imaginary.body)
  })

  test('a token stops working once its session is ended', async () => {
    const ended = await api(room.server.url, `/api/sessions/${room.sessionId}`, {
      method: 'DELETE',
      token: room.teacher.token,
    })
    expect(ended.status).toBe(204)

    const after = await api(room.server.url, `/api/sessions/${room.sessionId}/workspace`, {
      token: room.alice.token,
    })
    expect(after.status).toBe(404)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Reading someone else's work
 * ────────────────────────────────────────────────────────────────────────── */

describe('workspace reads', () => {
  test('a student reading their own workspace gets their own fork', async () => {
    const doc = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    expect(cellIds(doc)).toEqual(room.sharedCellIds)
  })

  /**
   * The IDOR attempt, aimed at the only route that takes a participant id.
   *
   * Alice knows Bob's participant id — in a real classroom the teacher's screen
   * shows the roster, and in any case ids travel in join responses and are not
   * secret. She should still be refused.
   */
  test('a student cannot read another student via the teacher route', async () => {
    const result = await api(
      room.server.url,
      `/api/sessions/${room.sessionId}/participants/${room.bob.participantId}/workspace`,
      { token: room.alice.token },
    )
    expect(result.status).toBe(403)
    expect(result.body.notebook).toBeUndefined()
  })

  test('a student cannot use the teacher route even for their own id', async () => {
    const result = await api(
      room.server.url,
      `/api/sessions/${room.sessionId}/participants/${room.alice.participantId}/workspace`,
      { token: room.alice.token },
    )
    expect(result.status).toBe(403)
  })

  test('a student cannot read the roster', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/participants`, {
      token: room.alice.token,
    })
    expect(result.status).toBe(403)
    expect(result.body.participants).toBeUndefined()
  })

  test('the teacher can read a student workspace and the roster', async () => {
    const roster = await api<{ participants: { participantId: string }[] }>(
      room.server.url,
      `/api/sessions/${room.sessionId}/participants`,
      { token: room.teacher.token },
    )
    expect(roster.status).toBe(200)
    expect(roster.body.participants.map((p) => p.participantId).sort()).toEqual(
      [room.teacher.participantId, room.alice.participantId, room.bob.participantId].sort(),
    )

    const doc = await api<{ notebook: NotebookDoc }>(
      room.server.url,
      `/api/sessions/${room.sessionId}/participants/${room.bob.participantId}/workspace`,
      { token: room.teacher.token },
    )
    expect(doc.status).toBe(200)
    expect(cellIds(doc.body.notebook)).toEqual(room.sharedCellIds)
  })

  test('the roster never carries a token hash', async () => {
    const roster = await api(room.server.url, `/api/sessions/${room.sessionId}/participants`, {
      token: room.teacher.token,
    })
    expect(JSON.stringify(roster.body)).not.toContain('tokenHash')
  })

  test('the join code is sent to the owner and withheld from students', async () => {
    const asTeacher = await api<{ session: { joinCode?: string } }>(
      room.server.url,
      `/api/sessions/${room.sessionId}`,
      { token: room.teacher.token },
    )
    const asStudent = await api<{ session: { joinCode?: string } }>(
      room.server.url,
      `/api/sessions/${room.sessionId}`,
      { token: room.alice.token },
    )

    expect(asTeacher.body.session.joinCode).toBe(room.joinCode)
    expect(asStudent.body.session.joinCode).toBeUndefined()
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * The write chokepoint
 * ────────────────────────────────────────────────────────────────────────── */

describe('applyAction: a student may only ever write their own fork', () => {
  /**
   * The per-action matrix.
   *
   * For every action type, Alice performs the action naming a cell she knows
   * exists in Bob's fork and in the teacher's canonical notebook — because all
   * three documents were forked from the same source and share ids. The
   * assertion is not that Alice was refused: she is entitled to do all of these
   * to her OWN fork, and she does. The assertion is that neither Bob's fork nor
   * the canonical notebook moved.
   *
   * This is the attack that a naive implementation gets wrong: resolve the cell
   * id against "all cells" rather than against a document already chosen by the
   * caller's identity, and Alice's edit lands in everyone's notebook at once.
   */
  /**
   * Every document action, built against cell ids the victim also has. Each
   * `build` is called fresh per test so that `cell/insert` gets a new id rather
   * than reusing one across tests.
   */
  const DOC_ACTIONS: {
    name: string
    build: (first: string, second: string) => Record<string, unknown>
  }[] = [
    {
      name: 'cell/edit',
      build: (first) => ({ type: 'cell/edit', id: first, code: 'ALICE WAS HERE\n' }),
    },
    { name: 'cell/delete', build: (first) => ({ type: 'cell/delete', id: first }) },
    {
      name: 'cell/move',
      build: (_first, second) => ({ type: 'cell/move', id: second, direction: 'up' }),
    },
    { name: 'cell/revert', build: (first) => ({ type: 'cell/revert', id: first }) },
    {
      name: 'cell/insert',
      build: (first) => ({
        type: 'cell/insert',
        cell: { id: randomUUID(), code: 'injected\n' },
        afterId: first,
      }),
    },
  ]

  for (const { name, build } of DOC_ACTIONS) {
    test(`${name} by a student leaves the other student's fork untouched`, async () => {
      const [first, second] = room.sharedCellIds as [string, string]
      const before = await readOwnDoc(room.server.url, room.sessionId, room.bob.token)

      const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
        method: 'POST',
        token: room.alice.token,
        body: { action: build(first, second) },
      })
      // Alice is allowed to do this — to her own fork. The refusal being tested
      // is not of her action but of it reaching anyone else.
      expect(result.status, JSON.stringify(result.body)).toBe(200)

      const after = await readOwnDoc(room.server.url, room.sessionId, room.bob.token)
      expect(after).toEqual(before)
    })

    test(`${name} by a student leaves the canonical notebook untouched`, async () => {
      const [first, second] = room.sharedCellIds as [string, string]
      const before = await readOwnDoc(room.server.url, room.sessionId, room.teacher.token)

      await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
        method: 'POST',
        token: room.alice.token,
        body: { action: build(first, second) },
      })

      const after = await readOwnDoc(room.server.url, room.sessionId, room.teacher.token)
      expect(after).toEqual(before)
    })
  }

  test("a student's edit does land in their own fork", async () => {
    const [target] = room.sharedCellIds as [string]

    await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: { action: { type: 'cell/edit', id: target, code: 'alice code\n' } },
    })

    const alice = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    expect(codeOf(alice, target)).toBe('alice code\n')
  })

  /**
   * The teacher writing the canonical notebook must not reach into a student's
   * fork either. The isolation is symmetric — a student who has diverged is not
   * silently reset by the next thing the teacher types.
   */
  test("a teacher's edit does not overwrite a student's fork", async () => {
    const [target] = room.sharedCellIds as [string]

    await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: { action: { type: 'cell/edit', id: target, code: 'alice work\n' } },
    })

    await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.teacher.token,
      body: { action: { type: 'cell/edit', id: target, code: 'teacher rewrite\n' } },
    })

    const alice = await readOwnDoc(room.server.url, room.sessionId, room.alice.token)
    expect(codeOf(alice, target)).toBe('alice work\n')
  })
})

describe('applyAction: teacher-only actions', () => {
  test('a student cannot change the session language', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: { action: { type: 'session/setLanguage', language: 'java' } },
    })

    expect(result.status).toBe(403)
    expect(result.body.error).toBe('FORBIDDEN')

    // And it did not happen anyway.
    const view = await api<{ session: { language: string } }>(
      room.server.url,
      `/api/sessions/${room.sessionId}`,
      { token: room.teacher.token },
    )
    expect(view.body.session.language).toBe('python')
  })

  test('the teacher can change the session language', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.teacher.token,
      body: { action: { type: 'session/setLanguage', language: 'java' } },
    })
    expect(result.status).toBe(200)

    const view = await api<{ session: { language: string } }>(
      room.server.url,
      `/api/sessions/${room.sessionId}`,
      { token: room.alice.token },
    )
    expect(view.body.session.language).toBe('java')
  })

  test('a student cannot end the session', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}`, {
      method: 'DELETE',
      token: room.alice.token,
    })
    expect(result.status).toBe(403)

    // Still alive.
    const view = await api(room.server.url, `/api/sessions/${room.sessionId}`, {
      token: room.teacher.token,
    })
    expect(view.status).toBe(200)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Payloads cannot carry authority
 * ────────────────────────────────────────────────────────────────────────── */

describe('a request body can never grant or redirect authority', () => {
  /**
   * Each of these is a field an attacker would reach for, and none exists in
   * any schema. `.strict()` turns every one into a 400.
   *
   * Rejecting rather than ignoring is the point. An ignored field succeeds with
   * a 200 and looks, in every log and to the attacker, exactly like it might
   * have worked — and it becomes live the day someone spreads the body into a
   * handler. A 400 says the protocol has no place for it.
   */
  const smuggles: Record<string, unknown>[] = [
    { role: 'teacher' },
    { participantId: '00000000-0000-4000-8000-000000000000' },
    { targetParticipantId: '00000000-0000-4000-8000-000000000000' },
    { sessionId: '00000000-0000-4000-8000-000000000000' },
    { ownerId: '00000000-0000-4000-8000-000000000000' },
    { target: 'canonical' },
    { workspace: 'teacher' },
  ]

  for (const smuggle of smuggles) {
    const field = Object.keys(smuggle)[0]!

    test(`\`${field}\` in an action body is rejected, not ignored`, async () => {
      const [target] = room.sharedCellIds as [string]
      const before = await readOwnDoc(room.server.url, room.sessionId, room.teacher.token)

      const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
        method: 'POST',
        token: room.alice.token,
        body: {
          action: { type: 'cell/edit', id: target, code: 'smuggled\n' },
          ...smuggle,
        },
      })

      expect(result.status, JSON.stringify(result.body)).toBe(400)
      expect(result.body.error).toBe('INVALID_REQUEST')

      const after = await readOwnDoc(room.server.url, room.sessionId, room.teacher.token)
      expect(after).toEqual(before)
    })

    test(`\`${field}\` inside the action itself is rejected`, async () => {
      const [target] = room.sharedCellIds as [string]

      const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
        method: 'POST',
        token: room.alice.token,
        body: {
          action: { type: 'cell/edit', id: target, code: 'smuggled\n', ...smuggle },
        },
      })

      expect(result.status, JSON.stringify(result.body)).toBe(400)
    })
  }

  test('`role` in a create body is rejected', async () => {
    const result = await api(room.server.url, '/api/sessions', {
      method: 'POST',
      body: { displayName: 'Sneaky', language: 'python', role: 'teacher' },
    })
    expect(result.status).toBe(400)
  })

  test('`role` in a join body is rejected', async () => {
    const result = await api(room.server.url, '/api/sessions/join', {
      method: 'POST',
      body: { joinCode: room.joinCode, displayName: 'Sneaky', role: 'teacher' },
    })
    expect(result.status).toBe(400)
  })

  /**
   * The most direct attempt: join normally, then claim ownership. There is no
   * field for it, but the test asserts the OUTCOME rather than the parse — a
   * joiner is a student, and the session's owner did not change.
   */
  test('joining cannot make anyone the owner', async () => {
    const joined = await api<{ session: { role: string } }>(
      room.server.url,
      '/api/sessions/join',
      {
        method: 'POST',
        body: { joinCode: room.joinCode, displayName: 'Mallory' },
      },
    )

    expect(joined.status).toBe(201)
    expect(joined.body.session.role).toBe('student')

    const roster = await api<{ participants: { role: string }[] }>(
      room.server.url,
      `/api/sessions/${room.sessionId}/participants`,
      { token: room.teacher.token },
    )
    expect(roster.body.participants.filter((p) => p.role === 'teacher')).toHaveLength(1)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Document integrity
 * ────────────────────────────────────────────────────────────────────────── */

describe('document invariants', () => {
  test('inserting a duplicate cell id is refused', async () => {
    const [existing] = room.sharedCellIds as [string]

    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: {
        action: { type: 'cell/insert', cell: { id: existing, code: 'x' }, afterId: null },
      },
    })

    expect(result.status).toBe(409)
    expect(result.body.error).toBe('DUPLICATE_CELL_ID')
  })

  test('acting on a cell that does not exist is refused, not silently ignored', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: { action: { type: 'cell/edit', id: randomUUID(), code: 'x' } },
    })

    expect(result.status).toBe(409)
    expect(result.body.error).toBe('UNKNOWN_CELL')
  })

  test('a cell id that is not a uuid is refused', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: { action: { type: 'cell/edit', id: '../../etc/passwd', code: 'x' } },
    })

    expect(result.status).toBe(400)
  })

  test('an unknown action type is refused', async () => {
    const result = await api(room.server.url, `/api/sessions/${room.sessionId}/actions`, {
      method: 'POST',
      token: room.alice.token,
      body: { action: { type: 'session/delete', id: room.sessionId } },
    })

    expect(result.status).toBe(400)
  })
})
