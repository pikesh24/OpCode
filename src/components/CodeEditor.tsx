import { useCallback, useRef, useState } from 'react'
import Editor, { type OnMount } from '@monaco-editor/react'
import type { editor } from 'monaco-editor'

import { LANGUAGES } from '@/lib/languages'
import { OPCODE_MONACO_THEME } from '@/lib/monaco-theme'
import type { LanguageId } from '@/types'

const MIN_HEIGHT = 76
/** Past this a cell scrolls internally, so one long cell can't own the page. */
const MAX_HEIGHT = 620

interface CodeEditorProps {
  /** Gives this editor its own Monaco model — see `path` below. */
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
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)

  // Notebook cells size to their content instead of scrolling in a fixed box.
  const handleMount = useCallback<OnMount>((editorInstance) => {
    editorRef.current = editorInstance
    const measure = () => {
      const content = editorInstance.getContentHeight()
      setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, content + 2)))
    }
    editorInstance.onDidContentSizeChange(measure)
    measure()
  }, [])

  const handleChange = useCallback(
    (next: string | undefined) => onChange(next ?? ''),
    [onChange],
  )

  return (
    <div className="bg-editor-bg" style={{ height }}>
      <Editor
        /**
         * REQUIRED, one per cell. @monaco-editor/react resolves its model via
         * `monaco.editor.getModel(Uri.parse(path ?? ''))`, so omitting `path`
         * makes every cell in the notebook share a single model at URI "" —
         * and its unmount path disposes that model, taking every other cell's
         * editor down with it. A unique URI per cell gives each its own model,
         * undo stack and view state.
         */
        path={`inmemory://cell/${cellId}`}
        language={meta.monacoId}
        theme={OPCODE_MONACO_THEME}
        value={value}
        onChange={handleChange}
        onMount={handleMount}
        height={height}
        loading={
          <span className="font-mono text-xs text-ink-600">loading editor…</span>
        }
        options={{
          fontFamily: "'JetBrains Mono', ui-monospace, monospace",
          fontSize: 13,
          lineHeight: 1.65,
          fontLigatures: true,
          tabSize: meta.tabSize,
          insertSpaces: true,
          minimap: { enabled: false },
          // Content height drives the container, so Monaco must never add
          // phantom space of its own.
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
            // Without this every cell swallows page scroll as the pointer
            // crosses it, which makes a long notebook unnavigable.
            alwaysConsumeMouseWheel: false,
          },
        }}
      />
    </div>
  )
}
