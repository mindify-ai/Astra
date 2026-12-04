import { DocumentError, decodeText, Reader, utf16le } from './bytes'
import { readCfb } from './cfb'
import type { DocBlock, DocCell, DocParagraph, DocTable, TextDocument } from './docx'

/**
 * Reads a Word 97–2003 document (.doc): its text, split into paragraphs, with headings, list items and
 * tables recognised from the paragraph properties. Character formatting, pictures and page layout stay in
 * the file; the document is shown, not edited.
 */
export function openDoc(bytes: Uint8Array): TextDocument {
  const cfb = readCfb(bytes, 'Word document')
  const main = cfb.read('WordDocument')
  if (!main) throw new DocumentError('This file has no Word document Astra can read.')
  const w = new Reader(main)
  if (w.u16(0) !== 0xa5ec) throw new DocumentError('This Word document is in a format older than Word 97.')
  const flags = w.u16(0x0a)
  if (flags & 0x0100) {
    throw new DocumentError('This Word document is password-protected. Remove the password to open it here.')
  }
  const table = cfb.read(flags & 0x0200 ? '1Table' : '0Table')
  if (!table) throw new DocumentError('This Word document is damaged: its table stream is missing.')
  const t = new Reader(table)
  const ccpText = w.u32(0x4c)
  const pair = (index: number) => ({ fc: w.u32(0x9a + index * 8), lcb: w.u32(0x9a + index * 8 + 4) })

  // The piece table maps character positions to where their text sits in the stream, and in what encoding.
  interface Piece {
    cp: number
    end: number
    offset: number
    wide: boolean
  }
  const pieces: Piece[] = []
  const clx = pair(33)
  for (let o = clx.fc; o < clx.fc + clx.lcb; ) {
    const kind = t.u8(o)
    if (kind === 1) o += 3 + t.u16(o + 1)
    else if (kind === 2) {
      const size = t.u32(o + 1)
      const n = (size - 4) / 12
      const cps = o + 5
      const pcds = cps + (n + 1) * 4
      for (let i = 0; i < n; i++) {
        const fc = t.u32(pcds + i * 8 + 2)
        const compressed = (fc & 0x40000000) !== 0
        const offset = fc & 0x3fffffff
        pieces.push({
          cp: t.u32(cps + i * 4),
          end: t.u32(cps + (i + 1) * 4),
          offset: compressed ? offset / 2 : offset,
          wide: !compressed,
        })
      }
      break
    } else break
  }
  if (pieces.length === 0) throw new DocumentError('This Word document has no text Astra can read.')

  let text = ''
  for (const p of pieces) {
    if (p.cp >= ccpText) break
    const count = Math.min(p.end, ccpText) - p.cp
    const data = w.slice(p.offset, p.offset + count * (p.wide ? 2 : 1))
    text += p.wide ? utf16le(data) : decodeText(data, 1252)
  }
  /** Where a character sits in the stream: paragraph properties are filed by stream offset. */
  const offsetOf = (cp: number): number | null => {
    const p = pieces.find((x) => cp >= x.cp && cp < x.end)
    return p ? p.offset + (cp - p.cp) * (p.wide ? 2 : 1) : null
  }

  const styles = readStyles(t, pair(1))
  const props = readParagraphProps(w, t, pair(13))
  const propsAt = (cp: number): Props | null => {
    const fc = offsetOf(cp)
    if (fc === null) return null
    let lo = 0
    let hi = props.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const run = props[mid] as Props
      if (fc < run.start) hi = mid - 1
      else if (fc >= run.end) lo = mid + 1
      else return run
    }
    return null
  }

  let id = 1
  const paragraph = (raw: string, p: Props | null): DocParagraph => {
    const sti = p ? (styles[p.istd] ?? null) : null
    const level =
      sti !== null && sti >= 1 && sti <= 9
        ? Math.min(sti, 6)
        : p && p.outline < 9
          ? Math.min(p.outline + 1, 6)
          : 0
    const numbered = sti !== null && [49, 58, 59, 60, 61].includes(sti)
    const bulleted = sti !== null && [48, 54, 55, 56, 57].includes(sti)
    const listed = level === 0 && (numbered || bulleted || (p !== null && p.list > 0))
    const clean = cleanText(raw)
    return {
      kind: 'paragraph',
      id: `p${id++}`,
      src: null,
      inherit: null,
      source: clean === '' ? [] : [{ text: clean }],
      text: clean,
      level,
      role: sti === 62 ? 'title' : sti === 74 ? 'subtitle' : null,
      list: listed ? { ordered: numbered, depth: p?.depth ?? 0, group: String(p?.list ?? 0) } : null,
      align: 'start',
      pageBreak: false,
    }
  }

  // Paragraphs end at a paragraph mark, a table cell mark or a page break.
  const blocks: DocBlock[] = []
  let rows: DocCell[][] = []
  let row: DocCell[] = []
  let cell: DocParagraph[] = []
  let breakNext = false
  const flushTable = () => {
    if (row.length > 0) rows.push(row)
    if (rows.length > 0) {
      const tbl: DocTable = { kind: 'table', id: `t${id++}`, src: null, rows }
      blocks.push(tbl)
    }
    rows = []
    row = []
    cell = []
  }
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text.charCodeAt(i) : 0x0d
    if (ch !== 0x0d && ch !== 0x07 && ch !== 0x0c) continue
    if (i === text.length && start >= text.length) break
    const p = i < text.length ? propsAt(i) : null
    const raw = text.slice(start, i)
    start = i + 1
    if (ch === 0x07) {
      // A cell mark ends a cell; the mark after a row's last cell ends the row.
      const rowEnd = p ? p.rowEnd : raw === '' && cell.length === 0 && row.length > 0
      if (rowEnd) {
        rows.push(row)
        row = []
      } else {
        cell.push(paragraph(raw, p))
        row.push({ id: `c${id++}`, src: null, blocks: cell, colSpan: 1, rowSpan: 1 })
        cell = []
      }
      continue
    }
    if (p?.inTable && ch === 0x0d) {
      cell.push(paragraph(raw, p))
      continue
    }
    flushTable()
    const block = paragraph(raw, p)
    if (breakNext) block.pageBreak = true
    breakNext = ch === 0x0c
    // The paragraph mark Word keeps at the very end of a document isn't content.
    if (i >= text.length - 1 && block.text === '') continue
    blocks.push(block)
  }
  flushTable()

  const info = cfb.read('\u0005SummaryInformation')
  return {
    kind: 'doc',
    readOnly: true,
    archive: null,
    part: '',
    blocks,
    title: info ? summaryString(info, 2) : null,
    author: info ? summaryString(info, 4) : null,
    kept: ['Fonts, colours and character formatting', 'Pictures and drawings', 'Headers, footers and notes'],
    nextId: id,
  }
}

