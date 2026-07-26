import type * as monaco from 'monaco-editor'

export const OPCODE_MONACO_THEME = 'opcode-dark'

/**
 * Hex mirror of the CSS custom properties in src/index.css.
 * Monaco's theme API only accepts hex, so these two must be changed together.
 */
const P = {
  ink950: '0a0f14',
  ink925: '0d1319',
  ink850: '18222b',
  ink800: '1f2b35',
  ink750: '28363f',
  ink600: '4a5d6a',
  ink400: '7d94a3',
  ink100: 'dbe6ed',
  ink050: 'f2f7fa',
  amber300: 'ffd479',
  amber400: 'f5b955',
  cyan300: '8ce3f2',
  cyan400: '5ad1e6',
  green400: '6fd39b',
  coral400: 'ff7a6b',
  violet300: 'c9a0ff',
} as const

/**
 * Syntax roles are assigned by *meaning*, and each hue has exactly one job, so
 * the same colour means the same thing in Python, C, C++, Java and JS. Keywords
 * take the amber brand hue — that is what gives the editor its CRT character.
 */
export const opcodeMonacoTheme: monaco.editor.IStandaloneThemeData = {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: '', foreground: P.ink100 },

    { token: 'comment', foreground: P.ink600, fontStyle: 'italic' },

    { token: 'keyword', foreground: P.amber400 },
    { token: 'keyword.json', foreground: P.amber400 },
    { token: 'metatag', foreground: P.amber300 }, // C/C++ preprocessor
    { token: 'annotation', foreground: P.amber300 }, // Java @Override
    { token: 'constant', foreground: P.amber300 },

    { token: 'string', foreground: P.green400 },
    { token: 'string.escape', foreground: P.cyan300 },
    { token: 'string.invalid', foreground: P.coral400 },
    { token: 'attribute.value', foreground: P.green400 },

    { token: 'number', foreground: P.violet300 },
    { token: 'number.hex', foreground: P.violet300 },
    { token: 'number.float', foreground: P.violet300 },

    { token: 'type', foreground: P.cyan400 },
    { token: 'type.identifier', foreground: P.cyan400 },
    { token: 'tag', foreground: P.cyan400 },
    { token: 'namespace', foreground: P.cyan400 },

    { token: 'function', foreground: P.cyan300 },
    { token: 'predefined', foreground: P.cyan300 },
    { token: 'variable.predefined', foreground: P.cyan300 },
    { token: 'attribute.name', foreground: P.cyan300 },

    { token: 'identifier', foreground: P.ink100 },
    { token: 'variable', foreground: P.ink100 },

    { token: 'delimiter', foreground: P.ink400 },
    { token: 'operator', foreground: P.ink400 },

    { token: 'regexp', foreground: P.coral400 },
    { token: 'invalid', foreground: P.coral400 },
  ],
  colors: {
    'editor.background': `#${P.ink925}`,
    'editor.foreground': `#${P.ink100}`,

    // Gutter reads as chrome, not content
    'editorGutter.background': `#${P.ink925}`,
    'editorLineNumber.foreground': `#${P.ink750}`,
    'editorLineNumber.activeForeground': `#${P.amber400}`,

    'editorCursor.foreground': `#${P.amber400}`,
    // Cells are short; a full-width line highlight is noise at this size.
    'editor.lineHighlightBackground': '#00000000',
    'editor.lineHighlightBorder': '#00000000',

    'editor.selectionBackground': '#f5b95547',
    'editor.inactiveSelectionBackground': '#f5b9551f',
    'editor.selectionHighlightBackground': '#5ad1e626',
    'editor.wordHighlightBackground': '#5ad1e61f',
    'editor.wordHighlightStrongBackground': '#5ad1e62e',
    'editor.findMatchBackground': '#e09b2d59',
    'editor.findMatchHighlightBackground': '#e09b2d33',

    'editorBracketMatch.background': '#5ad1e61f',
    'editorBracketMatch.border': `#${P.cyan400}`,

    // The `bracketPairColorization: false` editor option is not enough on its
    // own — Monaco still resolves these theme colours and falls back to its
    // default rainbow (gold #FFD700 first). Pinning all six to the delimiter
    // colour keeps brackets on-palette no matter how the option is read.
    'editorBracketHighlight.foreground1': `#${P.ink400}`,
    'editorBracketHighlight.foreground2': `#${P.ink400}`,
    'editorBracketHighlight.foreground3': `#${P.ink400}`,
    'editorBracketHighlight.foreground4': `#${P.ink400}`,
    'editorBracketHighlight.foreground5': `#${P.ink400}`,
    'editorBracketHighlight.foreground6': `#${P.ink400}`,
    'editorBracketHighlight.unexpectedBracket.foreground': `#${P.coral400}`,

    'editorIndentGuide.background1': `#${P.ink800}`,
    'editorIndentGuide.activeBackground1': `#${P.ink600}`,
    'editorWhitespace.foreground': `#${P.ink800}`,
    'editorRuler.foreground': `#${P.ink800}`,

    'editorError.foreground': `#${P.coral400}`,
    'editorWarning.foreground': `#${P.amber400}`,

    // Floating UI inherits the app's popover surface
    'editorWidget.background': `#${P.ink850}`,
    'editorWidget.border': `#${P.ink750}`,
    'editorSuggestWidget.background': `#${P.ink850}`,
    'editorSuggestWidget.border': `#${P.ink750}`,
    'editorSuggestWidget.foreground': `#${P.ink100}`,
    'editorSuggestWidget.selectedBackground': `#${P.ink750}`,
    'editorSuggestWidget.highlightForeground': `#${P.amber400}`,
    'editorHoverWidget.background': `#${P.ink850}`,
    'editorHoverWidget.border': `#${P.ink750}`,
    'input.background': `#${P.ink950}`,
    'input.border': `#${P.ink750}`,
    'input.foreground': `#${P.ink050}`,
    'focusBorder': '#e09b2d99',
    'list.hoverBackground': `#${P.ink800}`,
    'list.activeSelectionBackground': `#${P.ink750}`,

    'scrollbarSlider.background': '#28363f99',
    'scrollbarSlider.hoverBackground': '#4a5d6ab3',
    'scrollbarSlider.activeBackground': '#4a5d6ae6',
    'editorOverviewRuler.border': '#00000000',
  },
}
