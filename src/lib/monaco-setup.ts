/**
 * Monaco is bundled from node_modules rather than fetched from a CDN.
 *
 * Two reasons: classroom networks are unreliable and a teacher losing the
 * editor mid-lesson is unacceptable; and it keeps the app free of third-party
 * runtime origins. Only the five session languages are registered, so the
 * grammars for the other ~80 never enter the bundle.
 */
import * as monaco from 'monaco-editor/editor'

// Core editor behaviour (find, folding, bracket matching, context menu, …)
import 'monaco-editor/features/register.all'

// Session languages only. cpp/register registers BOTH `c` and `cpp`.
import 'monaco-editor/languages/definitions/python/register'
import 'monaco-editor/languages/definitions/cpp/register'
import 'monaco-editor/languages/definitions/java/register'
import 'monaco-editor/languages/definitions/javascript/register'

import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

import { OPCODE_MONACO_THEME, opcodeMonacoTheme } from './monaco-theme'

declare global {
  interface Window {
    MonacoEnvironment?: {
      getWorker: (workerId: string, label: string) => Worker
    }
  }
}

let started = false

/** Idempotent — safe to call from module scope and under React StrictMode. */
export function setupMonaco() {
  if (started) return
  started = true

  self.MonacoEnvironment = { getWorker: () => new EditorWorker() }

  monaco.editor.defineTheme(OPCODE_MONACO_THEME, opcodeMonacoTheme)
}
