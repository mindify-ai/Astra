import { DocumentError, dataUrl, imageMime, utf8, utf16le } from './bytes'
import { externalHref, type RichNode, sanitize } from './html'
import { resolvePart } from './opc'
import { all, attr, kid, kids, parseMarkup } from './xml'
import { type Archive, entry, readZip } from './zip'

export interface TocEntry {
  title: string
  /** Index into `chapters`. */
  chapter: number
  /** The id inside the chapter the entry points at, if any. */
  anchor: string | null
  depth: number
}

/** An EPUB book: its reading order, table of contents and details. Chapters are read when first shown. */
export interface Book {
  kind: 'epub'
  readOnly: true
  archive: Archive
  title: string
  author: string | null
  language: string | null
  /** Each chapter's file in the archive, in reading order. */
  chapters: { part: string; title: string }[]
  toc: TocEntry[]
  cover: string | null
}

const decodePath = (path: string): string => {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** Parses XML that may carry a DOCTYPE (books do); the declaration is cut out rather than processed. */
function looseXml(bytes: Uint8Array, what: string): Document {
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? utf16le(bytes.subarray(2)) : utf8(bytes)
  return parseMarkup(
    text.replace(/^﻿/, '').replace(/<!DOCTYPE[^>[]*(\[[^\]]*\])?[^>]*>/i, ''),
    'application/xml',
    what,
  )
}

export function openEpub(bytes: Uint8Array): Book {
  const archive = readZip(bytes, 'book')
  const container = entry(archive, 'META-INF/container.xml')
  if (!container) throw new DocumentError("This file isn't an EPUB book: it has no container file.")
  // Font obfuscation is fine; any other encryption is DRM, and the text can't be read.
  const encryption = entry(archive, 'META-INF/encryption.xml')
  if (encryption) {
    const methods = all(looseXml(encryption, 'The book'), 'EncryptionMethod').map(
      (m) => attr(m, 'Algorithm') ?? '',
    )
    if (methods.some((m) => !/obfuscation|idpf\.org\/2008\/embedding/i.test(m))) {
      throw new DocumentError('This book is protected with DRM, so its text can’t be read here.')
    }
  }
  const opfPath = decodePath(attr(all(looseXml(container, 'The book'), 'rootfile')[0], 'full-path') ?? '')
  const opfData = entry(archive, opfPath)
  if (!opfData) throw new DocumentError('This book is damaged: its package file is missing.')
  const opf = looseXml(opfData, 'The book')
  const at = (href: string) => resolvePart(opfPath, decodePath(href.split('#')[0] as string))

  interface Item {
    part: string
    type: string
    properties: string
  }
  const manifest = new Map<string, Item>()
  for (const item of all(opf, 'item')) {
    manifest.set(attr(item, 'id') ?? '', {
      part: at(attr(item, 'href') ?? ''),
      type: attr(item, 'media-type') ?? '',
      properties: attr(item, 'properties') ?? '',
    })
  }
  const spine = all(opf, 'spine')[0]
  const chapters: Book['chapters'] = []
  for (const ref of kids(spine, 'itemref')) {
    const item = manifest.get(attr(ref, 'idref') ?? '')
    if (item && /html|xml/.test(item.type) && entry(archive, item.part))
      chapters.push({ part: item.part, title: '' })
  }
  if (chapters.length === 0) throw new DocumentError('This book has no chapters Astra can read.')
  const chapterOf = new Map(chapters.map((c, i) => [c.part.toLowerCase(), i]))

  const toc: TocEntry[] = []
  const add = (title: string, href: string, base: string, depth: number) => {
    const [file, anchor] = href.split('#')
    const chapter = chapterOf.get(resolvePart(base, decodePath(file as string)).toLowerCase())
    const clean = title.replace(/\s+/g, ' ').trim()
    if (chapter !== undefined && clean !== '')
      toc.push({ title: clean, chapter, anchor: anchor ? decodePath(anchor) : null, depth })
  }
  const nav = [...manifest.values()].find((i) => i.properties.split(/\s+/).includes('nav'))
  const navData = nav ? entry(archive, nav.part) : null
  if (nav && navData) {
    try {
      const doc = looseXml(navData, 'The contents')
      const navs = all(doc, 'nav')
      const root =
        navs.find((n) => Array.from(n.attributes).some((a) => a.localName === 'type' && a.value === 'toc')) ??
        navs[0]
      const walk = (ol: Element | null, depth: number) => {
        for (const li of kids(ol, 'li')) {
          const a = kid(li, 'a')
          if (a) add(a.textContent ?? '', attr(a, 'href') ?? '', nav.part, depth)
          walk(kid(li, 'ol'), depth + 1)
        }
      }
      walk(kid(root, 'ol'), 0)
    } catch {
      // A contents page that isn't well-formed: fall back to the older index, then to chapter numbers.
    }
  }
  const ncx = manifest.get(attr(spine, 'toc') ?? '')
  const ncxData = toc.length === 0 && ncx ? entry(archive, ncx.part) : null
  if (ncx && ncxData) {
    try {
      const walk = (parent: Element | null, depth: number) => {
        for (const point of kids(parent, 'navPoint')) {
          add(
            kid(point, 'navLabel', 'text')?.textContent ?? '',
            attr(kid(point, 'content'), 'src') ?? '',
            ncx.part,
            depth,
          )
          walk(point, depth + 1)
        }
      }
      walk(all(looseXml(ncxData, 'The contents'), 'navMap')[0] ?? null, 0)
    } catch {
      // As above.
    }
  }
  chapters.forEach((c, i) => {
    c.title =
      toc.find((t) => t.chapter === i && t.depth === 0)?.title ??
      toc.find((t) => t.chapter === i)?.title ??
      `Section ${i + 1}`
  })
  if (toc.length === 0)
    chapters.forEach((c, i) => {
      toc.push({ title: c.title, chapter: i, anchor: null, depth: 0 })
    })

  const meta = (name: string) => all(opf, name)[0]?.textContent?.trim() || null
  const coverId = all(opf, 'meta').find((m) => attr(m, 'name') === 'cover')
  const coverItem =
    [...manifest.values()].find((i) => i.properties.split(/\s+/).includes('cover-image')) ??
    manifest.get(attr(coverId, 'content') ?? '')
  const coverData = coverItem ? entry(archive, coverItem.part) : null
  const coverMime = coverItem ? imageMime(coverItem.part) : null

  return {
    kind: 'epub',
    readOnly: true,
    archive,
    title: meta('title') ?? 'Untitled book',
    author: meta('creator'),
    language: meta('language'),
    chapters,
    toc,
    cover: coverData && coverMime && coverMime !== 'image/svg+xml' ? dataUrl(coverData, coverMime) : null,
  }
}

/** The entities XHTML defines that plain XML doesn't; books use them without declaring them. */
const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  deg: '°',
  times: '×',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  ccedil: 'ç',
  uuml: 'ü',
  ouml: 'ö',
  auml: 'ä',
  szlig: 'ß',
  ntilde: 'ñ',
  shy: '­',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  sect: '§',
  para: '¶',
  dagger: '†',
  euro: '€',
  pound: '£',
}

