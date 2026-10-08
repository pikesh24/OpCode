import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    /**
     * Real execution jobs are slow by construction — the timeout case has to
     * actually burn its 5s budget before Piston kills it, and a cold runtime
     * adds container start-up on top.
     */
    testTimeout: 60_000,
    hookTimeout: 60_000,
    /**
     * One process, no parallel files. Two reasons, both about shared state
     * outside this repo: Piston is a single container with a finite worker
     * pool, and `executeRateLimit` allows 20 executions per minute per process.
     * Files running concurrently would queue on the former and race the latter,
     * producing failures that look like bugs and are not.
     */
    fileParallelism: false,
    maxWorkers: 1,
    /**
     * The tutor's model server, pointed at the fake in `helpers/fakeOllama.ts`
     * for EVERY file — so no test can reach the real Ollama by accident, and a
     * suite run never loads a 4 GB model or depends on one being installed. It
     * wins over `server/.env` because dotenv never overrides a variable that
     * is already set.
     */
    env: {
      OLLAMA_URL: 'http://127.0.0.1:11435',
    },
    /**
     * The preflight banner runs here rather than inside a test file because
     * Vitest swallows console output written during collection — which left a
     * skipped run reporting "11 skipped" and no reason why. globalSetup runs in
     * the main process, so its output always reaches the terminal.
     */
    globalSetup: ['./test/globalSetup.ts'],
  },
})
