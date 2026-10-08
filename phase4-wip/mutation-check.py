import sys; sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import subprocess, shutil, sys, os
os.chdir(sys.argv[1])
mutations = [
 ("M1 control-token refusal removed", "src/tutor/prompt.ts",
  [("return CONTROL_TOKEN_STRINGS.some((token) => lower.includes(token))",
    "return CONTROL_TOKEN_STRINGS.some((token) => lower.includes(token)) && false")],
  "test/tutor-socket.test.ts -t \"control tokens\""),
 ("M2 fan-out widened to the whole session", "src/realtime/index.ts",
  [("io.to(participantRoom(event.participantId)).emit('tutor:update', event.update)",
    "io.to(sessionRoom(event.sessionId)).emit('tutor:update', event.update)")],
  "test/tutor-socket.test.ts -t \"reach Bob only\""),
 ("M3 regeneration unbounded (5)", "src/tutor/service.ts",
  [("if (attempt >= TUTOR_MAX_REGENERATIONS) break", "if (attempt >= 5) break")],
  "test/tutor-socket.test.ts -t \"regenerated ONCE\""),
 ("M4 reservation moved after the await", "src/tutor/service.ts",
  [("  outstanding.set(lane, { askId: request.askId, cellId: request.cellId })\n\n  const refuse", "\n  const refuse"),
   ("  const snapshot = await sessionSnapshot(sessionId, participantId)\n  if (!snapshot) return refuse('SESSION_GONE')",
    "  const snapshot = await sessionSnapshot(sessionId, participantId)\n  outstanding.set(lane, { askId: request.askId, cellId: request.cellId })\n  if (!snapshot) return refuse('SESSION_GONE')")],
  "test/tutor-socket.test.ts -t \"same instant\""),
 ("M5 thinking field forwarded", "src/tutor/ollama.ts",
  [("return { content, promptTokens, replyTokens, durationMs: Date.now() - started }",
    "return { content: content + String((message as {thinking?: string}).thinking ?? ''), promptTokens, replyTokens, durationMs: Date.now() - started }")],
  "test/tutor-socket.test.ts -t \"allowlisted fields\""),
 ("M6 byte budget removed", "src/tutor/prompt.ts",
  [("if (promptBytes(messages) > MAX_TUTOR_PROMPT_BYTES) return { ok: false, reason: 'TOO_LONG' }", "")],
  "test/tutor-prompt.test.ts -t \"byte budget is refused\""),
 ("M7 digest pin not checked", "src/tutor/ollama.ts",
  [("if (entry.digest !== TUTOR_MODEL_DIGEST) {", "if (false) {")],
  "test/tutor-socket.test.ts -t \"pinned digest\""),
]
for name, path, edits, target in mutations:
    src = open(path, encoding="utf-8").read()
    mutated = src
    for a, b in edits:
        assert a in mutated, (name, a[:50])
        mutated = mutated.replace(a, b, 1)
    shutil.copy(path, path + ".bak")
    open(path, "w", encoding="utf-8").write(mutated)
    try:
        r = subprocess.run("npx vitest run " + target, shell=True, capture_output=True,
                           encoding="utf-8", errors="replace", timeout=180, stdin=subprocess.DEVNULL)
        out = (r.stdout or "") + (r.stderr or "")
        line = [l for l in out.splitlines() if "Tests " in l]
        print(f"{name}: exit={r.returncode} -> {line[-1].strip() if line else '?'}", flush=True)
    finally:
        shutil.move(path + ".bak", path)
