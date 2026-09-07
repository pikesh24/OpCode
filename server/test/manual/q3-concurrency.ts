/**
 * Q3 — AGGREGATE CONCURRENCY, MEASURED.
 *
 * The oldest outstanding item in `security.md`: every limit in that document
 * has been verified against one job at a time, and the ceiling under T2 is
 * arithmetic rather than a measurement. This script is what turns it into one.
 *
 * NOT a vitest file, deliberately — `vitest.config.ts` collects
 * `test/**\/*.test.ts` and this is not one. It runs real jobs against real
 * Piston and takes tens of seconds; that belongs in a hand-run measurement,
 * not in the suite that gates every commit.
 *
 *   npx tsx test/manual/q3-concurrency.ts
 *
 * It boots the real app in-process and drives real socket clients, so nothing
 * about the queue, the transport or the runner is stubbed. The only thing not
 * exercised is a network between the clients and the server.
 */
import { createApp } from '../../src/app.js'
import { config } from '../../src/config.js'
import { jobStats } from '../../src/execution/jobs.js'
import { createSession, joinSession } from '../../src/session/service.js'
import { listen } from '../helpers/server.js'
import { io as connect, type Socket } from 'socket.io-client'
import { randomUUID } from 'node:crypto'

/**
 * The program each student runs.
 *
 * LANGUAGE decides what this measures. Python exercises the QUEUE — eight
 * concurrent interpreters at ~128 MB. C++ exercises the ceiling T2's arithmetic
 * is actually about, because the binding resource there is COMPILE memory at
 * 256 MB a job, which is the number that turns a cap of 8 into ~2 GB against a
 * 4 GB VM. Measuring only Python would leave the expensive case unmeasured.
 */
const LANGUAGE = (process.env.LANGUAGE ?? 'python') as 'python' | 'cpp'

/** Programs are built by joining lines, so no source file here contains one. */
const NL = String.fromCharCode(10)

const PROGRAMS = {
  // A second of sleep, so jobs genuinely overlap and concurrency is observable.
  python: ['import time', 'time.sleep(1)', 'print("done")'].join(NL),
  // Templates and STL headers force real work out of the compiler, rather than
  // measuring how fast g++ can reject an empty file.
  cpp: [
    '#include <iostream>',
    '#include <vector>',
    '#include <map>',
    '#include <string>',
    '#include <algorithm>',
    'template<int N> struct F { static const long long v = N * F<N-1>::v; };',
    'template<> struct F<0> { static const long long v = 1; };',
    'int main() {',
    '  std::map<std::string, std::vector<int>> m;',
    '  for (int i = 0; i < 3000; i++) m["k" + std::to_string(i % 50)].push_back(i);',
    '  for (auto& kv : m) std::sort(kv.second.begin(), kv.second.end());',
    '  std::cout << F<20>::v << " " << m.size() << std::endl;',
    '}',
  ].join(NL),
} as const

const CODE: string = PROGRAMS[LANGUAGE]

interface Sample { at: number; running: number; waiting: number }

