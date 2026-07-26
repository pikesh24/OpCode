import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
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
})
