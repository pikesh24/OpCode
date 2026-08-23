import { useEffect, useRef, useState } from 'react'
import * as monaco from 'monaco-editor/editor'
import type { editor } from 'monaco-editor'

import { LANGUAGES } from '@/lib/languages'
import { OPCODE_MONACO_THEME } from '@/lib/monaco-theme'
import type { LanguageId } from '@/types'

const MIN_HEIGHT = 76
/** Past this a cell scrolls internally, so one long cell can't own the page. */
const MAX_HEIGHT = 620

/**
 * Monaco is driven directly rather than through @monaco-editor/react.
 *
 * That wrapper cannot survive an effect cleanup followed by a new setup on the
 * same component instance. Its cleanup disposes the editor but leaves both its
 * `editorRef` and its "already created" guard set, so the setup that follows
 * declines to build a new editor while its other effects keep calling
 * `setModel` on the disposed one — which throws "InstantiationService has been
 * disposed" and takes the whole notebook down.
 *
 * Cleanup-then-setup on a live instance is exactly what StrictMode forces, and
 * it is also what React does to a cell that gets reordered. So the wrapper was
 * not merely dev-noisy; it was one dependency away from breaking a real user
 * action. Owning `monaco.editor.create` ourselves makes create and dispose
 * strictly symmetric — every object built in the effect below is destroyed in
 * its cleanup and every ref is nulled — so the cycle is safe by construction.
 *
 * It also drops the loader entirely: that wrapper existed largely to fetch
 * Monaco from a CDN asynchronously, and we bundle it (see monaco-setup.ts), so
 * there is nothing to wait for and no loading state to render.
 */
const EDITOR_OPTIONS = {
  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
  fontSize: 13,
  lineHeight: 1.65,
  fontLigatures: true,
  insertSpaces: true,
  minimap: { enabled: false },
  // Content height drives the container, so Monaco must never add phantom
  // space of its own.
  scrollBeyondLastLine: false,
  padding: { top: 10, bottom: 10 },
  lineNumbersMinChars: 3,
  lineDecorationsWidth: 8,
  glyphMargin: false,
  folding: false,
  renderLineHighlight: 'none',
  overviewRulerLanes: 0,
  overviewRulerBorder: false,
  hideCursorInOverviewRuler: true,
  // Bracket-pair rainbow would smuggle in six colours we didn't choose.
  bracketPairColorization: { enabled: false },
  guides: { indentation: true, highlightActiveIndentation: false },
  stickyScroll: { enabled: false },
  automaticLayout: true,
  wordWrap: 'off',
  scrollbar: {
    vertical: 'auto',
    horizontal: 'auto',
    verticalScrollbarSize: 8,
    horizontalScrollbarSize: 8,
    // Without this every cell swallows page scroll as the pointer crosses it,
    // which makes a long notebook unnavigable.
    alwaysConsumeMouseWheel: false,
  },
} satisfies editor.IStandaloneEditorConstructionOptions

interface CodeEditorProps {
  /** Gives this editor its own Monaco model — see the URI below. */
  cellId: string
  value: string
  language: LanguageId
  onChange: (code: string) => void
}