async function main(): Promise<void> {
  const STUDENTS = Number(process.env.STUDENTS ?? 30)
  const server = await listen(createApp(), { realtime: true })

  const created = await createSession({ displayName: 'Teacher', language: LANGUAGE })
  const sessionId = created.session.id

  const actors: { token: string; id: string }[] = []
  for (let i = 0; i < STUDENTS; i += 1) {
    const joined = await joinSession({
      joinCode: created.session.joinCode,
      displayName: `Student ${i}`,
    })
    if (!joined.ok) throw new Error(`join ${i} failed: ${joined.detail}`)
    actors.push({ token: joined.token, id: joined.participant.id })
  }

  const sockets: Socket[] = []
  await Promise.all(
    actors.map(
      (a) =>
        new Promise<void>((res, rej) => {
          const s = connect(server.url, {
            auth: { sessionId, token: a.token },
            reconnection: false,
            forceNew: true,
          })
          s.on('connect', () => { sockets.push(s); res() })
          s.on('connect_error', (e) => rej(e))
        }),
    ),
  )

  console.log(`\n${sockets.length} students connected. Cap is ${config.MAX_CONCURRENT_JOBS}.`)

  /**
   * Peak concurrency, sampled from the queue itself rather than inferred from
   * message timing. Inference would measure the client's view of when things
   * overlapped, which is not the same as how many jobs the host actually had
   * in flight — and the host is what T2 is about.
   */
  const samples: Sample[] = []
  const poll = setInterval(() => {
    const s = jobStats()
    samples.push({ at: Date.now(), running: s.running, waiting: s.waiting })
  }, 20)

  const submitted = new Map<string, number>()
  const startedAt = new Map<string, number>()
  const doneAt = new Map<string, number>()
  const refused: string[] = []

  const settled = new Promise<void>((resolve) => {
    let finished = 0
    sockets.forEach((s, i) => {
      const who = `s${i}`
      s.on('run:update', (u: { status: string; reason?: string }) => {
        if (u.status === 'running' && !startedAt.has(who)) startedAt.set(who, Date.now())
        if (u.status === 'done' || u.status === 'failed') {
          if (!doneAt.has(who)) {
            doneAt.set(who, Date.now())
            if (u.status === 'failed') refused.push(u.reason ?? 'failed')
            if ((finished += 1) === sockets.length) resolve()
          }
        }
      })
      s.on('action:rejected', (p: { reason: string }) => {
        refused.push(`${who}:${p.reason}`)
        if (!doneAt.has(who)) {
          doneAt.set(who, Date.now())
          if ((finished += 1) === sockets.length) resolve()
        }
      })
    })
  })

  // Everyone at once — the classroom moment this whole phase is designed for.
  const t0 = Date.now()
  sockets.forEach((s, i) => {
    submitted.set(`s${i}`, Date.now())
    s.emit('run:submit', { runId: randomUUID(), cellId: randomUUID(), code: CODE })
  })

  const guard = setTimeout(() => {
    console.log('\n!! timed out waiting for all jobs; reporting what arrived')
  }, 120_000)
  await Promise.race([settled, new Promise((r) => setTimeout(r, 120_000))])
  clearTimeout(guard)
  clearInterval(poll)

  const wall = Date.now() - t0
  const waits = [...startedAt.entries()]
    .map(([who, at]) => at - (submitted.get(who) ?? t0))
    .sort((a, b) => a - b)
  const peak = Math.max(...samples.map((s) => s.running), 0)
  const peakWaiting = Math.max(...samples.map((s) => s.waiting), 0)
  const pct = (p: number) => waits[Math.min(waits.length - 1, Math.floor(waits.length * p))] ?? 0

  console.log(`
─────────────────────────────────────────────
 Q3 — ${sockets.length} students x 1 ${LANGUAGE} job, submitted simultaneously
─────────────────────────────────────────────
 served (reached 'running')   ${startedAt.size} / ${sockets.length}
 reached a terminal state     ${doneAt.size} / ${sockets.length}
 refused / failed             ${refused.length}${refused.length ? '  [' + [...new Set(refused)].map((r) => r + ' x' + refused.filter((x) => x === r).length).join(', ') + ']' : ''}

 PEAK CONCURRENT JOBS         ${peak}      (cap ${config.MAX_CONCURRENT_JOBS})
 peak waiting in queue        ${peakWaiting}

 wait to start   min          ${waits[0] ?? 0} ms
                 median       ${pct(0.5)} ms
                 p90          ${pct(0.9)} ms
                 max          ${waits[waits.length - 1] ?? 0} ms

 total wall time              ${wall} ms
 predicted waves              ${Math.ceil(sockets.length / config.MAX_CONCURRENT_JOBS)} x ~1s job
 queue empty at end           running=${jobStats().running} waiting=${jobStats().waiting} lanes=${jobStats().lanes}
─────────────────────────────────────────────
`)

  for (const s of sockets) s.close()
  await server.close()
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
