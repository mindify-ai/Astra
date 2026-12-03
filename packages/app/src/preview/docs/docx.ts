import { DocumentError, dataUrl, imageMime } from './bytes'
import { mainPart, type Rel, relsOf, xmlPart } from './opc'
import { applyText, type ParagraphDialect, type Run, spliceRuns } from './para'
import { all, attrNs, isOn, kid, kids, make, num, serializeXml } from './xml'
import { type Archive, entry, readZip, writeZip } from './zip'

/** A paragraph of a text document. `source` is what the file holds; `text` is what it reads now. */
export interface DocParagraph {
  kind: 'paragraph'
  id: string
  /** Which paragraph of the file this is (its position among all paragraphs); null for one added here. */
  src: number | null
  /** For an added paragraph: the file paragraph whose paragraph formatting it copies, if any. */
  inherit: number | null
  source: readonly Run[]
  text: string
  /** 0 for body text, 1–6 for a heading. */
  level: number
  role: 'title' | 'subtitle' | 'quote' | null
  list: { ordered: boolean; depth: number; group: string } | null
  align: 'start' | 'center' | 'end' | 'justify'
  /** A page break stands before this paragraph. */
  pageBreak: boolean
}

export interface DocCell {
  id: string
  /** Which table cell of the file this is; null in formats that are only read. */
  src: number | null
  blocks: DocBlock[]
  colSpan: number
  rowSpan: number
}

export interface DocTable {
  kind: 'table'
  id: string
  src: number | null
  rows: DocCell[][]
}

export type DocBlock = DocParagraph | DocTable

export interface TextDocument {
  kind: 'docx' | 'doc'
  readOnly: boolean
  /** The package the document was read from; saving rewrites only the main part. */
  archive: Archive | null
  part: string
  blocks: DocBlock[]
  title: string | null
  author: string | null
  /** Parts of the file this view doesn't draw (headers, footnotes, comments…). They are kept on save. */
  kept: string[]
  nextId: number
}

export const sourceText = (runs: readonly Run[]): string => runs.map((r) => r.text).join('')
export const runsOf = (p: DocParagraph): Run[] => spliceRuns(p.source, p.text)
export const isEdited = (p: DocParagraph): boolean => p.src === null || p.text !== sourceText(p.source)

// ── Reading ────────────────────────────────────────────────────────────────

interface Style {
  name: string
  basedOn: string | null
  outline: number | null
  bold: boolean | null
  italic: boolean | null
  numId: string | null
  ilvl: number | null
}

interface Context {
  rels: Map<string, Rel>
  archive: Archive
  styles: Map<string, Style>
  /** List id → whether each level is numbered. */
  lists: Map<string, boolean[]>
  paragraphs: Map<Element, number>
  tables: Map<Element, number>
  cells: Map<Element, number>
  ids: { next: number }
}

export function openDocx(bytes: Uint8Array): TextDocument {
  const archive = readZip(bytes, 'Word document')
  const part = mainPart(archive, 'Word document')
  const doc = xmlPart(archive, part, 'The document')
  const body = kid(doc?.documentElement, 'body')
  if (!doc || !body) throw new DocumentError('This Word document has no body text Astra can read.')

  const ctx = context(archive, part, doc)
  const blocks = readBlocks(body, ctx)
  const core = xmlPart(archive, 'docProps/core.xml')
  const meta = (name: string) => all(core, name)[0]?.textContent?.trim() || null

  const kept: string[] = []
  const types = new Set(relsOf(archive, part).map((r) => r.type))
  if (types.has('header') || types.has('footer')) kept.push('Headers and footers')
  if (types.has('footnotes') || types.has('endnotes')) kept.push('Footnotes and endnotes')
  if (types.has('comments')) kept.push('Comments')
  if (all(doc, 'del').length + all(doc, 'ins').length > 0) kept.push('Tracked changes')
  if (all(doc, 'txbxContent').length > 0) kept.push('Text boxes')
  if (entry(archive, 'word/vbaProject.bin')) kept.push('Macros (kept, never run)')

  return {
    kind: 'docx',
    readOnly: false,
    archive,
    part,
    blocks,
    title: meta('title'),
    author: meta('creator'),
    kept,
    nextId: ctx.ids.next,
  }
}

