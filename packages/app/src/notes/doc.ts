// A note's blocks as plain data. A `noteBlock` entity stores one top-level block as JSON text; any workspace member
// can write one, so nothing here trusts it: `parseBlock` keeps only the node types, marks and attributes the editor
// knows, links that open the web or mail, and pictures that are embedded in the block itself (nothing is fetched).
// The editor, the exports and the previews all read blocks through this file.

export interface PmMark {
  type: string
  attrs?: Record<string, unknown>
}

/** One node of a block: the shape the editor (ProseMirror) reads and writes. */
export interface PmNode {
  type: string
  attrs?: Record<string, unknown>
  content?: PmNode[]
  text?: string
  marks?: PmMark[]
}

export const CALLOUT_TONES = ['note', 'success', 'warning', 'danger'] as const
export type CalloutTone = (typeof CALLOUT_TONES)[number]
export const calloutLabel: Record<CalloutTone, string> = {
  note: 'Note',
  success: 'Tip',
  warning: 'Warning',
  danger: 'Caution',
}

/** A link a reader may follow: the web or mail. Anything else (`javascript:`, `file:`, `data:`) is dropped. */
export function safeHref(href: unknown): string | null {
  if (typeof href !== 'string') return null
  const h = href.trim()
  return /^(https?:\/\/|mailto:)/i.test(h) && h.length <= 2048 ? h : null
}

/** A picture embedded in the note: a raster `data:` URL. Remote pictures are never loaded. */
export function safeImage(src: unknown): string | null {
  return typeof src === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src)
    ? src
    : null
}

/** A PDF kept inside the note itself. */
export function safePdf(src: unknown): string | null {
  return typeof src === 'string' && /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/.test(src) ? src : null
}

/** A page to show in a frame: https only, so nothing is mixed into a secure window. */
export function safeFrameUrl(src: unknown): string | null {
  const href = safeHref(src)
  return href && /^https:\/\//i.test(href) ? href : null
}

/** The id of the YouTube video a link points at (watch, share, embed, shorts and live links), or null. */
export function youtubeId(link: string): string | null {
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(link.trim()) ? link.trim() : `https://${link.trim()}`)
  } catch {
    return null
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '')
  let id: string | null = null
  if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0] ?? null
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const [, first, second] = url.pathname.split('/')
    if (first === 'watch') id = url.searchParams.get('v')
    else if (first === 'embed' || first === 'shorts' || first === 'live' || first === 'v') id = second ?? null
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null
}

export const EMBED_KINDS = ['web', 'youtube', 'pdf'] as const
export type EmbedKind = (typeof EMBED_KINDS)[number]

/** What an embed points at, checked for its kind: a page address, a video id, or the PDF itself. */
export function embedSource(kind: unknown, src: unknown): string | null {
  if (kind === 'web') return safeFrameUrl(src)
  if (kind === 'youtube') return typeof src === 'string' && /^[\w-]{11}$/.test(src) ? src : null
  if (kind === 'pdf') return safePdf(src)
  return null
}

/** Where an embed leads when opened outside the note; a PDF has no address. */
export function embedLink(kind: unknown, src: unknown): string | null {
  const source = embedSource(kind, src)
  if (!source || kind === 'pdf') return null
  return kind === 'youtube' ? `https://www.youtube.com/watch?v=${source}` : source
}

const text = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null)
const whole = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null

type Attrs = Record<string, unknown>
const cell = (a: Attrs): Attrs => ({
  colspan: whole(a.colspan, 1, 100) ?? 1,
  rowspan: whole(a.rowspan, 1, 1000) ?? 1,
  colwidth:
    Array.isArray(a.colwidth) && a.colwidth.every((w) => whole(w, 1, 4000) !== null) ? a.colwidth : null,
})