/** Removes Word's in-text control characters and the instruction half of every field. */
function cleanText(raw: string): string {
  let out = ''
  // A field is `begin instruction separator result end`; only results are text.
  const fields: boolean[] = []
  for (const ch of raw) {
    const c = ch.charCodeAt(0)
    if (c === 0x13) fields.push(false)
    else if (c === 0x14) {
      if (fields.length > 0) fields[fields.length - 1] = true
    } else if (c === 0x15) fields.pop()
    else if (fields.every((inResult) => inResult)) {
      if (c === 0x0b) out += '\n'
      else if (c === 0x1e) out += '‑'
      else if (c === 0x09 || c >= 0x20) out += c === 0x1f ? '' : ch
    }
  }
  return out
}

interface Props {
  start: number
  end: number
  istd: number
  inTable: boolean
  rowEnd: boolean
  list: number
  depth: number
  outline: number
}

/** Every paragraph's properties, by the stream range of its text, in ascending order. */
function readParagraphProps(w: Reader, t: Reader, plc: { fc: number; lcb: number }): Props[] {
  const out: Props[] = []
  try {
    const n = (plc.lcb - 4) / 8
    for (let i = 0; i < n; i++) {
      const page = (t.u32(plc.fc + (n + 1) * 4 + i * 4) & 0x3fffff) * 512
      const count = w.u8(page + 511)
      for (let k = 0; k < count; k++) {
        const run: Props = {
          start: w.u32(page + k * 4),
          end: w.u32(page + (k + 1) * 4),
          istd: 0,
          inTable: false,
          rowEnd: false,
          list: 0,
          depth: 0,
          outline: 9,
        }
        const at = w.u8(page + (count + 1) * 4 + k * 13) * 2
        if (at !== 0) {
          let o = page + at
          let size = w.u8(o) * 2 - 1
          o += 1
          if (size < 0) {
            size = w.u8(o) * 2
            o += 1
          }
          run.istd = w.u16(o)
          readSprms(w, o + 2, o + size, run)
        }
        out.push(run)
      }
    }
  } catch {
    // Without properties the text still reads; it just loses its headings and tables.
    return []
  }
  return out.sort((a, b) => a.start - b.start)
}

