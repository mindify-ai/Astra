import type { ReactNode } from 'react'

/** What every document view is given. Views are controlled: they draw `model` and report the next one. */
export interface ViewProps<T> {
  path: string
  /** The capitals label for the frame ("DOCUMENT · DOCX"). */
  label: string
  model: T
  /**
   * Reports an edit. Edits that share a `burst` (typing in one paragraph) count as one step when undoing.
   */
  onChange: (next: T, burst?: string) => void
  /** Undo and redo, drawn first in the view's toolbar. */
  tools?: ReactNode
}
