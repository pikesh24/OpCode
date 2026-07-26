/** Language is a property of the SESSION, not of an individual cell. */
export type LanguageId = 'python' | 'c' | 'cpp' | 'java' | 'javascript'

/**
 * A single notebook cell.
 *
 * `originalCode` is the teacher's canonical text for this cell. `code` is what
 * this client currently shows. While they are equal the cell is still tracking
 * the teacher; once they diverge the cell is a PRIVATE FORK and (from phase 3)
 * must stop accepting teacher updates so the student's work is never
 * overwritten. Fork state is therefore derived, never stored — one less field
 * that can drift out of sync with reality.
 */
export interface Cell {
  id: string
  code: string
  output?: string
  error?: string
  originalCode: string
}

/**
 * The whole replicated document. Phase 3 replaces the local reducer that owns
 * this with one fed by socket events; the shape does not change.
 */
export interface NotebookState {
  language: LanguageId
  cells: Cell[]
}

/** True once this client has diverged from the teacher's version of the cell. */
export function isForked(cell: Cell): boolean {
  return cell.code !== cell.originalCode
}
