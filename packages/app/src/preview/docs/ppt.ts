import { DocumentError, decodeText, Reader, utf16le } from './bytes'
import { readCfb } from './cfb'
import type { Deck, Slide, SlideParagraph, SlideShape } from './pptx'

/**
 * Reads a PowerPoint 97–2003 presentation (.ppt): each slide's text, in order, with titles told from body
 * text, and speaker notes. The slides are shown as an outline: positions, pictures and styling stay in the
 * file, which is shown, not edited.
 */
export function openPpt(bytes: Uint8Array): Deck {
  const cfb = readCfb(bytes, 'PowerPoint presentation')
  const stream = cfb.read('PowerPoint Document')
  if (!stream) throw new DocumentError('This file has no presentation Astra can read.')
  if (cfb.read('EncryptedSummary')) {
    throw new DocumentError('This presentation is password-protected. Remove the password to open it here.')
  }
  const r = new Reader(stream)

  interface Rec {
    type: number
    instance: number
    container: boolean
    at: number
    size: number
  }
  const header = (o: number): Rec | null => {
    if (o + 8 > r.length) return null
    const size = r.u32(o + 4)
    if (o + 8 + size > r.length) return null
    const v = r.u16(o)
    return { type: r.u16(o + 2), instance: v >> 4, container: (v & 0x0f) === 0x0f, at: o + 8, size }
  }
  const children = (rec: Rec): Rec[] => {
    const out: Rec[] = []
    for (let o = rec.at; o < rec.at + rec.size; ) {
      const c = header(o)
      if (!c) break
      out.push(c)
      o = c.at + c.size
    }
    return out
  }
  const textOf = (rec: Rec): string =>
    rec.type === 4000
      ? utf16le(r.slice(rec.at, rec.at + rec.size))
      : decodeText(r.slice(rec.at, rec.at + rec.size), 1252)

  // A file can hold several saved generations of each slide. The persist directories, newest first, say
  // where the live copy of every object is.
  const live = new Map<number, number>()
  let documentRef: number | null = null
  const user = cfb.read('Current User')
  try {
    let edit = user ? new Reader(user).u32(16) : 0
    for (let guard = 0; edit !== 0 && guard < 1000; guard++) {
      const atom = header(edit)
      if (atom?.type !== 4085) break
      documentRef ??= r.u32(atom.at + 16)
      const dir = header(r.u32(atom.at + 12))
      if (dir && dir.type === 6002) {
        for (let o = dir.at; o + 4 <= dir.at + dir.size; ) {
          const info = r.u32(o)
          const first = info & 0xfffff
          const count = info >>> 20
          o += 4
          for (let i = 0; i < count && o + 4 <= dir.at + dir.size; i++, o += 4) {
            if (!live.has(first + i)) live.set(first + i, r.u32(o))
          }
        }
      }
      edit = r.u32(atom.at + 8)
    }
  } catch {
    live.clear()
  }

  interface Found {
    type: number
    text: string
  }
  /** The text of every text box under a slide or notes container, in the order the shapes are stored. */
  const boxes = (container: Rec, outline: Found[]): Found[] => {
    const out: Found[] = []
    const walk = (rec: Rec, depth: number) => {
      if (depth > 40) return
      for (const c of children(rec)) {
        if (c.type === 0xf00d) {
          let type = 4
          for (const a of children(c)) {
            if (a.type === 3999) type = r.u32(a.at)
            else if (a.type === 4000 || a.type === 4008) out.push({ type, text: textOf(a) })
            else if (a.type === 3998) {
              // The text lives in the outline; the box refers to it by position.
              const ref = outline[r.i32(a.at)]
              if (ref) out.push(ref)
            }
          }
        } else if (c.container) walk(c, depth + 1)
      }
    }
    walk(container, 0)
    return out
  }

  const top: Rec[] = []
  for (let o = 0; o < r.length; ) {
    const rec = header(o)
    if (!rec) break
    top.push(rec)
    o = rec.at + rec.size
  }
  const documentOffset = documentRef === null ? undefined : live.get(documentRef)
  const document =
    (documentOffset === undefined ? null : header(documentOffset)) ?? top.find((t) => t.type === 1000)
  if (document?.type !== 1000) throw new DocumentError('This presentation has no slides Astra can read.')

  let width = 960
  let height = 720
  interface Listed {
    persist: number
    slideId: number
    outline: Found[]
  }
  const listed: Record<number, Listed[]> = { 0: [], 2: [] }
  for (const c of children(document)) {
    if (c.type === 1001) {
      // Sizes are in master units, 576 to the inch.
      width = r.i32(c.at) / 6
      height = r.i32(c.at + 4) / 6
    } else if (c.type === 4080 && (c.instance === 0 || c.instance === 2)) {
      const list = listed[c.instance] as Listed[]
      let type = 4
      for (const a of children(c)) {
        if (a.type === 1011) list.push({ persist: r.u32(a.at), slideId: r.u32(a.at + 12), outline: [] })
        else if (a.type === 3999) type = r.u32(a.at)
        else if (a.type === 4000 || a.type === 4008)
          list[list.length - 1]?.outline.push({ type, text: textOf(a) })
      }
    }
  }

  // Notes pages name the slide they belong to.
  const notes = new Map<number, string[]>()
  for (const n of listed[2] as Listed[]) {
    const offset = live.get(n.persist)
    const container = offset === undefined ? null : header(offset)
    if (container?.type !== 1008) continue
    const atom = children(container).find((c) => c.type === 1009)
    const lines = boxes(container, n.outline)
      .filter((f) => f.type === 2)
      .flatMap((f) => f.text.split(/[\r\v]/))
      .filter((l) => l.trim() !== '' && l.trim() !== '*')
    if (atom && lines.length > 0) notes.set(r.u32(atom.at), lines)
  }

  let id = 1
  const paragraph = (text: string, role: string, size: number): SlideParagraph => ({
    id: `p${id++}`,
    src: null,
    inherit: null,
    source: [{ text }],
    text,
    level: 0,
    bullet: role === 'body' ? '•' : null,
    align: 'start',
    size,
    bold: role === 'title',
    color: '#000000',
  })
  const toSlide = (found: Found[], slideId: number | null): Slide => {
    const shapes: SlideShape[] = []
    for (const f of found) {
      const role =
        f.type === 0 || f.type === 6 ? 'title' : f.type === 5 ? 'subtitle' : f.type === 4 ? 'other' : 'body'
      const lines = f.text
        .split('\r')
        .map((l) => l.replaceAll('\v', '\n'))
        .filter((l) => l.trim() !== '')
      // A lone asterisk is the stand-in for a slide number or date field.
      if (f.type === 2 || lines.length === 0 || (lines.length === 1 && lines[0]?.trim() === '*')) continue
      shapes.push({
        kind: 'text',
        id: `s${id++}`,
        box: null,
        body: { anchor: 'top', paragraphs: lines.map((l) => paragraph(l, role, role === 'title' ? 32 : 18)) },
        role,
        fill: null,
        line: null,
        shape: 'rect',
        locked: true,
      })
    }
    const titled = shapes.find((s) => s.kind === 'text' && s.role === 'title') ?? shapes[0]
    return {
      part: '',
      title: titled?.kind === 'text' ? titled.body.paragraphs.map((p) => p.text).join(' ') : '',
      background: '#ffffff',
      backgroundImage: null,
      backdrop: [],
      shapes,
      notes: slideId === null ? [] : (notes.get(slideId) ?? []),
      hidden: false,
      known: [],
    }
  }

  const slides: Slide[] = []
  for (const s of listed[0] as Listed[]) {
    const offset = live.get(s.persist)
    const container = offset === undefined ? null : header(offset)
    const found = container && container.type === 1006 ? boxes(container, s.outline) : []
    slides.push(toSlide(found.length > 0 ? found : s.outline, s.slideId))
  }
  // No usable directory: take the slide containers as they come.
  if (slides.length === 0) for (const t of top) if (t.type === 1006) slides.push(toSlide(boxes(t, []), null))
  if (slides.length === 0) throw new DocumentError('This presentation has no slides Astra can read.')

  return {
    kind: 'ppt',
    readOnly: true,
    archive: null,
    width: width > 0 ? width : 960,
    height: height > 0 ? height : 720,
    slides,
    kept: [
      'Slide layout, positions and styling',
      'Pictures, charts and drawings',
      'Animations and transitions',
    ],
    nextId: id,
  }
}
