import { DocumentError, dataUrl, imageMime } from './bytes'
import { safeHref } from './docx'
import { mainPart, type Rel, relsOf, xmlPart } from './opc'
import { applyText, type ParagraphDialect, type Run, spliceRuns } from './para'
import { all, attr, attrNs, kid, kids, make, num, serializeXml } from './xml'
import { type Archive, entry, readZip, writeZip } from './zip'

/** A rectangle on the slide, in CSS pixels (the file's units are EMU, 9525 to a pixel). */
export interface Box {
  x: number
  y: number
  w: number
  h: number
  /** Clockwise rotation in degrees. */
  rotation: number
}

export interface SlideParagraph {
  id: string
  /** Which paragraph of the slide's part this is; null for one added here. */
  src: number | null
  /** For an added paragraph: the file paragraph whose formatting it copies. */
  inherit: number | null
  source: readonly Run[]
  text: string
  level: number
  /** The bullet drawn before the paragraph: a character, `#` for a running number, or none. */
  bullet: string | null
  align: 'start' | 'center' | 'end' | 'justify'
  /** The paragraph's own size, weight and colour, for text typed into it. */
  size: number
  bold: boolean
  color: string
}

export interface TextBody {
  paragraphs: SlideParagraph[]
  anchor: 'top' | 'middle' | 'bottom'
}

export type SlideShape =
  | {
      kind: 'text'
      id: string
      /** Null in an outline (a deck read without its layout). */
      box: Box | null
      body: TextBody
      role: 'title' | 'subtitle' | 'body' | 'other'
      fill: string | null
      line: string | null
      shape: 'rect' | 'round' | 'ellipse'
      /** Part of the slide's master or layout: drawn, not edited. */
      locked: boolean
    }
  | { kind: 'image'; id: string; box: Box; src: string | null; alt: string }
  | {
      kind: 'table'
      id: string
      box: Box
      widths: number[]
      rows: {
        height: number
        cells: { body: TextBody; fill: string | null; colSpan: number; rowSpan: number }[]
      }[]
      locked: boolean
    }
  | { kind: 'object'; id: string; box: Box; label: string }

export interface Slide {
  part: string
  title: string
  background: string
  backgroundImage: string | null
  /** What the master and the layout draw behind the slide's own shapes. */
  backdrop: SlideShape[]
  shapes: SlideShape[]
  notes: string[]
  hidden: boolean
  /** The file paragraphs this view read, so the ones deleted here can be told from the ones never shown. */
  known: readonly number[]
}

export interface Deck {
  kind: 'pptx' | 'ppt'
  readOnly: boolean
  archive: Archive | null
  width: number
  height: number
  slides: Slide[]
  /** Parts of the file the slides don't draw. They are kept on save. */
  kept: string[]
  nextId: number
}

export const runsOfSlide = (p: SlideParagraph): Run[] => spliceRuns(p.source, p.text)
const EMU = 9525
const px = (emu: string | null | undefined) => num(emu) / EMU

// ── Colours ────────────────────────────────────────────────────────────────

interface Palette {
  scheme: Map<string, string>
  /** The master's mapping of logical names (bg1, tx1) onto the scheme (lt1, dk1). */
  map: Map<string, string>
}

const PRESETS: Record<string, string> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  gray: '#808080',
  grey: '#808080',
  orange: '#ffa500',
}

