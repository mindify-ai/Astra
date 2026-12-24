import { useState } from 'react'

/**
 * What is open beside a list, and what has been typed but not saved. Drafts are kept by item, so looking at
 * another one, or at the other tab, loses nothing.
 */
export interface Desk<D> {
  /** The item a person opened, or null while none is. */
  selected: string | null
  select: (key: string | null) => void
  drafts: Readonly<Record<string, D>>
  /** Keeps what was typed for an item, and keeps that item open. */
  edit: (key: string, draft: D) => void
  /** Forgets it: it was saved, or thrown away. */
  drop: (key: string) => void
}

/** The key of the one new item being written by hand. */
export const NEW = 'new'

export function useDesk<D>(): Desk<D> {
  const [selected, select] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, D>>({})
  return {
    selected,
    select,
    drafts,
    edit: (key, draft) => {
      select(key)
      setDrafts((d) => ({ ...d, [key]: draft }))
    },
    drop: (key) => setDrafts(({ [key]: _, ...rest }) => rest),
  }
}
