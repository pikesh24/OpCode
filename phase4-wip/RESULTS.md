# Phase 4 — results so far (2026-10-08, stopped mid-build)

Not committed. Everything here is evidence gathered while building the tutor
pipeline; it moves into `security.md` only after the hand attacks are run.

## 1. Step 0 — model speed (gemma3:4b, CPU, Piston running)

| Conditions | Median reply |
|---|---|
| Default 4 threads, ~900-char cell (first run) | 30.7 s |
| Default 4 threads, ~3,800-char cell | 74.4 s |
| 4 threads, ~900-char cell (later) | 17.2 s |
| 6 threads, ~900-char | 15.5 s |
| 8 threads, ~900-char | 13.9 s |
| 12 threads, ~900-char | 20.1 s (reply writing ~45% slower) |
| 14 threads | hung: no reply in 10 minutes |
| 1,500-char cap, 8 vs 4 threads, alternated 3 rounds | 17.2 s vs 21 s, every round |

qwen3:8b: 44.6 s / 121.6 s; loaded only by paging memory out. Rejected.
Script: `step0-bench.py <model> <label> <threads|-> <runs>` (`BENCH_SIZES=cap` etc.).

## 2. Findings made while building (not yet in security.md)

1. **Typed control-token text becomes the real control token.** Through Ollama
   0.24, `" <end_of_turn>"` cost 2 prompt tokens; `" <end_of_turnX>"` cost 8.
   Same for `<start_of_turn>`, `<bos>`, `<eos>`. So a student can forge a turn
   boundary by typing it. Token-level separation is NOT available via Ollama;
   these strings are refused at the edge (`prompt.ts`). Probe:
   `control-token-probe.py`.
2. **The model's exact special-token set** (read from its tokenizer, types 3/4):
   `<pad> <eos> <bos> <start_of_turn> <end_of_turn> <image_soft_token>` (+`<unk>`).
   `<start_of_image>` is ordinary text. `tutor-prompt.test.ts` re-reads this from
   the live model and passed. Raw list: `gemma3_special.json`.
3. **gemma3's chat template has no system role.** Ollama renders the "system"
   message as a `<start_of_turn>user` turn. Rules and student text are the same
   role, separated only by turn markers.
4. **Character caps don't bound tokens.** Four-byte characters within the caps
   could overflow the 4,096 window, and Ollama would silently cut the front,
   where the rules are. Fixed by a byte budget on the whole prompt
   (`MAX_TUTOR_PROMPT_BYTES`): every token covers ≥1 byte, so this is a proof,
   not an estimate. Test passes, and fails with the budget removed.
5. **The check's first version under-counted code** (`if not xs:` was treated
   as a lone word after whitespace stripping). Caught by `tutor-check.test.ts`
   before it shipped.
6. **Admission control with regeneration**: sized from worst reply (30 s) ×
   (1 + 1 regeneration) = 60 s per ask vs a 60 s ceiling → at most ONE ask
   ahead of you. Stricter than "~30 s" alone; the user should confirm.

## 3. Mutation check — each guard removed, its test must go red

All 7 went red, and all were restored (verified by grep and by the suite going
green again). Script: `mutation-check.py <server dir>`.

| Guard removed | Result |
|---|---|
| M1 control-token refusal | test failed ✅ |
| M2 tutor fan-out widened to the whole session | test failed ✅ |
| M3 regeneration unbounded (5) | test failed ✅ |
| M4 outstanding-ask reservation moved after the await | test failed ✅ |
| M5 `thinking` field forwarded to the student | test failed ✅ |
| M6 prompt byte budget | test failed ✅ |
| M7 digest pin not checked | test failed ✅ |

## 4. Test counts at the stopping point

- Server: **22 files, 308 passed, 1 skipped** (was 231). New: `tutor-check`,
  `tutor-prompt` (incl. live tokenizer tripwire), `tutor-capacity`,
  `tutor-socket` (26 tests against a fake Ollama on 127.0.0.1:11435).
- Client: typecheck clean; `tutor-render.test.ts` 5/5; `tutor-panel.test.ts`
  (browser) 2/2 real tests passed (2 preflight-only skipped).

## 5. OPEN: one existing browser test failed, cause not yet established

`student-sync.test.ts` → "exhausting the resync budget does not start a retry
loop" failed **at line 368** (`stale()` expected false, got true) in two runs
with the Phase 4 code. The flood property itself (lines 358–360) HELD.

A control run against the original code (all changes stashed) was
**inconclusive**: the whole suite skipped because setup timed out waiting for
the teacher pane. That setup failure has not been explained.

Environment notes for running browser suites:
- `server/.env` has `CLIENT_ORIGIN=http://192.168.1.5:5173` and `.env.local`
  has a LAN `VITE_API_URL`, both left over from the LAN test. They make every
  browser suite time out on localhost. Override per run (files untouched):
  - API: `CLIENT_ORIGIN=http://localhost:5173 npx tsx src/index.ts` (in `server/`)
  - Tests: `VITE_API_URL=http://localhost:4000 CLIENT_ORIGIN=http://localhost:5173 npx vitest run test/<file>`
