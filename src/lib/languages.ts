import type { LanguageId } from '@/types'

export interface LanguageMeta {
  id: LanguageId
  /** Human label in the session language selector. */
  label: string
  /** Monaco language id. Happens to match `id` for all five, but they are
   *  different namespaces and will diverge the moment we add one that differs. */
  monacoId: string
  /** Shown in the toolbar chip and cell gutter. */
  short: string
  ext: string
  tabSize: number
  /** Seed text for a newly added cell. Keeps an empty notebook from feeling
   *  broken, and shows the syntax theme immediately. */
  starter: string
}

export const LANGUAGES: Record<LanguageId, LanguageMeta> = {
  python: {
    id: 'python',
    label: 'Python 3',
    monacoId: 'python',
    short: 'PY',
    ext: '.py',
    tabSize: 4,
    starter: 'print("hello, opcode")\n',
  },
  c: {
    id: 'c',
    label: 'C',
    monacoId: 'c',
    short: 'C',
    ext: '.c',
    tabSize: 4,
    starter:
      '#include <stdio.h>\n\nint main(void) {\n    printf("hello, opcode\\n");\n    return 0;\n}\n',
  },
  cpp: {
    id: 'cpp',
    label: 'C++',
    monacoId: 'cpp',
    short: 'CPP',
    ext: '.cpp',
    tabSize: 4,
    starter:
      '#include <iostream>\n\nint main() {\n    std::cout << "hello, opcode\\n";\n    return 0;\n}\n',
  },
  java: {
    id: 'java',
    label: 'Java',
    monacoId: 'java',
    short: 'JAVA',
    ext: '.java',
    tabSize: 4,
    starter:
      'public class Main {\n    public static void main(String[] args) {\n        System.out.println("hello, opcode");\n    }\n}\n',
  },
  javascript: {
    id: 'javascript',
    label: 'JavaScript',
    monacoId: 'javascript',
    short: 'JS',
    ext: '.js',
    tabSize: 2,
    starter: 'console.log("hello, opcode")\n',
  },
}

/** Stable display order for the selector. */
export const LANGUAGE_ORDER: LanguageId[] = [
  'python',
  'c',
  'cpp',
  'java',
  'javascript',
]

/**
 * Narrows an untrusted string to a LanguageId. Phase 3 replaces this with the
 * Zod schema shared with the server, but nothing should ever reach the reducer
 * without passing through a check like this one.
 */
export function isLanguageId(value: unknown): value is LanguageId {
  return typeof value === 'string' && value in LANGUAGES
}
