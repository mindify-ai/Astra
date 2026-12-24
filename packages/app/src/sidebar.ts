// How a person has arranged the sidebar: the order of its places, which of them wait under "More tools", and which
// lists it shows under them. Kept per device, and it travels with exported preferences. A place whose tool is turned
// off in Settings stays out whatever is here.

export const SIDEBAR_ITEMS = [
  'home',
  'control',
  'board',
  'code',
  'git',
  'agents',
  'skills',
  'notes',
  'remotes',
  'robotics',
  'gpu',
  'thermal',
] as const
export type SidebarItemId = (typeof SIDEBAR_ITEMS)[number]

export const SIDEBAR_SECTIONS = ['notes', 'missions'] as const
export type SidebarSectionId = (typeof SIDEBAR_SECTIONS)[number]

export interface SidebarLayout {
  /** Every place, in the order it is shown. */
  order: readonly SidebarItemId[]
  /** The places kept under "More tools". */
  folded: readonly SidebarItemId[]
  /** The lists under the places: recent notes, and the repository's missions. */
  sections: Readonly<Record<SidebarSectionId, boolean>>
}

export const defaultSidebar: SidebarLayout = {
  order: SIDEBAR_ITEMS,
  folded: ['remotes', 'robotics', 'gpu', 'thermal'],
  sections: { notes: true, missions: true },
}

const isItem = (v: unknown): v is SidebarItemId => SIDEBAR_ITEMS.includes(v as SidebarItemId)

/**
 * A layout from untrusted JSON. Unknown places are dropped and a place the file does not know (one added since it
 * was written) goes where the default has it, so a new tool never disappears. Home is never folded away.
 */
export function parseSidebar(raw: unknown): SidebarLayout {
  if (!raw || typeof raw !== 'object') return defaultSidebar
  const r = raw as { order?: unknown; folded?: unknown; sections?: Record<string, unknown> }
  const order: SidebarItemId[] = []
  for (const id of Array.isArray(r.order) ? r.order : [])
    if (isItem(id) && !order.includes(id)) order.push(id)
  const known = new Set(order)
  const folded = new Set<SidebarItemId>((Array.isArray(r.folded) ? r.folded : []).filter(isItem))
  for (const id of SIDEBAR_ITEMS) {
    if (known.has(id)) continue
    // After the place the default puts before it, if that one is here.
    const before = SIDEBAR_ITEMS[SIDEBAR_ITEMS.indexOf(id) - 1]
    const at = before ? order.indexOf(before) : -1
    order.splice(at + 1, 0, id)
    if (defaultSidebar.folded.includes(id)) folded.add(id)
  }
  folded.delete('home')
  return {
    order,
    folded: order.filter((id) => folded.has(id)),
    sections: {
      notes: r.sections?.notes !== false,
      missions: r.sections?.missions !== false,
    },
  }
}

/** The layout with `id` moved one place up (-1) or down (1) among the places in `shown`. */
export function moveSidebarItem(
  layout: SidebarLayout,
  id: SidebarItemId,
  dir: -1 | 1,
  shown: readonly SidebarItemId[] = layout.order,
): SidebarLayout {
  const visible = layout.order.filter((x) => shown.includes(x))
  const other = visible[visible.indexOf(id) + dir]
  if (!other || !visible.includes(id)) return layout
  const order = [...layout.order]
  const a = order.indexOf(id)
  const b = order.indexOf(other)
  order[a] = other
  order[b] = id
  return { ...layout, order }
}

/** The layout with `id` put right before `before` (null: at the end): what a drop does. */
export function placeSidebarItem(
  layout: SidebarLayout,
  id: SidebarItemId,
  before: SidebarItemId | null,
): SidebarLayout {
  if (id === before) return layout
  const order = layout.order.filter((x) => x !== id)
  const at = before ? order.indexOf(before) : -1
  order.splice(at < 0 ? order.length : at, 0, id)
  return { ...layout, order }
}

/** The layout with `id` kept under "More tools", or brought back out. */
export function foldSidebarItem(layout: SidebarLayout, id: SidebarItemId, folded: boolean): SidebarLayout {
  if (id === 'home') return layout
  const set = new Set(layout.folded)
  if (folded) set.add(id)
  else set.delete(id)
  return { ...layout, folded: layout.order.filter((x) => set.has(x)) }
}

export const sameSidebar = (a: SidebarLayout, b: SidebarLayout): boolean =>
  a.order.join() === b.order.join() &&
  a.folded.join() === b.folded.join() &&
  a.sections.notes === b.sections.notes &&
  a.sections.missions === b.sections.missions
