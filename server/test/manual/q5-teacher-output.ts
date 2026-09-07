/**
 * Q5 — CAN A TEACHER READ A STUDENT'S OUTPUT?
 *
 * The answer is meant to be no, and this is the executed version of that claim.
 * `job-routing.test.ts` asserts it in the suite; what security.md records as
 * missing is an attack actually run against a live system, which is what this
 * is.
 *
 *   npx tsx test/manual/q5-teacher-output.ts
 *
 * ── Why the second half matters more than the first ────────────────────────
 * An absence on its own is weak evidence — a teacher who received nothing
 * because the fixture was broken looks identical to a teacher correctly denied.
 * So this also proves the teacher CAN read the student's CODE, over the
 * owner-gated route that has existed since Phase 3a. Code yes, output no, from
 * one authenticated identity in one run: that is the product decision made
 * visible rather than a routing table asserted about.
 */
import { randomUUID } from 'node:crypto'
import { io as connect, type Socket } from 'socket.io-client'

import { createApp } from '../../src/app.js'
import { applyAction, createSession, joinSession } from '../../src/session/service.js'
import { listen } from '../helpers/server.js'

const NL = String.fromCharCode(10)

async function main(): Promise<void> {
  const server = await listen(createApp(), { realtime: true })

  const teacher = await createSession({ displayName: 'Teacher', language: 'python' })
  const cellId = randomUUID()
  const seeded = await applyAction(teacher.session.id, teacher.participant.id, {
    type: 'cell/insert',
    cell: { id: cellId, code: '# canonical' + NL },
    afterId: null,
  })
  if (!seeded.ok) throw new Error('seed failed: ' + seeded.reason)

  const bob = await joinSession({
    joinCode: teacher.session.joinCode,
    displayName: 'Bob',
  })
  if (!bob.ok) throw new Error('join failed: ' + bob.detail)

  const open = (token: string) =>
    new Promise<Socket>((res, rej) => {
      const s = connect(server.url, {
        auth: { sessionId: teacher.session.id, token },
        reconnection: false,
        forceNew: true,
      })
      s.on('connect', () => res(s))
      s.on('connect_error', rej)
    })

  const teacherSocket = await open(teacher.token)
  const bobSocket = await open(bob.token)

  /** Records EVERYTHING, for S14's reason: you cannot prove the absence of an
   *  event you did not think to listen for. */
  const teacherSaw: { event: string; payload: unknown }[] = []
  teacherSocket.onAny((event: string, payload: unknown) => {
    teacherSaw.push({ event, payload })
  })

  const marker = 'MARKER-BOB-' + randomUUID().slice(0, 8)
  const secretCode = ['print("' + marker + '")'].join(NL)

  // Bob writes the code into his fork, so the teacher's read route has
  // something to find — and so the code and the output carry the same marker.
  const wrote = await applyAction(teacher.session.id, bob.participant.id, {
    type: 'cell/edit',
    id: cellId,
    code: secretCode,
  })
  if (!wrote.ok) throw new Error('bob edit failed: ' + wrote.reason)

  const runId = randomUUID()
  const done = new Promise<{ status: string; result?: { stdout?: string } }>(
    (res, rej) => {
      const t = setTimeout(() => rej(new Error('no terminal update in 30s')), 30_000)
      bobSocket.on('run:update', (u: { runId: string; status: string }) => {
        if (u.runId !== runId) return
        if (u.status === 'done' || u.status === 'failed') { clearTimeout(t); res(u) }
      })
    },
  )
  bobSocket.emit('run:submit', { runId, cellId, code: secretCode })
  const terminal = await done
  await new Promise((r) => setTimeout(r, 1_500))

  // The teacher's owner-gated read of Bob's workspace — Phase 3a's route.
  const read = await fetch(
    `${server.url}/api/sessions/${teacher.session.id}/participants/${bob.participant.id}/workspace`,
    { headers: { Authorization: `Bearer ${teacher.token}` } },
  )
  const readBody = read.ok ? JSON.stringify(await read.json()) : ''

  const serialised = JSON.stringify(teacherSaw)
  const outputLeaked = serialised.includes(marker)
  const runUpdates = teacherSaw.filter((e) => e.event === 'run:update').length
  const codeVisible = readBody.includes(marker)

  console.log(`
─────────────────────────────────────────────
 Q5 — can a teacher read a student's output?
─────────────────────────────────────────────
 Bob's run really happened     ${terminal.status === 'done' ? 'yes' : 'NO — result below is worthless'}
 Bob's own stdout              ${JSON.stringify(terminal.result?.stdout ?? '')}

 teacher events received       ${teacherSaw.length}  [${[...new Set(teacherSaw.map((e) => e.event))].join(', ') || 'none'}]
 teacher run:update count      ${runUpdates}                      <- must be 0
 marker in teacher's traffic   ${outputLeaked}                  <- must be false

 teacher CAN read Bob's code   ${codeVisible} (HTTP ${read.status})   <- must be true
─────────────────────────────────────────────
 ${terminal.status === 'done' && runUpdates === 0 && !outputLeaked && codeVisible
    ? 'PASS — code readable, output not. The asymmetry is real.'
    : 'INVESTIGATE — see fields above'}
`)

  teacherSocket.close()
  bobSocket.close()
  await server.close()
}

main().catch((e) => { console.error(e); process.exit(1) })
