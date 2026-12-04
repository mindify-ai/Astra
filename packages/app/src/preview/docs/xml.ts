import { DocumentError, utf8, utf16le } from './bytes'

function decodeXml(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return utf16le(bytes.subarray(2))
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  return utf8(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes)
}

/**
 * Parses an XML part. Office parts never carry a DTD, and a DTD is how entity-expansion attacks arrive, so
 * one is refused rather than handed to the parser.
 */
export function parseXml(source: Uint8Array | string, what: string): Document {
  const text = typeof source === 'string' ? source : decodeXml(source)
  if (/<!DOCTYPE/i.test(text.slice(0, 2048)))
    throw new DocumentError(`${what} is not valid: it declares a DTD.`)
  return parseMarkup(text, 'application/xml', what)
}

export function parseMarkup(text: string, type: DOMParserSupportedType, what: string): Document {
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(text, type)
  } catch {
    throw new DocumentError(`${what} is damaged: its XML can't be read.`)
  }
  if (type !== 'text/html' && doc.getElementsByTagName('parsererror').length > 0) {
    throw new DocumentError(`${what} is damaged: its XML can't be read.`)
  }
  return doc
}

export function serializeXml(doc: Document): Uint8Array {
  const body = new XMLSerializer().serializeToString(doc)
  const text = body.startsWith('<?xml')
    ? body
    : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`
  return new TextEncoder().encode(text)
}

/** Child elements, optionally only those with this local name (prefixes vary between writers). */
export function kids(el: Element | null | undefined, name?: string): Element[] {
  if (!el) return []
  const out: Element[] = []
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    if (!name || c.localName === name) out.push(c)
  }
  return out
}

/** The first child element with this local name; with more names, walks down one level per name. */
export function kid(el: Element | null | undefined, ...names: string[]): Element | null {
  let at: Element | null = el ?? null
  for (const name of names) {
    if (!at) return null
    let found: Element | null = null
    for (let c = at.firstElementChild; c; c = c.nextElementSibling) {
      if (c.localName === name) {
        found = c
        break
      }
    }
    at = found
  }
  return at
}

/** Every descendant element with this local name, in document order. */
export function all(root: Element | Document | null | undefined, name: string): Element[] {
  return root ? Array.from(root.getElementsByTagNameNS('*', name)) : []
}

/** An attribute with no namespace (`val` on a spreadsheet cell). */
export const attr = (el: Element | null | undefined, name: string): string | null =>
  el?.getAttribute(name) ?? null

/**
 * A namespaced attribute by local name, whatever its prefix (`w:val`, `r:id`). Falls back to the plain
 * attribute, which is how some writers spell it.
 */
export function attrNs(el: Element | null | undefined, name: string): string | null {
  if (!el) return null
  for (const a of Array.from(el.attributes)) {
    if (a.localName === name && a.namespaceURI) return a.value
  }
  return el.getAttribute(name)
}

/** A new element in the same namespace (and with the same prefix) as `like`. */
export function make(like: Element, name: string): Element {
  const qualified = like.prefix ? `${like.prefix}:${name}` : name
  return like.ownerDocument.createElementNS(like.namespaceURI, qualified)
}

/** OOXML on/off properties: present means on, unless `val` says otherwise. */
export function isOn(el: Element | null | undefined): boolean {
  if (!el) return false
  const v = attrNs(el, 'val')
  return v === null || !(v === '0' || v === 'false' || v === 'off' || v === 'none')
}

export const num = (text: string | null | undefined, fallback = 0): number => {
  if (text == null || text === '') return fallback
  const n = Number(text)
  return Number.isFinite(n) ? n : fallback
}