const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
const hex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((c) => clamp(c).toString(16).padStart(2, '0')).join('')}`

/** The colour a fill or text element names, with the common adjustments applied; null when it names none. */
function colorOf(holder: Element | null | undefined, palette: Palette): string | null {
  const el = kids(holder).find((c) => /Clr$/.test(c.localName))
  if (!el) return null
  let base: string | null = null
  const val = attr(el, 'val') ?? ''
  if (el.localName === 'srgbClr') base = `#${val.toLowerCase()}`
  else if (el.localName === 'sysClr') base = `#${(attr(el, 'lastClr') ?? '000000').toLowerCase()}`
  else if (el.localName === 'prstClr') base = PRESETS[val] ?? null
  else if (el.localName === 'schemeClr') base = palette.scheme.get(palette.map.get(val) ?? val) ?? null
  if (!base || !/^#[0-9a-f]{6}$/.test(base)) return null
  let [r, g, b] = [1, 3, 5].map((i) => Number.parseInt((base as string).slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ]
  for (const mod of kids(el)) {
    const k = num(attr(mod, 'val')) / 100000
    if (mod.localName === 'lumMod') [r, g, b] = [r * k, g * k, b * k]
    else if (mod.localName === 'lumOff' || mod.localName === 'tint') {
      const t = mod.localName === 'tint' ? 1 - k : k
      ;[r, g, b] = [r + (255 - r) * t, g + (255 - g) * t, b + (255 - b) * t]
    } else if (mod.localName === 'shade') [r, g, b] = [r * k, g * k, b * k]
  }
  return hex(r, g, b)
}

function fillOf(pr: Element | null, palette: Palette): string | null | undefined {
  if (!pr) return undefined
  if (kid(pr, 'noFill')) return null
  const solid = kid(pr, 'solidFill')
  if (solid) return colorOf(solid, palette)
  const stop = kid(pr, 'gradFill', 'gsLst', 'gs')
  if (stop) return colorOf(stop, palette)
  return undefined
}

// ── Reading ────────────────────────────────────────────────────────────────

interface PartContext {
  archive: Archive
  part: string
  rels: Map<string, Rel>
  palette: Palette
  /** Text defaults that apply after a shape's own: placeholder styles of the layout and master, then theme. */
  master: Element | null
  layout: Element | null
  defaults: Element | null
  ids: { next: number }
  paragraphs: Map<Element, number>
  known: number[]
  locked: boolean
}

const isDrawing = (el: Element) => /drawingml\/(2006\/)?main$/.test(el.namespaceURI ?? '')
const drawingParagraphs = (doc: Document) => all(doc, 'p').filter(isDrawing)

export function openPptx(bytes: Uint8Array): Deck {
  const archive = readZip(bytes, 'presentation')
  const part = mainPart(archive, 'presentation')
  const doc = xmlPart(archive, part, 'The presentation')
  if (!doc) throw new DocumentError('This presentation has no slides Astra can read.')
  const rels = relsOf(archive, part)
  const size = all(doc, 'sldSz')[0]
  const deck: Deck = {
    kind: 'pptx',
    readOnly: false,
    archive,
    width: px(attr(size, 'cx')) || 1280,
    height: px(attr(size, 'cy')) || 720,
    slides: [],
    kept: [],
    nextId: 1,
  }
  const ids = { next: 1 }
  const defaults = all(doc, 'defaultTextStyle')[0] ?? null
  const kept = new Set<string>(['Animations and transitions'])

  for (const sldId of all(doc, 'sldId')) {
    const rel = rels.find((r) => r.id === attrNs(sldId, 'id'))
    const slideDoc = rel ? xmlPart(archive, rel.target, 'A slide') : null
    if (!rel || !slideDoc) continue
    const slideRels = relsOf(archive, rel.target)
    const layoutPart = slideRels.find((r) => r.type === 'slideLayout')?.target
    const layoutDoc = layoutPart ? xmlPart(archive, layoutPart) : null
    const masterPart = layoutPart
      ? relsOf(archive, layoutPart).find((r) => r.type === 'slideMaster')?.target
      : undefined
    const masterDoc = masterPart ? xmlPart(archive, masterPart) : null
    const themePart = masterPart
      ? relsOf(archive, masterPart).find((r) => r.type === 'theme')?.target
      : undefined
    const palette = readPalette(themePart ? xmlPart(archive, themePart) : null, masterDoc)

    const context = (p: string, d: Document, locked: boolean): PartContext => ({
      archive,
      part: p,
      rels: new Map(relsOf(archive, p).map((r) => [r.id, r])),
      palette,
      master: masterDoc?.documentElement ?? null,
      layout: layoutDoc?.documentElement ?? null,
      defaults,
      ids,
      paragraphs: new Map(drawingParagraphs(d).map((el, i) => [el, i] as const)),
      known: [],
      locked,
    })

    const ctx = context(rel.target, slideDoc, false)
    const shapes = readTree(all(slideDoc, 'spTree')[0], ctx, null)
    // The master's and layout's own artwork (not their placeholders) shows through on every slide.
    const backdrop: SlideShape[] = []
    const showMaster = attr(layoutDoc?.documentElement, 'showMasterSp') !== '0'
    for (const [p, d, show] of [
      [masterPart, masterDoc, showMaster && attr(slideDoc.documentElement, 'showMasterSp') !== '0'],
      [layoutPart, layoutDoc, attr(slideDoc.documentElement, 'showMasterSp') !== '0'],
    ] as const) {
      if (!p || !d || !show) continue
      const inherited = context(p, d, true)
      inherited.layout = null
      backdrop.push(...readTree(all(d, 'spTree')[0], inherited, null))
    }

    const bg = [slideDoc, layoutDoc, masterDoc]
      .map((d) =>
        d
          ? background(
              d,
              palette,
              archive,
              d === slideDoc ? rel.target : d === layoutDoc ? layoutPart : masterPart,
            )
          : null,
      )
      .find((b) => b !== null)
    const notesPart = slideRels.find((r) => r.type === 'notesSlide')?.target
    const notes = notesPart ? readNotes(xmlPart(archive, notesPart)) : []
    const titled =
      shapes.find((s) => s.kind === 'text' && s.role === 'title') ?? shapes.find((s) => s.kind === 'text')
    const title =
      titled?.kind === 'text'
        ? titled.body.paragraphs
            .map((p) => p.text)
            .join(' ')
            .trim()
        : ''

    if (all(slideDoc, 'graphicFrame').some((g) => !all(g, 'tbl').length))
      kept.add('Charts, diagrams and embedded objects')
    if (all(slideDoc, 'cxnSp').length > 0) kept.add('Connector lines')
    if (slideRels.some((r) => r.type === 'comments')) kept.add('Comments')
    if (slideRels.some((r) => r.type === 'video' || r.type === 'audio' || r.type === 'media'))
      kept.add('Audio and video')

    deck.slides.push({
      part: rel.target,
      title,
      background: bg?.color ?? '#ffffff',
      backgroundImage: bg?.image ?? null,
      backdrop,
      shapes,
      notes,
      hidden: attr(slideDoc.documentElement, 'show') === '0',
      known: ctx.known,
    })
  }
  if (deck.slides.length === 0) throw new DocumentError('This presentation has no slides Astra can read.')
  if (entry(archive, 'ppt/vbaProject.bin')) kept.add('Macros (kept, never run)')
  deck.kept = [...kept]
  deck.nextId = ids.next
  return deck
}

function readPalette(theme: Document | null, master: Document | null): Palette {
  const scheme = new Map<string, string>()
  for (const c of kids(all(theme, 'clrScheme')[0])) {
    const color = colorOf(c, { scheme: new Map(), map: new Map() })
    if (color) scheme.set(c.localName, color)
  }
  const map = new Map<string, string>()
  const clrMap = all(master, 'clrMap')[0]
  for (const a of Array.from(clrMap?.attributes ?? [])) map.set(a.name, a.value)
  if (!clrMap) {
    for (const [k, v] of [
      ['bg1', 'lt1'],
      ['tx1', 'dk1'],
      ['bg2', 'lt2'],
      ['tx2', 'dk2'],
    ] as const)
      map.set(k, v)
  }
  return { scheme, map }
}

function background(
  doc: Document,
  palette: Palette,
  archive: Archive,
  part: string | undefined,
): { color: string | null; image: string | null } | null {
  const bg = all(doc, 'bg')[0]
  if (!bg) return null
  const pr = kid(bg, 'bgPr')
  const blip = all(pr, 'blip')[0]
  let image: string | null = null
  if (blip && part) {
    const rel = relsOf(archive, part).find((r) => r.id === attrNs(blip, 'embed'))
    const data = rel ? entry(archive, rel.target) : null
    const mime = rel ? imageMime(rel.target) : null
    if (data && mime) image = dataUrl(data, mime)
  }
  const color = fillOf(pr, palette) ?? colorOf(kid(bg, 'bgRef'), palette)
  return color || image ? { color: color ?? null, image } : null
}

function readNotes(doc: Document | null): string[] {
  for (const sp of all(doc, 'sp')) {
    if (attr(all(sp, 'ph')[0], 'type') !== 'body') continue
    return all(sp, 'p')
      .filter(isDrawing)
      .map((p) =>
        paragraphSegments(p)
          .map((s) => s.text)
          .join(''),
      )
      .filter((t) => t.trim() !== '')
  }
  return []
}

/** Maps a child's coordinates through its group's transform. */
type Transform = (b: Box) => Box

function boxOf(xfrm: Element | null, transform: Transform | null): Box | null {
  const off = kid(xfrm, 'off')
  const ext = kid(xfrm, 'ext')
  if (!off || !ext) return null
  const box = {
    x: px(attr(off, 'x')),
    y: px(attr(off, 'y')),
    w: px(attr(ext, 'cx')),
    h: px(attr(ext, 'cy')),
    rotation: num(attr(xfrm, 'rot')) / 60000,
  }
  return transform ? transform(box) : box
}

function readTree(
  tree: Element | null | undefined,
  ctx: PartContext,
  transform: Transform | null,
): SlideShape[] {
  const out: SlideShape[] = []
  for (const el of kids(tree)) {
    switch (el.localName) {
      case 'sp': {
        const shape = readShape(el, ctx, transform)
        if (shape) out.push(shape)
        break
      }
      case 'pic': {
        const box = boxOf(kid(el, 'spPr', 'xfrm'), transform)
        if (!box) break
        const rel = ctx.rels.get(attrNs(all(el, 'blip')[0], 'embed') ?? '')
        const data = rel && !rel.external ? entry(ctx.archive, rel.target) : null
        const mime = rel ? imageMime(rel.target) : null
        const props = all(el, 'cNvPr')[0]
        out.push({
          kind: 'image',
          id: `s${ctx.ids.next++}`,
          box,
          src: data && mime ? dataUrl(data, mime) : null,
          alt: attr(props, 'descr') || attr(props, 'name') || 'Picture',
        })
        break
      }
      case 'graphicFrame': {
        const box = boxOf(kid(el, 'xfrm'), transform)
        if (!box) break
        const tbl = all(el, 'tbl')[0]
        if (tbl) out.push(readTable(tbl, box, ctx))
        else {
          const uri = attr(all(el, 'graphicData')[0], 'uri') ?? ''
          const label = uri.includes('chart')
            ? 'CHART'
            : uri.includes('diagram')
              ? 'DIAGRAM'
              : 'EMBEDDED OBJECT'
          out.push({ kind: 'object', id: `s${ctx.ids.next++}`, box, label })
        }
        break
      }
      case 'grpSp': {
        const xfrm = kid(el, 'grpSpPr', 'xfrm')
        const outer = boxOf(xfrm, transform)
        const chOff = kid(xfrm, 'chOff')
        const chExt = kid(xfrm, 'chExt')
        let inner: Transform | null = transform
        if (outer && chOff && chExt) {
          const sx = outer.w / (px(attr(chExt, 'cx')) || outer.w || 1)
          const sy = outer.h / (px(attr(chExt, 'cy')) || outer.h || 1)
          const ox = px(attr(chOff, 'x'))
          const oy = px(attr(chOff, 'y'))
          inner = (b) => ({
            ...b,
            x: outer.x + (b.x - ox) * sx,
            y: outer.y + (b.y - oy) * sy,
            w: b.w * sx,
            h: b.h * sy,
          })
        }
        out.push(...readTree(el, ctx, inner))
        break
      }
      default:
        break
    }
  }
  return out
}

/** The placeholder of `root` (a layout or master) that a slide's placeholder inherits from. */
function inheritedPlaceholder(root: Element | null, ph: Element | null): Element | null {
  if (!root || !ph) return null
  const type = attr(ph, 'type') ?? 'body'
  const idx = attr(ph, 'idx')
  const family = (t: string) => (t === 'ctrTitle' ? 'title' : t === 'subTitle' ? 'body' : t)
  const candidates = all(root, 'sp')
    .map((sp) => ({ sp, ph: all(kid(sp, 'nvSpPr'), 'ph')[0] }))
    .filter((c) => c.ph)
  const byIdx = idx !== null ? candidates.find((c) => attr(c.ph, 'idx') === idx) : undefined
  const byType = candidates.find((c) => (attr(c.ph, 'type') ?? 'body') === type)
  const byFamily = candidates.find((c) => family(attr(c.ph, 'type') ?? 'body') === family(type))
  return (byIdx ?? byType ?? byFamily)?.sp ?? null
}

function readShape(sp: Element, ctx: PartContext, transform: Transform | null): SlideShape | null {
  const ph = all(kid(sp, 'nvSpPr'), 'ph')[0] ?? null
  // A master's or layout's placeholders are templates for slides, not artwork drawn on them.
  if (ctx.locked && ph) return null
  const fromLayout = inheritedPlaceholder(ctx.layout, ph)
  const fromMaster = inheritedPlaceholder(
    ctx.master,
    fromLayout ? (all(kid(fromLayout, 'nvSpPr'), 'ph')[0] ?? ph) : ph,
  )
  const spPr = kid(sp, 'spPr')
  const box =
    boxOf(kid(spPr, 'xfrm'), transform) ??
    boxOf(kid(fromLayout, 'spPr', 'xfrm'), null) ??
    boxOf(kid(fromMaster, 'spPr', 'xfrm'), null)
  const txBody = kid(sp, 'txBody')
  if (!box) return null

  const type = ph ? (attr(ph, 'type') ?? 'body') : null
  const role =
    type === 'title' || type === 'ctrTitle'
      ? 'title'
      : type === 'subTitle'
        ? 'subtitle'
        : type === null
          ? 'other'
          : ['body', 'obj'].includes(type)
            ? 'body'
            : 'other'
  // Date, footer and slide-number placeholders are furniture; skip the empty ones.
  if (
    ph &&
    ['dt', 'ftr', 'sldNum', 'hdr'].includes(type ?? '') &&
    !all(txBody, 't').some((t) => t.textContent)
  )
    return null

  const style = kid(sp, 'style')
  const fill = fillOf(spPr, ctx.palette)
  const styleFill =
    num(attr(kid(style, 'fillRef'), 'idx')) > 0 ? colorOf(kid(style, 'fillRef'), ctx.palette) : null
  const ln = kid(spPr, 'ln')
  const line = ln ? fillOf(ln, ctx.palette) : undefined
  const styleLine =
    num(attr(kid(style, 'lnRef'), 'idx')) > 0 ? colorOf(kid(style, 'lnRef'), ctx.palette) : null
  const geometry = attr(kid(spPr, 'prstGeom'), 'prst') ?? 'rect'

  // Where text defaults come from, nearest first.
  const styles = role === 'title' ? 'titleStyle' : role === 'other' ? 'otherStyle' : 'bodyStyle'
  const chain = [
    kid(txBody, 'lstStyle'),
    kid(fromLayout, 'txBody', 'lstStyle'),
    kid(fromMaster, 'txBody', 'lstStyle'),
    ph ? kid(ctx.master, 'txStyles', styles) : null,
    ph ? null : ctx.defaults,
  ].filter((e): e is Element => e !== null)
  const fontColor = colorOf(kid(style, 'fontRef'), ctx.palette)
  const bodyPr = [
    kid(txBody, 'bodyPr'),
    kid(fromLayout, 'txBody', 'bodyPr'),
    kid(fromMaster, 'txBody', 'bodyPr'),
  ]
  const anchorAttr = bodyPr.map((b) => attr(b, 'anchor')).find((a) => a !== null)
  const scale = num(attr(kid(bodyPr[0], 'normAutofit'), 'fontScale'), 100000) / 100000

  const body: TextBody = {
    anchor: anchorAttr === 'ctr' ? 'middle' : anchorAttr === 'b' ? 'bottom' : 'top',
    paragraphs: kids(txBody, 'p').map((p) => readParagraph(p, ctx, chain, fontColor, scale)),
  }
  if (!txBody && fill == null && styleFill === null && line == null && styleLine === null) return null
  return {
    kind: 'text',
    id: `s${ctx.ids.next++}`,
    box,
    body,
    role,
    fill: fill === undefined ? styleFill : fill,
    line: line === undefined ? styleLine : line,
    shape: geometry === 'ellipse' ? 'ellipse' : geometry.toLowerCase().includes('round') ? 'round' : 'rect',
    locked: ctx.locked,
  }
}

function readTable(tbl: Element, box: Box, ctx: PartContext): SlideShape {
  const widths = kids(kid(tbl, 'tblGrid'), 'gridCol').map((c) => px(attr(c, 'w')))
  const chain = [ctx.defaults].filter((e): e is Element => e !== null)
  const header = attr(kid(tbl, 'tblPr'), 'firstRow') === '1'
  const rows = kids(tbl, 'tr').map((tr, ri) => ({
    height: px(attr(tr, 'h')),
    cells: kids(tr, 'tc')
      .filter((tc) => attr(tc, 'hMerge') !== '1' && attr(tc, 'vMerge') !== '1')
      .map((tc) => {
        const paragraphs = kids(kid(tc, 'txBody'), 'p').map((p) => readParagraph(p, ctx, chain, null, 1))
        return {
          body: {
            anchor: 'top' as const,
            paragraphs: header && ri === 0 ? paragraphs.map((p) => ({ ...p, bold: true })) : paragraphs,
          },
          fill: fillOf(kid(tc, 'tcPr'), ctx.palette) ?? null,
          colSpan: Math.max(1, num(attr(tc, 'gridSpan'), 1)),
          rowSpan: Math.max(1, num(attr(tc, 'rowSpan'), 1)),
        }
      }),
  }))
  return { kind: 'table', id: `s${ctx.ids.next++}`, box, widths, rows, locked: ctx.locked }
}

function readParagraph(
  p: Element,
  ctx: PartContext,
  chain: Element[],
  fontColor: string | null,
  scale: number,
): SlideParagraph {
  const pPr = kid(p, 'pPr')
  const level = num(attr(pPr, 'lvl'))
  // Each source of defaults describes this level in an element named for it (lvl1pPr … lvl9pPr).
  const levels = [pPr, ...chain.map((c) => kid(c, `lvl${level + 1}pPr`))].filter(
    (e): e is Element => e !== null,
  )
  const defaults = levels
    .map((l) => (l === pPr ? null : kid(l, 'defRPr')))
    .filter((e): e is Element => e !== null)
  const first = <T>(sources: (Element | null)[], read: (el: Element) => T | null | undefined): T | null => {
    for (const s of sources) {
      const v = s ? read(s) : null
      if (v !== null && v !== undefined) return v
    }
    return null
  }
  const flag = (sources: (Element | null)[], name: string) => first(sources, (el) => attr(el, name)) === '1'
  const size = (sources: (Element | null)[]) =>
    (num(
      first(sources, (el) => attr(el, 'sz')),
      1800,
    ) /
      100) *
    scale
  const color = (sources: (Element | null)[]) =>
    first(sources, (el) => colorOf(kid(el, 'solidFill'), ctx.palette)) ??
    fontColor ??
    ctx.palette.scheme.get(ctx.palette.map.get('tx1') ?? 'dk1') ??
    '#000000'

  const algn = first(levels, (el) => attr(el, 'algn'))
  const bulletSource = levels.find((l) => kid(l, 'buNone') || kid(l, 'buChar') || kid(l, 'buAutoNum'))
  const bullet = kid(bulletSource, 'buChar')
    ? (attr(kid(bulletSource, 'buChar'), 'char') ?? '•')
    : kid(bulletSource, 'buAutoNum')
      ? '#'
      : null

  const source: Run[] = []
  for (const c of kids(p)) {
    if (c.localName === 'br') source.push({ text: '\n', fixed: true })
    if (c.localName !== 'r' && c.localName !== 'fld') continue
    const rPr = kid(c, 'rPr')
    const sources = [rPr, ...defaults]
    const run: Run = { text: kid(c, 't')?.textContent ?? '', size: size(sources), color: color(sources) }
    if (flag(sources, 'b')) run.bold = true
    if (flag(sources, 'i')) run.italic = true
    const u = first(sources, (el) => attr(el, 'u'))
    if (u && u !== 'none') run.underline = true
    const strike = first(sources, (el) => attr(el, 'strike'))
    if (strike && strike !== 'noStrike') run.strike = true
    const link = ctx.rels.get(attrNs(kid(rPr, 'hlinkClick'), 'id') ?? '')
    const href = link?.external ? safeHref(link.target) : null
    if (href) run.link = href
    source.push(run)
  }
  const ending = [kid(p, 'endParaRPr'), ...defaults]
  const src = ctx.paragraphs.get(p) ?? null
  if (src !== null && !ctx.locked) ctx.known.push(src)
  return {
    id: `p${ctx.ids.next++}`,
    src: ctx.locked ? null : src,
    inherit: null,
    source,
    text: source.map((r) => r.text).join(''),
    level,
    // The symbol fonts decks use for bullets aren't available here; a plain bullet stands in for them.
    bullet: bullet === null || bullet === '#' ? bullet : /^[•●○■▪–—‣◦*-]$/.test(bullet) ? bullet : '•',
    align: algn === 'ctr' ? 'center' : algn === 'r' ? 'end' : algn === 'just' ? 'justify' : 'start',
    size: size(ending),
    bold: flag(ending, 'b'),
    color: color(ending),
  }
}

/** A paragraph's text-bearing elements: run and field text, and line breaks. */
function paragraphSegments(p: Element): { el: Element; text: string; fixed: boolean }[] {
  const out: { el: Element; text: string; fixed: boolean }[] = []
  for (const c of kids(p)) {
    if (c.localName === 'br') out.push({ el: c, text: '\n', fixed: true })
    else if (c.localName === 'r' || c.localName === 'fld') {
      const t = kid(c, 't')
      if (t) out.push({ el: t, text: t.textContent ?? '', fixed: false })
    }
  }
  return out
}

// ── Editing ────────────────────────────────────────────────────────────────

/** Rewrites the text body that holds paragraph `id`, wherever it is in the deck. */
function inBody(
  deck: Deck,
  id: string,
  change: (paragraphs: SlideParagraph[], index: number) => SlideParagraph[] | null,
  ids = 0,
): Deck {
  const body = (b: TextBody): TextBody | null => {
    const at = b.paragraphs.findIndex((p) => p.id === id)
    const next = at >= 0 ? change(b.paragraphs, at) : null
    return next ? { ...b, paragraphs: next } : null
  }
  for (let si = 0; si < deck.slides.length; si++) {
    const slide = deck.slides[si] as Slide
    for (let hi = 0; hi < slide.shapes.length; hi++) {
      const shape = slide.shapes[hi] as SlideShape
      let next: SlideShape | null = null
      if (shape.kind === 'text') {
        const b = body(shape.body)
        if (b) next = { ...shape, body: b }
      } else if (shape.kind === 'table') {
        for (let r = 0; r < shape.rows.length && !next; r++) {
          const row = shape.rows[r] as (typeof shape.rows)[number]
          for (let c = 0; c < row.cells.length; c++) {
            const b = body((row.cells[c] as (typeof row.cells)[number]).body)
            if (!b) continue
            const rows = shape.rows.map((x, ri) =>
              ri === r
                ? { ...x, cells: x.cells.map((cell, ci) => (ci === c ? { ...cell, body: b } : cell)) }
                : x,
            )
            next = { ...shape, rows }
            break
          }
        }
      }
      if (!next) continue
      const shapes = slide.shapes.map((s, i) => (i === hi ? (next as SlideShape) : s))
      const first =
        shapes.find((s) => s.kind === 'text' && s.role === 'title') ?? shapes.find((s) => s.kind === 'text')
      const title =
        first?.kind === 'text'
          ? first.body.paragraphs
              .map((p) => p.text)
              .join(' ')
              .trim()
          : ''
      const slides = deck.slides.map((s, i) => (i === si ? { ...slide, shapes, title } : s))
      return { ...deck, slides, nextId: deck.nextId + ids }
    }
  }
  return deck
}

export function setSlideText(deck: Deck, id: string, text: string): Deck {
  return inBody(deck, id, (ps, i) => {
    const p = ps[i] as SlideParagraph
    return p.text === text ? null : ps.map((x, xi) => (xi === i ? { ...p, text } : x))
  })
}

/** Splits a paragraph at `at`; the second half is a new paragraph formatted like the first. */
export function splitSlideParagraph(deck: Deck, id: string, at: number): { deck: Deck; id: string } {
  const newId = `p${deck.nextId}`
  const next = inBody(
    deck,
    id,
    (ps, i) => {
      const p = ps[i] as SlideParagraph
      const second: SlideParagraph = {
        ...p,
        id: newId,
        src: null,
        inherit: p.src ?? p.inherit,
        source: [{ text: '', size: p.size, color: p.color, ...(p.bold ? { bold: true } : {}) }],
        text: p.text.slice(at),
      }
      return [...ps.slice(0, i), { ...p, text: p.text.slice(0, at) }, second, ...ps.slice(i + 1)]
    },
    1,
  )
  return { deck: next, id: newId }
}

/** Joins a paragraph onto the one before it in the same text box, or returns null when it is the first. */
export function joinSlideParagraph(deck: Deck, id: string): { deck: Deck; id: string; caret: number } | null {
  let result: { id: string; caret: number } | null = null
  const next = inBody(deck, id, (ps, i) => {
    const p = ps[i] as SlideParagraph
    const before = ps[i - 1]
    if (!before) return null
    if (before.text === '') {
      result = { id: p.id, caret: 0 }
      return ps.filter((_, xi) => xi !== i - 1)
    }
    result = { id: before.id, caret: before.text.length }
    return [...ps.slice(0, i - 1), { ...before, text: before.text + p.text }, ...ps.slice(i + 1)]
  })
  const done = result as { id: string; caret: number } | null
  return done ? { deck: next, ...done } : null
}

/** A slide's text bodies, in the order their shapes are drawn. */
export function bodiesOf(slide: Slide): TextBody[] {
  return slide.shapes.flatMap((s) =>
    s.kind === 'text'
      ? [s.body]
      : s.kind === 'table'
        ? s.rows.flatMap((r) => r.cells.map((c) => c.body))
        : [],
  )
}

// ── Writing ────────────────────────────────────────────────────────────────

const drawingDialect: ParagraphDialect = {
  segments: paragraphSegments,
  setText(el, text) {
    el.textContent = text
  },
  insertRun(p, before, text) {
    const run = make(p, 'r')
    const anchor = before ? (before.localName === 'br' ? before : before.parentElement) : kid(p, 'endParaRPr')
    // Formatted like the run before it, or like the paragraph's end mark when it has no runs.
    const runs = kids(p).filter((c) => c.localName === 'r' || c.localName === 'fld')
    const at = anchor && anchor.localName !== 'endParaRPr' ? kids(p).indexOf(anchor) : kids(p).length
    const previous = runs.filter((r) => kids(p).indexOf(r) < at).pop()
    const model = kid(previous, 'rPr') ?? (runs.length === 0 ? kid(p, 'endParaRPr') : null)
    if (model) {
      const rPr = make(p, 'rPr')
      for (const a of Array.from(model.attributes)) rPr.setAttribute(a.name, a.value)
      for (const c of kids(model)) if (c.localName !== 'hlinkClick') rPr.appendChild(c.cloneNode(true))
      run.appendChild(rPr)
    }
    const t = make(p, 't')
    t.textContent = text
    run.appendChild(t)
    p.insertBefore(run, anchor?.parentNode === p ? anchor : null)
  },
  remove(el) {
    el.remove()
  },
}

/**
 * The deck as a .pptx file. Only slides whose text changed are rewritten, and in them only the paragraphs
 * that changed; layouts, pictures, charts, animations and notes are carried over untouched.
 */
export function savePptx(deck: Deck): Uint8Array {
  if (!deck.archive) throw new DocumentError('This presentation can only be read.')
  const archive: Archive = new Map(deck.archive)
  for (const slide of deck.slides) {
    const bodies = bodiesOf(slide)
    const paragraphs = bodies.flatMap((b) => b.paragraphs)
    const present = new Set(paragraphs.map((p) => p.src))
    const changed =
      paragraphs.some((p) => p.src === null || p.text !== p.source.map((r) => r.text).join('')) ||
      slide.known.some((k) => !present.has(k))
    if (!changed) continue
    const doc = xmlPart(archive, slide.part, 'A slide')
    if (!doc) continue
    const source = drawingParagraphs(doc)

    for (const body of bodies) {
      let previous: Element | null = null
      // A new paragraph needs a text body to live in: the one its neighbours are in.
      const home = body.paragraphs
        .map((p) => (p.src === null ? null : source[p.src]))
        .find((el) => el)?.parentElement
      for (const p of body.paragraphs) {
        let el: Element | undefined
        if (p.src !== null) {
          el = source[p.src]
          if (el && p.text !== p.source.map((r) => r.text).join('')) applyText(el, p.text, drawingDialect)
        } else if (home) {
          el = make(source[0] as Element, 'p')
          const like = p.inherit === null ? undefined : source[p.inherit]
          const pPr = kid(like, 'pPr')
          if (pPr) el.appendChild(pPr.cloneNode(true))
          const end = kid(like, 'endParaRPr') ?? kid(like, 'r', 'rPr')
          if (end) {
            const mark = make(el, 'endParaRPr')
            for (const a of Array.from(end.attributes)) mark.setAttribute(a.name, a.value)
            for (const c of kids(end)) if (c.localName !== 'hlinkClick') mark.appendChild(c.cloneNode(true))
            el.appendChild(mark)
          }
          if (p.text !== '') drawingDialect.insertRun(el, null, p.text)
          if (previous) home.insertBefore(el, previous.nextSibling)
          else home.insertBefore(el, kids(home, 'p')[0] ?? null)
        }
        if (el) previous = el
      }
    }
    for (const k of slide.known) {
      const el = source[k]
      if (!el || present.has(k)) continue
      const parent = el.parentElement
      // A text body must keep one paragraph.
      if (parent && kids(parent, 'p').length > 1) el.remove()
      else applyText(el, '', drawingDialect)
    }
    archive.set(slide.part, serializeXml(doc))
  }
  return writeZip(archive)
}