/** Walks a list of property modifiers, picking out the few that shape the document's structure. */
function readSprms(w: Reader, from: number, to: number, run: Props) {
  for (let o = from; o + 2 <= to; ) {
    const sprm = w.u16(o)
    o += 2
    let size: number
    switch (sprm >> 13) {
      case 0:
      case 1:
        size = 1
        break
      case 2:
      case 4:
      case 5:
        size = 2
        break
      case 3:
        size = 4
        break
      case 7:
        size = 3
        break
      default:
        // Variable length: a length byte, except a table definition, whose length is two bytes.
        size = sprm === 0xd608 ? w.u16(o) + 1 : w.u8(o) + 1
        break
    }
    if (o + size > to + 1) break
    if (sprm === 0x2416) run.inTable = w.u8(o) !== 0
    else if (sprm === 0x2417) run.rowEnd = w.u8(o) !== 0
    else if (sprm === 0x460b) run.list = w.u16(o)
    else if (sprm === 0x260a) run.depth = w.u8(o)
    else if (sprm === 0x2640) run.outline = w.u8(o)
    o += size
  }
}

/** Each style's built-in identity (1–9 are the headings), by style index. */
function readStyles(t: Reader, stsh: { fc: number; lcb: number }): (number | null)[] {
  const out: (number | null)[] = []
  try {
    const header = t.u16(stsh.fc)
    const count = t.u16(stsh.fc + 2)
    let o = stsh.fc + 2 + header
    for (let i = 0; i < count && o + 2 <= stsh.fc + stsh.lcb; i++) {
      const size = t.u16(o)
      const sti = size >= 2 ? t.u16(o + 2) & 0x0fff : null
      // 0xFFE marks a user-defined style.
      out.push(sti === 0x0ffe ? null : sti)
      o += 2 + size
    }
  } catch {
    return out
  }
  return out
}

/** A string property (2 is the title, 4 the author) of the summary information stream. */
function summaryString(bytes: Uint8Array, wanted: number): string | null {
  try {
    const r = new Reader(bytes)
    const section = r.u32(44)
    const count = r.u32(section + 4)
    let codepage = 1252
    let found: number | null = null
    for (let i = 0; i < count; i++) {
      const id = r.u32(section + 8 + i * 8)
      const at = section + r.u32(section + 12 + i * 8)
      if (id === 1 && r.u32(at) === 2) codepage = r.u16(at + 4)
      if (id === wanted && r.u32(at) === 30) found = at
    }
    if (found === null) return null
    const size = r.u32(found + 4)
    const data = r.slice(found + 8, found + 8 + size)
    const end = data.indexOf(0)
    const textBytes = end >= 0 ? data.subarray(0, end) : data
    const value = (codepage === 1200 ? utf16le(textBytes) : decodeText(textBytes, codepage)).trim()
    return value === '' ? null : value
  } catch {
    return null
  }
}
