import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  /**
   * Development-only affordances, keyed on COMMAND rather than mode.
   *
   * `command` is `'serve'` for the dev server and `'build'` for a build, with
   * no environment input at all. `import.meta.env.DEV` — the obvious choice —
   * is derived from NODE_ENV, so a build run with NODE_ENV unset or set to
   * `test` keeps it true and ships the dev block, while nothing in the source
   * looks wrong. That is not hypothetical: it is how `no-dev-globals.test.ts`
   * first failed, against a bundle that genuinely contained the handle.
   */
  define: {
    __OPCODE_DEVTOOLS__: JSON.stringify(command === 'serve'),
  },
  /**
   * Env files are read from beside this config, not from the working
   * directory. Vite's default `envDir` is `root`, which defaults to `cwd`, so a
   * dev server launched from anywhere else found no `.env.local` and every API
   * call fell back to `http://localhost:4000` — correct on this machine, and
   * wrong on every other laptop on the LAN.
   */
  envDir: import.meta.dirname,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  optimizeDeps: {
    /**
     * Monaco must NOT be pre-bundled. The dep optimizer emits one chunk per
     * bare specifier, so importing `monaco-editor/editor` alongside
     * `monaco-editor/features/register.all` produced two independent bundles,
     * each with its own copy of Monaco's internal service and language
     * registries — contributions registered into one copy, the editor reading
     * the other. Serving Monaco's raw ESM keeps it a single module graph, so
     * its singletons stay singular. (Production was unaffected: Rollup builds
     * one deduped graph.)
     */
    exclude: ['monaco-editor'],
  },
}))
