import { parseMarkup } from './xml'

/**
 * HTML from a file (a book chapter, a mail body) reduced to a small tree of known elements. Nothing from the
 * file is ever inserted into the page as markup: the tree is rebuilt from an allowlist, so scripts, styles,
 * event handlers, forms and frames can't survive, and no element can load anything from the network.
 */
export type RichNode = string | RichElement

export interface RichElement {
  tag: Tag
  children: RichNode[]
  /** An external link (http, https or mailto). */
  href?: string
  /** A link inside the document; the viewer decides what it means. */
  to?: string
  /** A picture as a `data:` URL, or null when it couldn't be loaded from the file (a remote picture). */
  src?: string | null
  alt?: string
  /** The element's id in the source, for links that point at it. */
  anchor?: string
  colSpan?: number
  rowSpan?: number
  start?: number
}

const KEEP = [
  'p',
  'div',
  'span',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'code',
  'em',
  'strong',
  'u',
  's',
  'sub',
  'sup',
  'small',
  'mark',
  'br',
  'hr',
  'a',
  'img',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'figure',
  'figcaption',
] as const
export type Tag = (typeof KEEP)[number]
const keep = new Set<string>(KEEP)

/** Elements drawn as another one. Anything not here or in KEEP is unwrapped: its children stay. */
const ALIAS: Record<string, Tag> = {
  b: 'strong',
  i: 'em',
  cite: 'em',
  dfn: 'em',
  var: 'em',
  del: 's',
  strike: 's',
  ins: 'u',
  tt: 'code',
  kbd: 'code',
  samp: 'code',
  section: 'div',
  article: 'div',
  aside: 'div',
  header: 'div',
  footer: 'div',
  nav: 'div',
  main: 'div',
  center: 'div',
  address: 'div',
  body: 'div',
}

/** Elements dropped with everything inside them. */
const DROP = new Set([
  'script',
  'style',
  'head',
  'title',
  'meta',
  'link',
  'base',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'option',
  'textarea',
  'audio',
  'video',
  'source',
  'track',
  'canvas',
  'noscript',
  'template',
  'math',
  'map',
  'area',
  'dialog',
])

export interface SanitizeOptions {
  /** Turns a picture's source into a `data:` URL from the file, or null when it isn't in the file. */
  image(src: string): string | null
  /** Classifies a link: external, inside the document, or dropped (null leaves the text unlinked). */
  link(href: string): { href: string } | { to: string } | null
}

const MAX_NODES = 150_000
const MAX_DEPTH = 120

export function sanitize(root: Element, options: SanitizeOptions): RichNode[] {
  let budget = MAX_NODES
  const walk = (el: Element, depth: number): RichNode[] => {
    const out: RichNode[] = []
    for (const node of Array.from(el.childNodes)) {
      if (budget-- <= 0) break
      if (node.nodeType === 3) {
        const text = node.nodeValue ?? ''
        if (text !== '') out.push(text)
        continue
      }
      if (node.nodeType !== 1) continue
      const child = node as Element
      const name = child.localName.toLowerCase()
      if (DROP.has(name) || depth > MAX_DEPTH) continue
      if (name === 'svg') {
        // A cover page is often an SVG wrapping one picture; keep the picture.
        for (const image of Array.from(child.getElementsByTagNameNS('*', 'image'))) {
          const href =
            image.getAttribute('href') ?? image.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
          if (href) out.push({ tag: 'img', children: [], src: options.image(href), alt: '' })
        }
        continue
      }
      const tag = keep.has(name) ? (name as Tag) : ALIAS[name]
      const children = tag === 'img' || tag === 'br' || tag === 'hr' ? [] : walk(child, depth + 1)
      if (!tag) {
        out.push(...children)
        continue
      }
      const node2: RichElement = { tag, children }
      const anchor = child.getAttribute('id') ?? (name === 'a' ? child.getAttribute('name') : null)
      if (anchor) node2.anchor = anchor
      if (tag === 'a') {
        const href = child.getAttribute('href')
        const link = href ? options.link(href.trim()) : null
        if (link && 'href' in link) node2.href = link.href
        else if (link) node2.to = link.to
      } else if (tag === 'img') {
        const src = child.getAttribute('src')
        node2.src = src ? options.image(src.trim()) : null
        node2.alt = child.getAttribute('alt') ?? ''
      } else if (tag === 'td' || tag === 'th') {
        const span = (attr: string) => Math.max(1, Math.min(1000, Number(child.getAttribute(attr)) || 1))
        if (span('colspan') > 1) node2.colSpan = span('colspan')
        if (span('rowspan') > 1) node2.rowSpan = span('rowspan')
      } else if (tag === 'ol') {
        const start = Number(child.getAttribute('start'))
        if (Number.isInteger(start) && start !== 1 && child.hasAttribute('start')) node2.start = start
      }
      out.push(node2)
    }
    return out
  }
  return walk(root, 0)
}

/** Only web and mail links leave the app; `javascript:`, `file:` and the rest are dropped. */
export function externalHref(href: string): string | null {
  return /^(https?:\/\/|mailto:)/i.test(href) ? href : null
}

/** Sanitizes an HTML string (a mail body). Parsing it runs nothing: the parsed document is inert. */
export function sanitizeHtml(html: string, options: SanitizeOptions): RichNode[] {
  const doc = parseMarkup(html, 'text/html', 'The message')
  return sanitize(doc.body ?? doc.documentElement, options)
}

/** The plain text of a tree, for word counts and search. */
export function richText(nodes: readonly RichNode[]): string {
  let out = ''
  for (const n of nodes) {
    if (typeof n === 'string') out += n
    else {
      out += richText(n.children)
      if (['p', 'div', 'li', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr'].includes(n.tag)) out += '\n'
    }
  }
  return out
}