function context(archive: Archive, part: string, doc: Document): Context {
  const rels = relsOf(archive, part)
  const ns = doc.documentElement.namespaceURI
  const index = (name: string) =>
    new Map(
      all(doc, name)
        .filter((el) => el.namespaceURI === ns)
        .map((el, i) => [el, i] as const),
    )

  const styles = new Map<string, Style>()
  const stylesPart = rels.find((r) => r.type === 'styles')?.target
  for (const s of all(stylesPart ? xmlPart(archive, stylesPart) : null, 'style')) {
    const id = attrNs(s, 'styleId')
    if (!id) continue
    const pPr = kid(s, 'pPr')
    const rPr = kid(s, 'rPr')
    const outline = attrNs(kid(pPr, 'outlineLvl'), 'val')
    const numPr = kid(pPr, 'numPr')
    styles.set(id, {
      name: (attrNs(kid(s, 'name'), 'val') ?? id).toLowerCase(),
      basedOn: attrNs(kid(s, 'basedOn'), 'val'),
      outline: outline === null ? null : num(outline),
      bold: kid(rPr, 'b') ? isOn(kid(rPr, 'b')) : null,
      italic: kid(rPr, 'i') ? isOn(kid(rPr, 'i')) : null,
      numId: attrNs(kid(numPr, 'numId'), 'val'),
      ilvl: kid(numPr, 'ilvl') ? num(attrNs(kid(numPr, 'ilvl'), 'val')) : null,
    })
  }

  const lists = new Map<string, boolean[]>()
  const numberingPart = rels.find((r) => r.type === 'numbering')?.target
  const numbering = numberingPart ? xmlPart(archive, numberingPart) : null
  const abstracts = new Map<string, boolean[]>()
  for (const a of all(numbering, 'abstractNum')) {
    const levels: boolean[] = []
    for (const lvl of kids(a, 'lvl')) {
      levels[num(attrNs(lvl, 'ilvl'))] = attrNs(kid(lvl, 'numFmt'), 'val') !== 'bullet'
    }
    abstracts.set(attrNs(a, 'abstractNumId') ?? '', levels)
  }
  for (const n of all(numbering, 'num')) {
    const levels = [...(abstracts.get(attrNs(kid(n, 'abstractNumId'), 'val') ?? '') ?? [])]
    for (const o of kids(n, 'lvlOverride')) {
      const fmt = kid(o, 'lvl', 'numFmt')
      if (fmt) levels[num(attrNs(o, 'ilvl'))] = attrNs(fmt, 'val') !== 'bullet'
    }
    lists.set(attrNs(n, 'numId') ?? '', levels)
  }

  return {
    rels: new Map(rels.map((r) => [r.id, r])),
    archive,
    styles,
    lists,
    paragraphs: index('p'),
    tables: index('tbl'),
    cells: index('tc'),
    ids: { next: 1 },
  }
}

const nextId = (ctx: Context, prefix: string) => `${prefix}${ctx.ids.next++}`

/** The block-level children of a body or a table cell: paragraphs, tables, and what content controls wrap. */
function blockElements(container: Element): Element[] {
  const out: Element[] = []
  for (const el of kids(container)) {
    if (el.localName === 'p' || el.localName === 'tbl') out.push(el)
    else if (el.localName === 'sdt') out.push(...blockElements(kid(el, 'sdtContent') ?? el))
    else if (el.localName === 'customXml' || el.localName === 'smartTag') out.push(...blockElements(el))
  }
  return out
}

function readBlocks(container: Element, ctx: Context): DocBlock[] {
  return blockElements(container).map((el) =>
    el.localName === 'p' ? readParagraph(el, ctx) : readTable(el, ctx),
  )
}

function readTable(tbl: Element, ctx: Context): DocTable {
  const rows: DocCell[][] = []
  // Vertically merged cells: the cell that starts a merge, by column, so continuations extend its span.
  const open = new Map<number, DocCell>()
  for (const tr of kids(tbl, 'tr')) {
    const row: DocCell[] = []
    let col = 0
    const cellsOf = (el: Element): Element[] =>
      kids(el).flatMap((c) =>
        c.localName === 'tc' ? [c] : c.localName === 'sdt' ? cellsOf(kid(c, 'sdtContent') ?? c) : [],
      )
    for (const tc of cellsOf(tr)) {
      const pr = kid(tc, 'tcPr')
      const colSpan = Math.max(1, num(attrNs(kid(pr, 'gridSpan'), 'val'), 1))
      const merge = kid(pr, 'vMerge')
      const continues = merge !== null && attrNs(merge, 'val') !== 'restart'
      const above = open.get(col)
      if (continues && above) {
        above.rowSpan += 1
      } else {
        const cell: DocCell = {
          id: nextId(ctx, 'c'),
          src: ctx.cells.get(tc) ?? null,
          blocks: readBlocks(tc, ctx),
          colSpan,
          rowSpan: 1,
        }
        row.push(cell)
        if (merge) open.set(col, cell)
        else open.delete(col)
      }
      col += colSpan
    }
    rows.push(row)
  }
  return { kind: 'table', id: nextId(ctx, 't'), src: ctx.tables.get(tbl) ?? null, rows }
}