export function CodeEditor({
  cellId,
  value,
  language,
  onChange,
}: CodeEditorProps) {
  const meta = LANGUAGES[language]
  const [height, setHeight] = useState(MIN_HEIGHT)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)

  /**
   * True while this component is writing into the model itself, so the change
   * it causes is not reported back up as a user edit. See the guard in
   * `onDidChangeModelContent`.
   */
  const applyingRemote = useRef(false)

  // The create effect must not re-run when the value, the handler or the
  // language changes — rebuilding the editor on a keystroke would be absurd —
  // but it does need their latest values when it *does* run. Mirroring them
  // into refs from an effect (never during render) is what buys that.
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const metaRef = useRef(meta)
  useEffect(() => {
    valueRef.current = value
    onChangeRef.current = onChange
    metaRef.current = meta
  })

  useEffect(() => {
    const container = containerRef.current
    if (container === null) return

    // One model per cell, at its own URI. Sharing a model across cells means
    // one cell's disposal takes every other cell's editor with it.
    const uri = monaco.Uri.parse(`inmemory://cell/${cellId}`)
    // Defensive: a model left at this URI could only be a stale one this
    // effect's own cleanup failed to remove, and reusing it would show the
    // wrong text.
    monaco.editor.getModel(uri)?.dispose()

    const model = monaco.editor.createModel(
      valueRef.current,
      metaRef.current.monacoId,
      uri,
    )
    model.updateOptions({
      tabSize: metaRef.current.tabSize,
      insertSpaces: true,
    })

    const instance = monaco.editor.create(container, {
      ...EDITOR_OPTIONS,
      model,
      theme: OPCODE_MONACO_THEME,
    })
    editorRef.current = instance

    // Notebook cells size to their content instead of scrolling in a fixed box.
    const measure = () => {
      const content = instance.getContentHeight()
      setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, content + 2)))
    }
    const sizeSub = instance.onDidContentSizeChange(measure)
    const changeSub = instance.onDidChangeModelContent(() => {
      /**
       * Ignore changes THIS COMPONENT made.
       *
       * `onDidChangeModelContent` does not distinguish a keystroke from a
       * programmatic `setValue`, so without this guard the sync effect below
       * feeds itself: a remote change arrives, the effect pushes it into the
       * model, the model reports a change, and the component reports it back up
       * as if the user had typed it — sending the server text the server just
       * sent us.
       *
       * It self-limits after one round trip, because the echoed text matches
       * and the effect's own `getValue() !== value` guard then declines to push
       * again. So it never looked like a loop; it looked like every remote
       * change costing one extra write. It was found by watching a second
       * participant's socket, where ONE teacher edit arrived as two revisions
       * carrying byte-identical text.
       *
       * The consequence worth naming is not the wasted write. It is two tabs:
       * the second tab applies the first tab's edit and writes it straight back
       * as its own, so a person typing in one tab can have their newer text
       * overwritten by the other tab's echo of the older text.
       */
      if (applyingRemote.current) return
      onChangeRef.current(instance.getValue())
    })
    measure()

    // The symmetry that makes this StrictMode-safe: everything above is undone
    // here, refs included, so the next setup starts from nothing. Editor before
    // model — the editor still holds the model until it is disposed.
    return () => {
      changeSub.dispose()
      sizeSub.dispose()
      instance.dispose()
      model.dispose()
      editorRef.current = null
    }
  }, [cellId])

  // External changes only — a revert, or a teacher update in phase 3. The
  // guard is what keeps this from fighting the user: during typing the value
  // coming back down already equals what the editor holds, so this is a no-op
  // and the cursor is left alone.
  useEffect(() => {
    const instance = editorRef.current
    if (instance !== null && instance.getValue() !== value) {
      // Flagged across the call, not around a promise: Monaco emits the content
      // change synchronously from inside `setValue`, so the guard is down again
      // before any keystroke could be missed. `finally` so a throw cannot leave
      // the editor permanently deaf to the user.
      applyingRemote.current = true
      try {
        instance.setValue(value)
      } finally {
        applyingRemote.current = false
      }
    }
  }, [value])

  // Language is a session-wide property, so it changes under a live editor
  // rather than at construction.
  useEffect(() => {
    const model = editorRef.current?.getModel()
    if (!model) return
    monaco.editor.setModelLanguage(model, meta.monacoId)
    model.updateOptions({ tabSize: meta.tabSize, insertSpaces: true })
  }, [meta.monacoId, meta.tabSize])

  return (
    <div className="bg-editor-bg" style={{ height }}>
      <div ref={containerRef} className="h-full" />
    </div>
  )
}
