// Notes: pages of blocks that belong to the workspace, not to one repository (docs/PROTOCOL.md, "Notes").
// A note is a `note` entity and one `noteBlock` entity per top-level block, ordered by a `pos` key that sorts as a
// plain string. This file has the order keys, the read side, and the plan that turns an edited page into the
// fewest ops. Writing is part of Astra Member (`actions.ts`); reading never is.

import type { Id, Note, NoteBlock, OpBody, State } from './types'

/** A block body may carry a picture as a `data:` URL; past this many characters it is not written. */
export const MAX_NOTE_BLOCK_CHARS = 3_000_000

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE = DIGITS.length
/** Keys made by appending stay this short until its space runs out (about 119,000 appended blocks). */
const HEAD = 3

const digit = (s: string, i: number): number => (i < s.length ? DIGITS.indexOf(s[i] as string) : 0)
const strip = (key: string): string => key.replace(/0+$/, '')

// A key between `a` and `b` read as base-62 fractions; `a` < `b`, neither ends in the zero digit, `b` null is 1.
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0
    while (n < b.length && digit(a, n) === digit(b, n)) n++
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n))
  }
  const da = digit(a, 0)
  const db = b !== null ? digit(b, 0) : BASE
  if (db - da > 1) return DIGITS[(da + db) >> 1] as string
  if (b !== null && b.length > 1) return b.slice(0, 1)
  return (DIGITS[da] as string) + midpoint(a.slice(1), null)
}

// The next key after `a` on a coarse grid, so a page written top to bottom keeps short keys.
function after(a: string): string {
  let n = 0
  for (let i = 0; i < HEAD; i++) n = n * BASE + digit(a, i)
  n += 1
  if (n >= BASE ** HEAD) return midpoint(a, null)
  let out = ''
  for (let i = 0; i < HEAD; i++) {
    out = (DIGITS[n % BASE] as string) + out
    n = Math.floor(n / BASE)
  }
  return strip(out)
}

/**
 * An order key strictly between `a` and `b` (null: the start, the end). Keys are compared as plain strings.
 * Throws when `a` is not before `b`.
 */
export function posBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) throw new Error('posBetween: the keys are not in order')
  if (a === null && b === null) return 'V'
  if (b === null) return after(a as string)
  return midpoint(a ?? '', b)
}

/** `n` order keys between `a` and `b`, in order, as short as they can be. */
export function posSpread(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return []
  // To the end of the page: each key follows the last on the coarse grid.
  if (b === null) {
    const out: string[] = []
    let prev = a
    for (let i = 0; i < n; i++) {
      prev = posBetween(prev, null)
      out.push(prev)
    }
    return out
  }
  const mid = posBetween(a, b)
  const left = (n - 1) >> 1
  return [...posSpread(a, mid, left), mid, ...posSpread(mid, b, n - 1 - left)]
}

const byPos = (a: NoteBlock, b: NoteBlock): number =>
  a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0

// Blocks by note, worked out once per `noteBlocks` collection (the reducer makes a new one only when a block changes).
const grouped = new WeakMap<State['noteBlocks'], Map<Id, NoteBlock[]>>()
const none: readonly NoteBlock[] = Object.freeze([])

/** A note's blocks in page order. The same array comes back until a block of any note changes. */
export function noteBlocks(state: Pick<State, 'noteBlocks'>, noteId: Id): readonly NoteBlock[] {
  let groups = grouped.get(state.noteBlocks)
  if (!groups) {
    groups = new Map()
    for (const b of Object.values(state.noteBlocks)) {
      const list = groups.get(b.noteId)
      if (list) list.push(b)
      else groups.set(b.noteId, [b])
    }
    for (const list of groups.values()) list.sort(byPos)
    grouped.set(state.noteBlocks, groups)
  }
  return groups.get(noteId) ?? none
}

/** Every note, the one changed last first. */
export function orderedNotes(state: Pick<State, 'notes'>): Note[] {
  return Object.values(state.notes).sort((a, b) =>
    a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1,
  )
}

/** What a note is called on screen: its title, or "Untitled". */
export const noteTitle = (note: Pick<Note, 'title'> | undefined): string => note?.title.trim() || 'Untitled'

/** One block of an edited page: the entity it is (or will be), and its body now. */
export interface BlockDraft {
  id: Id
  body: string
}

// Indexes of a longest strictly increasing run of `keys`: the blocks that can keep their place.
function longestIncreasing(keys: string[]): Set<number> {
  const tails: number[] = []
  const prev: number[] = new Array(keys.length).fill(-1)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((keys[tails[mid] as number] as string) < key) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1] as number
    tails[lo] = i
  }
  const keep = new Set<number>()
  for (let i = tails.length ? (tails[tails.length - 1] as number) : -1; i >= 0; i = prev[i] as number)
    keep.add(i)
  return keep
}

/**
 * The ops that make a note's stored blocks match an edited page: a put for each new block, a patch for each whose
 * body or place changed, a delete for each that is gone. A block that moved gets a new `pos`; the blocks around it
 * keep theirs, so moving one block is one op however long the page is.
 */
export function planNoteWrites(
  noteId: Id,
  current: readonly NoteBlock[],
  drafts: readonly BlockDraft[],
): OpBody[] {
  const known = new Map(current.map((b) => [b.id, b]))
  const seen = new Set<Id>()
  const page: BlockDraft[] = []
  for (const d of drafts) {
    if (seen.has(d.id)) continue
    seen.add(d.id)
    page.push(d)
  }
  const ops: OpBody[] = []
  for (const b of current)
    if (!seen.has(b.id)) ops.push({ type: 'delete', entityKind: 'noteBlock', id: b.id })

  // Which blocks keep their key: the longest run already in order. Everything else is placed between them.
  const olds: number[] = []
  for (let i = 0; i < page.length; i++) if (known.has((page[i] as BlockDraft).id)) olds.push(i)
  const keep = longestIncreasing(olds.map((i) => (known.get((page[i] as BlockDraft).id) as NoteBlock).pos))
  const pos: (string | null)[] = page.map(() => null)
  olds.forEach((i, n) => {
    if (keep.has(n)) pos[i] = (known.get((page[i] as BlockDraft).id) as NoteBlock).pos
  })
  for (let i = 0; i < page.length; ) {
    if (pos[i] !== null) {
      i++
      continue
    }
    let end = i
    while (end < page.length && pos[end] === null) end++
    const keys = posSpread(
      i > 0 ? (pos[i - 1] ?? null) : null,
      end < page.length ? (pos[end] ?? null) : null,
      end - i,
    )
    for (let k = i; k < end; k++) pos[k] = keys[k - i] as string
    i = end
  }

  page.forEach((d, i) => {
    const at = pos[i] as string
    const was = known.get(d.id)
    if (!was) {
      ops.push({ type: 'put', entity: { kind: 'noteBlock', id: d.id, noteId, pos: at, body: d.body } })
      return
    }
    const fields: Record<string, unknown> = {}
    if (was.body !== d.body) fields.body = d.body
    if (was.pos !== at) fields.pos = at
    if (Object.keys(fields).length > 0) ops.push({ type: 'patch', entityKind: 'noteBlock', id: d.id, fields })
  })
  return ops
}