function styleChain(ctx: Context, id: string | null): Style[] {
  const out: Style[] = []
  for (let s = id ? ctx.styles.get(id) : undefined; s && out.length < 16; ) {
    out.push(s)
    s = s.basedOn ? ctx.styles.get(s.basedOn) : undefined
  }
  return out
}

function readParagraph(p: Element, ctx: Context): DocParagraph {
  const pPr = kid(p, 'pPr')
  const chain = styleChain(ctx, attrNs(kid(pPr, 'pStyle'), 'val'))
  const named = (re: RegExp) => chain.find((s) => re.test(s.name))

  let level = 0
  const outline = attrNs(kid(pPr, 'outlineLvl'), 'val')
  const heading = named(/^heading [1-9]$/)
  if (heading) level = Number(heading.name.slice(8))
  else if (outline !== null && num(outline) < 9) level = num(outline) + 1
  else {
    const fromStyle = chain.find((s) => s.outline !== null)?.outline
    if (fromStyle != null && fromStyle < 9) level = fromStyle + 1
  }
  const role = named(/^title$/) ? 'title' : named(/^subtitle$/) ? 'subtitle' : named(/quote/) ? 'quote' : null

  const numPr = kid(pPr, 'numPr')
  const numId = attrNs(kid(numPr, 'numId'), 'val') ?? chain.find((s) => s.numId)?.numId ?? null
  const depth = kid(numPr, 'ilvl')
    ? num(attrNs(kid(numPr, 'ilvl'), 'val'))
    : (chain.find((s) => s.ilvl !== null)?.ilvl ?? 0)
  const list =
    numId && numId !== '0' && level === 0
      ? { ordered: ctx.lists.get(numId)?.[depth] ?? false, depth, group: numId }
      : null

  const jc = attrNs(kid(pPr, 'jc'), 'val')
  const align =
    jc === 'center' ? 'center' : jc === 'right' || jc === 'end' ? 'end' : jc === 'both' ? 'justify' : 'start'

  const styled = {
    bold: chain.find((s) => s.bold !== null)?.bold ?? false,
    italic: chain.find((s) => s.italic !== null)?.italic ?? false,
  }
  const source: Run[] = []
  let pageBreak = isOn(kid(pPr, 'pageBreakBefore'))
  walkRuns(p, null, (r, link) => {
    const rPr = kid(r, 'rPr')
    const character = styleChain(ctx, attrNs(kid(rPr, 'rStyle'), 'val'))
    const flag = (name: 'b' | 'i', inherited: boolean) =>
      kid(rPr, name)
        ? isOn(kid(rPr, name))
        : (character.find((s) => (name === 'b' ? s.bold : s.italic) !== null)?.[
            name === 'b' ? 'bold' : 'italic'
          ] ?? inherited)
    const vert = attrNs(kid(rPr, 'vertAlign'), 'val')
    const format: Omit<Run, 'text'> = {}
    // Headings are drawn as headings; their style's own bold isn't repeated on every run.
    if (flag('b', level === 0 && styled.bold)) format.bold = true
    if (flag('i', level === 0 && styled.italic)) format.italic = true
    if (isOn(kid(rPr, 'u'))) format.underline = true
    if (isOn(kid(rPr, 'strike')) || isOn(kid(rPr, 'dstrike'))) format.strike = true
    if (vert === 'superscript') format.script = 'super'
    if (vert === 'subscript') format.script = 'sub'
    const href = link ? linkTarget(link, ctx) : null
    if (href) format.link = href
    for (const c of kids(r)) {
      const fixed = fixedChar(c)
      if (c.localName === 't') source.push({ ...format, text: c.textContent ?? '' })
      else if (fixed) source.push({ ...format, text: fixed, fixed: true })
      else if (c.localName === 'br' && attrNs(c, 'type') === 'page') pageBreak = true
      else if (c.localName === 'drawing' || c.localName === 'pict') {
        const image = readImage(c, ctx)
        if (image) source.push({ text: '', image })
      }
    }
  })

  return {
    kind: 'paragraph',
    id: nextId(ctx, 'p'),
    src: ctx.paragraphs.get(p) ?? null,
    inherit: null,
    source,
    text: sourceText(source),
    level: Math.min(level, 6),
    role,
    list,
    align,
    pageBreak,
  }
}