// Each node type the editor has, with the attributes it keeps. `null`: the node is dropped (a picture that is not
// embedded).
const NODES: Record<string, (a: Attrs) => Attrs | null | undefined> = {
  paragraph: () => undefined,
  heading: (a) => ({ level: whole(a.level, 1, 3) ?? 1 }),
  bulletList: () => undefined,
  orderedList: (a) => ({ start: whole(a.start, 0, 1_000_000) ?? 1 }),
  listItem: () => undefined,
  taskList: () => undefined,
  taskItem: (a) => ({ checked: a.checked === true }),
  blockquote: () => undefined,
  codeBlock: (a) => ({ language: /^[\w#+.-]{1,40}$/.test(String(a.language ?? '')) ? a.language : null }),
  horizontalRule: () => undefined,
  hardBreak: () => undefined,
  image: (a) => {
    const src = safeImage(a.src)
    return src
      ? {
          src,
          alt: text(a.alt, 500),
          title: text(a.title, 500),
          width: whole(a.width, 16, 8000),
          height: whole(a.height, 16, 8000),
        }
      : null
  },
  table: () => undefined,
  tableRow: () => undefined,
  tableHeader: cell,
  tableCell: cell,
  // Whether a toggle is open is each reader's own business, so it is not stored.
  details: () => undefined,
  detailsSummary: () => undefined,
  detailsContent: () => undefined,
  embed: (a) => {
    const kind = EMBED_KINDS.find((k) => k === a.kind)
    if (!kind) return null
    // An embed with no source yet is one still being set up; it is kept so its form shows.
    return { kind, src: a.src == null ? null : embedSource(kind, a.src), title: text(a.title, 300) }
  },
  callout: (a) => ({ tone: CALLOUT_TONES.find((t) => t === a.tone) ?? 'note' }),
}

const MARKS: Record<string, (a: Attrs) => Attrs | null | undefined> = {
  bold: () => undefined,
  italic: () => undefined,
  underline: () => undefined,
  strike: () => undefined,
  code: () => undefined,
  highlight: () => undefined,
  link: (a) => {
    const href = safeHref(a.href)
    return href ? { href } : null
  },
}

const MAX_DEPTH = 40

function cleanMarks(raw: unknown): PmMark[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: PmMark[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const type = (m as PmMark).type
    const spec = typeof type === 'string' ? MARKS[type] : undefined
    if (!spec || out.some((o) => o.type === type)) continue
    const attrs = spec(((m as PmMark).attrs ?? {}) as Attrs)
    if (attrs === null) continue
    out.push(attrs ? { type, attrs } : { type })
  }
  return out.length ? out : undefined
}

function cleanNode(raw: unknown, depth: number): PmNode | null {
  if (!raw || typeof raw !== 'object' || depth > MAX_DEPTH) return null
  const r = raw as PmNode
  if (r.type === 'text') {
    if (typeof r.text !== 'string' || r.text === '') return null
    const marks = cleanMarks(r.marks)
    return marks ? { type: 'text', text: r.text, marks } : { type: 'text', text: r.text }
  }
  const spec = typeof r.type === 'string' ? NODES[r.type] : undefined
  if (!spec) return null
  const attrs = spec((r.attrs && typeof r.attrs === 'object' ? r.attrs : {}) as Attrs)
  if (attrs === null) return null
  const node: PmNode = { type: r.type }
  if (attrs) node.attrs = attrs
  if (Array.isArray(r.content)) {
    const content = r.content.map((c) => cleanNode(c, depth + 1)).filter((c): c is PmNode => c !== null)
    if (content.length) node.content = content
  }
  return node
}

export const paragraph = (text = ''): PmNode =>
  text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' }

/** A stored block as a node the editor can take. Never throws: a body nobody can read becomes an empty paragraph. */
export function parseBlock(body: string): PmNode {
  try {
    const node = cleanNode(JSON.parse(body), 0)
    // Only a block may stand at the top of a page.
    if (node && node.type !== 'text' && !INLINE_OR_INNER.has(node.type)) return node
  } catch {
    // Not JSON.
  }
  return paragraph()
}

const INLINE_OR_INNER = new Set([
  'hardBreak',
  'listItem',
  'taskItem',
  'tableRow',
  'tableHeader',
  'tableCell',
  'detailsSummary',
  'detailsContent',
])

/** A block's body as it is stored: the node without the editor's own block id. */
export function blockBody(node: PmNode): string {
  if (node.attrs && 'blockId' in node.attrs) {
    const { blockId: _id, ...attrs } = node.attrs
    const { attrs: _a, ...rest } = node
    return JSON.stringify(Object.keys(attrs).length ? { ...rest, attrs } : rest)
  }
  return JSON.stringify(node)
}

/** The words in a node, for search, previews and titles. */
export function plainText(node: PmNode): string {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return '\n'
  const parts = (node.content ?? []).map(plainText)
  const blocky = node.content?.some((c) => c.type !== 'text' && c.type !== 'hardBreak')
  return parts.join(blocky ? '\n' : '')
}

/** The first words of a page, for lists: up to `max` characters of its text on one line. */
export function excerpt(blocks: readonly PmNode[], max = 140): string {
  let out = ''
  for (const b of blocks) {
    const t = plainText(b).replace(/\s+/g, ' ').trim()
    if (!t) continue
    out = out ? `${out} ${t}` : t
    if (out.length >= max) break
  }
  return out.length > max ? `${out.slice(0, max - 1).trimEnd()}…` : out
}
