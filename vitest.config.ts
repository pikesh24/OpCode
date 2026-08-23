import path from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * Separate from vite.config.ts on purpose. The browser suite starts a REAL dev
 * server from vite.config.ts as part of the test; if Vitest also loaded that
 * config for its own transform pipeline, the app's plugins and Monaco's
 * optimizeDeps exclusion would be applied to the Node-side test files too,
 * where they mean nothing.
 */
export default defineConfig({
  /**
   * The same flag vite.config.ts defines, because this config deliberately does
   * not extend it.
   *
   * Without this the identifier is UNDEFINED at runtime rather than falsy, so
   * `realtime-listeners.test.ts` — which imports the app's socket client —
   * throws a ReferenceError instead of skipping the dev block. Set true so the
   * dev path is the one under test; the `typeof window` guard inside it is what
   * keeps it inert in Node.
   */
  define: {
    __OPCODE_DEVTOOLS__: 'true',
  },

  /**
   * The `@` alias has to be repeated here for the same reason: this config
   * deliberately does not extend vite.config.ts, so it does not inherit the
   * alias either. Unit tests that import application modules by their real
   * specifiers would otherwise fail to resolve — and the point of testing the
   * reducer is to test the module the app actually loads, not a copy.
   */
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    /**
     * A cold dev-server boot plus a headless Chrome launch plus Monaco's
     * unbundled module graph is comfortably slower than any default.
     */
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // One browser and one dev server at a time.
    fileParallelism: false,
    maxWorkers: 1,
    globalSetup: ['./test/globalSetup.ts'],
  },
})