const parsed = new WeakMap<Book, Map<number, RichNode[]>>()

/**
 * A chapter as a sanitized tree. Pictures are read from the book itself; links to other chapters become
 * `to` targets of the form `chapter#anchor`.
 */
export function chapterContent(book: Book, index: number): RichNode[] {
  let cache = parsed.get(book)
  if (!cache) {
    cache = new Map()
    parsed.set(book, cache)
  }
  const hit = cache.get(index)
  if (hit) return hit
  const chapter = book.chapters[index]
  const data = chapter ? entry(book.archive, chapter.part) : null
  if (!chapter || !data) return []
  const chapterOf = new Map(book.chapters.map((c, i) => [c.part.toLowerCase(), i]))
  const text = (data[0] === 0xff && data[1] === 0xfe ? utf16le(data.subarray(2)) : utf8(data))
    .replace(/^﻿/, '')
    .replace(/<!DOCTYPE[^>[]*(\[[^\]]*\])?[^>]*>/i, '')
    .replace(/&([a-zA-Z]+);/g, (m, name: string) => ENTITIES[name] ?? m)
  let doc: Document
  try {
    doc = parseMarkup(text, 'application/xhtml+xml', 'This chapter')
  } catch {
    // Not well-formed XHTML: read it the forgiving way browsers read web pages.
    doc = parseMarkup(text, 'text/html', 'This chapter')
  }
  const body = all(doc, 'body')[0] ?? doc.documentElement
  const images = new Map<string, string | null>()
  const nodes = sanitize(body, {
    image(src) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null
      const part = resolvePart(chapter.part, decodePath(src.split('#')[0] as string))
      if (!images.has(part)) {
        const bytes = entry(book.archive, part)
        const mime = imageMime(part)
        images.set(part, bytes && mime ? dataUrl(bytes, mime) : null)
      }
      return images.get(part) ?? null
    },
    link(href) {
      const external = externalHref(href)
      if (external) return { href: external }
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return null
      const [file, anchor] = href.split('#')
      const target = file ? chapterOf.get(resolvePart(chapter.part, decodePath(file)).toLowerCase()) : index
      return target === undefined ? null : { to: `${target}#${anchor ? decodePath(anchor) : ''}` }
    },
  })
  cache.set(index, nodes)
  return nodes
}
