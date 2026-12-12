/**
 * What the Markdown preview and its export share: the front matter a file may start with, the pictures it
 * shows, and two small passes over the rendered tree (source lines and heading anchors).
 */

/** YAML front matter at the top of a file. The rest keeps its line numbers: the block becomes blank lines. */
export function splitFrontMatter(source: string): { frontMatter: string | null; body: string } {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source)
  if (!m) return { frontMatter: null, body: source }
  return { frontMatter: m[1] as string, body: m[0].replace(/[^\n]/g, '') + source.slice(m[0].length) }
}

/** Whether an address points outside the repository (the preview never loads those). */
export const isRemote = (url: string) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)

/** The pictures a Markdown file shows from the repository, as written (relative to the file). */
export function markdownPictures(source: string): string[] {
  const out = new Set<string>()
  const add = (raw: string | undefined) => {
    const url = raw?.trim().replace(/^<|>$/g, '')
    if (!url || isRemote(url) || url.startsWith('#')) return
    try {
      out.add(decodeURI(url.split(/[?#]/)[0] as string))
    } catch {
      out.add(url.split(/[?#]/)[0] as string)
    }
  }
  for (const m of source.matchAll(/!\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)/g)) add(m[1])
  // Pictures given by reference: `![alt][id]` with `[id]: path` elsewhere.
  const used = new Set<string>()
  for (const m of source.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]/g)) used.add((m[2] || m[1] || '').toLowerCase())
  for (const m of source.matchAll(/^[ ]{0,3}\[([^\]]+)\]:\s*(<[^>]*>|\S+)/gm)) {
    if (used.has((m[1] as string).toLowerCase())) add(m[2])
  }
  return [...out]
}

/** The key a picture is looked up by: its path as written, without a query, fragment or percent-escapes. */
export function pictureKey(src: string): string {
  const path = src.split(/[?#]/)[0] as string
  try {
    return decodeURI(path)
  } catch {
    return path
  }
}

/** A heading's anchor, the way GitHub makes them: lower case, punctuation dropped, spaces as hyphens. */
export function slug(text: string, seen: Map<string, number>): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')
  const n = seen.get(base) ?? 0
  seen.set(base, n + 1)
  return n === 0 ? base : `${base}-${n}`
}

/** As much of the rendered tree as these passes read. */
export interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
  position?: { start: { line: number } }
}

const textOf = (node: HastNode): string =>
  node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join('')

const BLOCKS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'pre',
  'table',
  'tr',
  'blockquote',
  'hr',
])

/**
 * Marks each block with the source line it came from (`data-line`) and each heading with its anchor
 * (`data-anchor` in the app, `id` in an exported page), so the pane can scroll with the editor and follow
 * links to headings.
 */
export function rehypeLandmarks(options: { ids?: boolean } = {}) {
  return (tree: HastNode) => {
    const seen = new Map<string, number>()
    const walk = (node: HastNode) => {
      if (node.type === 'element' && node.tagName && BLOCKS.has(node.tagName)) {
        node.properties ??= {}
        if (!options.ids && node.position) node.properties.dataLine = node.position.start.line
        if (/^h[1-6]$/.test(node.tagName)) {
          const id = slug(textOf(node), seen)
          if (options.ids) node.properties.id = id
          else node.properties.dataAnchor = id
        }
      }
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
  }
}
