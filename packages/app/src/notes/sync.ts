// Keeping an open page and the workspace in step. The editor holds the page as it is being typed; the workspace
// holds one entity per block, which a teammate or another device may change meanwhile. Both directions go through
// here, as plain functions.

import type { BlockDraft, NoteBlock } from '@astra/client'

/**
 * The page to store, given what was last known to be stored (`known`: block id → body), what is stored now, and the
 * editor's blocks. A block this editor did not touch takes whatever the workspace has for it now: a teammate's edit
 * to it stays, and a block they deleted stays deleted. Everything typed here is kept.
 */
export function reconcileDrafts(
  known: ReadonlyMap<string, string>,
  stored: readonly NoteBlock[],
  drafts: readonly BlockDraft[],
): BlockDraft[] {
  const now = new Map(stored.map((b) => [b.id, b.body]))
  const out: BlockDraft[] = []
  for (const d of drafts) {
    const was = known.get(d.id)
    const untouched = was !== undefined && was === d.body
    if (!untouched) out.push(d)
    else if (now.has(d.id)) out.push({ id: d.id, body: now.get(d.id) as string })
    // Untouched here and gone from the workspace: deleted elsewhere.
  }
  return out
}

/** True when the stored blocks are, in order, exactly what was last known. */
export function sameBlocks(known: readonly BlockDraft[], stored: readonly NoteBlock[]): boolean {
  if (known.length !== stored.length) return false
  for (let i = 0; i < known.length; i++) {
    const k = known[i] as BlockDraft
    const s = stored[i] as NoteBlock
    if (k.id !== s.id || k.body !== s.body) return false
  }
  return true
}

/**
 * The part of a list that changed: `[start, endOld, endNew)` so that replacing `old[start, endOld)` with
 * `next[start, endNew)` turns one into the other. Items are compared by identity.
 */
export function changedRange<T>(old: readonly T[], next: readonly T[]): [number, number, number] {
  let start = 0
  const max = Math.min(old.length, next.length)
  while (start < max && old[start] === next[start]) start++
  let endOld = old.length
  let endNew = next.length
  while (endOld > start && endNew > start && old[endOld - 1] === next[endNew - 1]) {
    endOld--
    endNew--
  }
  return [start, endOld, endNew]
}