/** The character a run child stands for when it is an element rather than text. */
function fixedChar(el: Element): string | null {
  switch (el.localName) {
    case 'tab':
      return '\t'
    case 'br':
      return attrNs(el, 'type') === null || attrNs(el, 'type') === 'textWrapping' ? '\n' : null
    case 'cr':
      return '\n'
    case 'noBreakHyphen':
      return '‑'
    default:
      return null
  }
}

/** Visits a paragraph's runs in reading order, through hyperlinks, insertions and content controls. */
function walkRuns(el: Element, link: Element | null, visit: (run: Element, link: Element | null) => void) {
  for (const c of kids(el)) {
    switch (c.localName) {
      case 'r':
        visit(c, link)
        break
      case 'hyperlink':
        walkRuns(c, c, visit)
        break
      case 'ins':
      case 'smartTag':
      case 'fldSimple':
      case 'customXml':
        walkRuns(c, link, visit)
        break
      case 'sdt':
        walkRuns(kid(c, 'sdtContent') ?? c, link, visit)
        break
      default:
        // Deleted text (w:del), bookmarks and proofing marks carry nothing to read.
        break
    }
  }
}

/** Only web and mail links are followed; anything else (files, scripts) stays plain text. */
export function safeHref(target: string): string | null {
  return /^(https?:|mailto:)/i.test(target.trim()) ? target.trim() : null
}

function linkTarget(link: Element, ctx: Context): string | null {
  const rel = ctx.rels.get(attrNs(link, 'id') ?? '')
  return rel?.external ? safeHref(rel.target) : null
}

function readImage(holder: Element, ctx: Context): Run['image'] | null {
  const blip = all(holder, 'blip')[0] ?? all(holder, 'imagedata')[0]
  if (!blip) return null
  const rel = ctx.rels.get(attrNs(blip, 'embed') ?? attrNs(blip, 'id') ?? '')
  const extent = all(holder, 'extent')[0]
  const props = all(holder, 'docPr')[0]
  const data = rel && !rel.external ? entry(ctx.archive, rel.target) : null
  const mime = rel ? imageMime(rel.target) : null
  return {
    src: data && mime ? dataUrl(data, mime) : null,
    alt: props?.getAttribute('descr') || props?.getAttribute('name') || 'Picture',
    // English Metric Units: 9525 to a CSS pixel.
    width: Math.round(num(extent?.getAttribute('cx')) / 9525),
    height: Math.round(num(extent?.getAttribute('cy')) / 9525),
  }
}

// ── Editing ────────────────────────────────────────────────────────────────

/** Replaces the block list that holds `id` (the body, or a table cell) with what `change` returns. */
function inContainer(
  blocks: DocBlock[],
  id: string,
  change: (blocks: DocBlock[], index: number) => DocBlock[] | null,
): DocBlock[] | null {
  const at = blocks.findIndex((b) => b.id === id)
  if (at >= 0) return change(blocks, at)
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as DocBlock
    if (b.kind !== 'table') continue
    for (let r = 0; r < b.rows.length; r++) {
      const row = b.rows[r] as DocCell[]
      for (let c = 0; c < row.length; c++) {
        const cell = row[c] as DocCell
        const next = inContainer(cell.blocks, id, change)
        if (!next) continue
        const rows = b.rows.map((cells, ri) =>
          ri === r ? cells.map((x, ci) => (ci === c ? { ...x, blocks: next } : x)) : cells,
        )
        return blocks.map((x, bi) => (bi === i ? { ...b, rows } : x))
      }
    }
  }
  return null
}

function edit(
  doc: TextDocument,
  id: string,
  change: (blocks: DocBlock[], index: number) => DocBlock[] | null,
  ids = 0,
): TextDocument {
  const blocks = inContainer(doc.blocks, id, change)
  return blocks ? { ...doc, blocks, nextId: doc.nextId + ids } : doc
}

export function setParagraphText(doc: TextDocument, id: string, text: string): TextDocument {
  return edit(doc, id, (blocks, i) => {
    const p = blocks[i] as DocBlock
    if (p.kind !== 'paragraph' || p.text === text) return null
    return blocks.map((b, bi) => (bi === i ? { ...p, text } : b))
  })
}

/** Splits a paragraph in two at `at`. Returns the document and the id of the new second paragraph. */
export function splitParagraph(doc: TextDocument, id: string, at: number): { doc: TextDocument; id: string } {
  const newId = `p${doc.nextId}`
  const next = edit(
    doc,
    id,
    (blocks, i) => {
      const p = blocks[i] as DocBlock
      if (p.kind !== 'paragraph') return null
      // Text after a heading is body text, as in Word; anything else carries its formatting on.
      const body = p.level === 0 && p.role === null
      const second: DocParagraph = {
        kind: 'paragraph',
        id: newId,
        src: null,
        inherit: body ? (p.src ?? p.inherit) : null,
        source: [],
        text: p.text.slice(at),
        level: 0,
        role: null,
        list: body ? p.list : null,
        align: body ? p.align : 'start',
        pageBreak: false,
      }
      return [...blocks.slice(0, i), { ...p, text: p.text.slice(0, at) }, second, ...blocks.slice(i + 1)]
    },
    1,
  )
  return { doc: next, id: newId }
}

/**
 * Joins a paragraph onto the one before it (Backspace at its start). Returns the paragraph that remains and
 * where the caret belongs, or null when there is nothing before it to join.
 */
export function joinParagraph(
  doc: TextDocument,
  id: string,
): { doc: TextDocument; id: string; caret: number } | null {
  let result: { id: string; caret: number } | null = null
  const next = edit(doc, id, (blocks, i) => {
    const p = blocks[i] as DocBlock
    const before = blocks[i - 1]
    if (p.kind !== 'paragraph' || before?.kind !== 'paragraph') return null
    if (before.text === '') {
      result = { id: p.id, caret: 0 }
      return blocks.filter((_, bi) => bi !== i - 1)
    }
    result = { id: before.id, caret: before.text.length }
    return [...blocks.slice(0, i - 1), { ...before, text: before.text + p.text }, ...blocks.slice(i + 1)]
  })
  const done = result as { id: string; caret: number } | null
  return done ? { doc: next, ...done } : null
}

/** Every paragraph, in reading order, including those in tables. */
export function paragraphs(blocks: readonly DocBlock[]): DocParagraph[] {
  return blocks.flatMap((b) =>
    b.kind === 'paragraph' ? [b] : b.rows.flatMap((row) => row.flatMap((cell) => paragraphs(cell.blocks))),
  )
}

/** List markers by paragraph id: bullets, and running numbers that restart when a list is interrupted. */
export function listMarkers(blocks: readonly DocBlock[]): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (list: readonly DocBlock[]) => {
    let counters: number[] = []
    let group: string | null = null
    for (const b of list) {
      if (b.kind === 'table') {
        for (const row of b.rows) for (const cell of row) walk(cell.blocks)
        continue
      }
      if (!b.list) {
        // A heading or body paragraph between items doesn't restart Word's numbering; a new list does.
        continue
      }
      if (b.list.group !== group) {
        group = b.list.group
        counters = []
      }
      counters.length = b.list.depth + 1
      counters[b.list.depth] = (counters[b.list.depth] ?? 0) + 1
      out.set(b.id, b.list.ordered ? `${counters[b.list.depth]}.` : b.list.depth % 2 === 0 ? '•' : '◦')
    }
  }
  walk(blocks)
  return out
}

// ── Writing ────────────────────────────────────────────────────────────────

const XML_NS = 'http://www.w3.org/XML/1998/namespace'

const wordDialect: ParagraphDialect = {
  segments(p) {
    const out: { el: Element; text: string; fixed: boolean }[] = []
    walkRuns(p, null, (r) => {
      for (const c of kids(r)) {
        const fixed = fixedChar(c)
        if (c.localName === 't') out.push({ el: c, text: c.textContent ?? '', fixed: false })
        else if (fixed) out.push({ el: c, text: fixed, fixed: true })
      }
    })
    return out
  },
  setText(el, text) {
    el.textContent = text
    el.setAttributeNS(XML_NS, 'xml:space', 'preserve')
  },
  insertRun(p, before, text) {
    const run = make(p, 'r')
    // New text is formatted like the text before it; in an empty paragraph, like its paragraph mark.
    const beforeRun = before?.parentElement ?? null
    const runs: Element[] = []
    walkRuns(p, null, (r) => runs.push(r))
    const at = beforeRun ? runs.indexOf(beforeRun) : runs.length
    const model = kid(runs[at - 1], 'rPr') ?? (runs.length === 0 ? kid(p, 'pPr', 'rPr') : null)
    if (model) {
      const rPr = model.cloneNode(true) as Element
      for (const c of kids(rPr)) if (['ins', 'del', 'rPrChange'].includes(c.localName)) c.remove()
      run.appendChild(rPr)
    }
    const t = make(p, 't')
    t.textContent = text
    t.setAttributeNS(XML_NS, 'xml:space', 'preserve')
    run.appendChild(t)
    if (beforeRun?.parentNode) beforeRun.parentNode.insertBefore(run, beforeRun)
    else p.appendChild(run)
  },
  remove(el) {
    el.remove()
  },
}

/**
 * The document as a .docx file. Only the main part is rewritten, and inside it only the paragraphs that
 * changed: styles, pictures, headers, comments and every other part are carried over untouched.
 */
export function saveDocx(model: TextDocument): Uint8Array {
  if (!model.archive) throw new DocumentError('This document can only be read.')
  const doc = xmlPart(model.archive, model.part, 'The document')
  const body = kid(doc?.documentElement, 'body')
  if (!doc || !body) throw new DocumentError('This Word document has no body text Astra can read.')
  const ns = doc.documentElement.namespaceURI
  const of = (name: string) => all(doc, name).filter((el) => el.namespaceURI === ns)
  const sourceParagraphs = of('p')
  const sourceTables = of('tbl')
  const sourceCells = of('tc')

  // The paragraphs this view knew about; any of them missing from the model was deleted here.
  const known = new Set<Element>()
  const collect = (container: Element) => {
    for (const el of blockElements(container)) {
      if (el.localName === 'p') known.add(el)
      else for (const tc of all(el, 'tc')) if (tc.namespaceURI === ns) collect(tc)
    }
  }
  collect(body)

  const kept = new Set<Element>()
  const place = (blocks: readonly DocBlock[], container: Element) => {
    let previous: Element | null = null
    for (const b of blocks) {
      let el: Element | undefined
      if (b.kind === 'table') {
        el = b.src === null ? undefined : sourceTables[b.src]
        for (const row of b.rows) {
          for (const cell of row) {
            const tc = cell.src === null ? undefined : sourceCells[cell.src]
            if (tc) place(cell.blocks, tc)
          }
        }
      } else if (b.src !== null) {
        el = sourceParagraphs[b.src]
        if (el && b.text !== sourceText(b.source)) applyText(el, b.text, wordDialect)
      } else {
        el = make(body, 'p')
        const like = b.inherit === null ? null : kid(sourceParagraphs[b.inherit], 'pPr')
        if (like) {
          const pPr = like.cloneNode(true) as Element
          for (const c of kids(pPr)) {
            if (['sectPr', 'pageBreakBefore', 'pPrChange'].includes(c.localName)) c.remove()
          }
          el.appendChild(pPr)
        }
        if (b.text !== '') wordDialect.insertRun(el, null, b.text)
        if (previous?.parentNode) previous.parentNode.insertBefore(el, previous.nextSibling)
        else {
          // First in its container: before whatever was first, and before the body's section settings.
          const first = blockElements(container)[0] ?? kid(container, 'sectPr')
          if (first?.parentNode) first.parentNode.insertBefore(el, first)
          else container.appendChild(el)
        }
      }
      if (el) {
        kept.add(el)
        previous = el
      }
    }
  }
  place(model.blocks, body)

  for (const p of known) {
    if (kept.has(p)) continue
    // A paragraph that carries a section's page settings stays, emptied, so the layout survives.
    if (kid(p, 'pPr', 'sectPr')) applyText(p, '', wordDialect)
    else {
      const parent = p.parentElement
      p.remove()
      if (parent?.localName === 'tc' && kids(parent, 'p').length === 0) parent.appendChild(make(body, 'p'))
    }
  }

  const archive: Archive = new Map(model.archive)
  archive.set(model.part, serializeXml(doc))
  return writeZip(archive)
}
