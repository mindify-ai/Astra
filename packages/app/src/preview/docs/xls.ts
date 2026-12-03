import { DocumentError, decodeText, Reader, utf16le } from './bytes'
import { readCfb } from './cfb'
import { FormulaError } from './formula'
import { BUILTIN_FORMATS, type Cell, cellKey, type Merge, type Sheet, type Workbook } from './sheet'

/**
 * Reads an Excel 97–2003 workbook (.xls, the BIFF8 record stream): cell values, the results formulas were
 * saved with, number formats and merged areas. The file is shown, not edited: formulas are stored as
 * compiled tokens, which this reader doesn't decode.
 */
export function openXls(bytes: Uint8Array): Workbook {
  const cfb = readCfb(bytes, 'Excel workbook')
  const stream = cfb.read('Workbook') ?? cfb.read('Book')
  if (!stream) throw new DocumentError('This file has no workbook Astra can read.')
  const r = new Reader(stream)

  // Records: a type, a length, then the data. Long data continues in CONTINUE records.
  interface Rec {
    type: number
    at: number
    size: number
  }
  const records: Rec[] = []
  for (let o = 0; o + 4 <= r.length; ) {
    const type = r.u16(o)
    const size = r.u16(o + 2)
    if (o + 4 + size > r.length) break
    records.push({ type, at: o + 4, size })
    o += 4 + size
  }
  const first = records[0]
  if (first?.type !== 0x0809 || r.u16(first.at) !== 0x0600) {
    throw new DocumentError('This workbook is in a format older than Excel 97, which Astra doesn’t read.')
  }
  if (records.some((rec) => rec.type === 0x002f)) {
    throw new DocumentError('This workbook is password-protected. Remove the password to open it here.')
  }

  /** A length-prefixed string at `o`: a flags byte says whether its characters are 8 or 16 bits wide. */
  const readString = (o: number, chars: number): { text: string; end: number } => {
    const wide = (r.u8(o) & 0x01) !== 0
    const rich = (r.u8(o) & 0x08) !== 0
    const ext = (r.u8(o) & 0x04) !== 0
    let p = o + 1
    const runs = rich ? r.u16(p) : 0
    if (rich) p += 2
    const extSize = ext ? r.u32(p) : 0
    if (ext) p += 4
    const size = chars * (wide ? 2 : 1)
    const data = r.slice(p, p + size)
    return { text: wide ? utf16le(data) : decodeText(data, 1252), end: p + size + runs * 4 + extSize }
  }

  // The shared string table spans its record and the CONTINUE records after it. When a string crosses into
  // a CONTINUE record, the continuation starts with a fresh flags byte for the characters that follow.
  const strings: string[] = []
  const sstIndex = records.findIndex((rec) => rec.type === 0x00fc)
  if (sstIndex >= 0) {
    const chunks: Rec[] = [records[sstIndex] as Rec]
    for (let i = sstIndex + 1; records[i]?.type === 0x003c; i++) chunks.push(records[i] as Rec)
    let ci = 0
    let pos = (chunks[0] as Rec).at + 8
    const total = r.u32((chunks[0] as Rec).at + 4)
    const end = () => (chunks[ci] as Rec).at + (chunks[ci] as Rec).size
    const advance = () => {
      while (ci < chunks.length - 1 && pos >= end()) {
        ci++
        pos = (chunks[ci] as Rec).at
      }
    }
    const skip = (n: number) => {
      while (n > 0) {
        advance()
        const step = Math.min(n, end() - pos)
        if (step <= 0) return
        pos += step
        n -= step
      }
    }
    try {
      for (let s = 0; s < total; s++) {
        advance()
        let chars = r.u16(pos)
        let flags = r.u8(pos + 2)
        pos += 3
        const runs = flags & 0x08 ? r.u16(pos) : 0
        if (flags & 0x08) pos += 2
        const extSize = flags & 0x04 ? r.u32(pos) : 0
        if (flags & 0x04) pos += 4
        let text = ''
        while (chars > 0) {
          if (pos >= end()) {
            if (ci >= chunks.length - 1) break
            ci++
            pos = (chunks[ci] as Rec).at
            flags = (flags & ~0x01) | (r.u8(pos) & 0x01)
            pos += 1
          }
          const width = flags & 0x01 ? 2 : 1
          const n = Math.min(chars, Math.floor((end() - pos) / width))
          if (n <= 0) break
          const data = r.slice(pos, pos + n * width)
          text += width === 2 ? utf16le(data) : decodeText(data, 1252)
          pos += n * width
          chars -= n
        }
        strings.push(text)
        skip(runs * 4 + extSize)
      }
    } catch {
      // A truncated table: the strings read so far are still good.
    }
  }

  const codes = new Map<number, string>()
  const formats: string[] = []
  const bounds: { name: string; offset: number; hidden: boolean; worksheet: boolean }[] = []
  let date1904 = false
  for (const rec of records) {
    if (rec.type === 0x000a) break
    if (rec.type === 0x0022) date1904 = r.u16(rec.at) === 1
    else if (rec.type === 0x041e) codes.set(r.u16(rec.at), readString(rec.at + 4, r.u16(rec.at + 2)).text)
    else if (rec.type === 0x00e0) {
      const id = r.u16(rec.at + 2)
      formats.push(codes.get(id) ?? BUILTIN_FORMATS[id] ?? 'General')
    } else if (rec.type === 0x0085) {
      bounds.push({
        offset: r.u32(rec.at),
        hidden: (r.u8(rec.at + 4) & 0x03) !== 0,
        worksheet: r.u8(rec.at + 5) === 0,
        name: readString(rec.at + 7, r.u8(rec.at + 6)).text,
      })
    }
  }
  // Formats are defined after the cell formats that use them in some files; resolve again once all are read.
  let xf = 0
  for (const rec of records) {
    if (rec.type === 0x000a) break
    if (rec.type !== 0x00e0) continue
    const id = r.u16(rec.at + 2)
    formats[xf++] = codes.get(id) ?? BUILTIN_FORMATS[id] ?? 'General'
  }
  if (formats.length === 0) formats.push('General')

  const errors: Record<number, string> = {
    0: '#NULL!',
    7: '#DIV/0!',
    15: '#VALUE!',
    23: '#REF!',
    29: '#NAME?',
    36: '#NUM!',
    42: '#N/A',
  }
  const rk = (v: number): number => {
    const scaled = (v & 0x01) !== 0
    let n: number
    if (v & 0x02) n = v >> 2
    else {
      const buffer = new DataView(new ArrayBuffer(8))
      buffer.setUint32(4, v & 0xfffffffc, true)
      n = buffer.getFloat64(0, true)
    }
    return scaled ? n / 100 : n
  }

  const sheets: Sheet[] = []
  let charts = false
  for (const b of bounds) {
    if (!b.worksheet) {
      charts = true
      continue
    }
    const start = records.findIndex((rec) => rec.at - 4 === b.offset)
    if (start < 0) continue
    const cells = new Map<number, Cell>()
    const merges: Merge[] = []
    let rows = 0
    let cols = 0
    let pendingString: number | null = null
    const put = (row: number, col: number, format: number, value: Cell['value'], formula = false) => {
      const cell: Cell = { value, formula: null, format }
      // The formula's text isn't decoded; the cell is marked so the grid can say its value was computed.
      if (formula) {
        cell.formula = ''
        cell.opaque = true
      }
      cells.set(cellKey(row, col), cell)
      rows = Math.max(rows, row + 1)
      cols = Math.max(cols, col + 1)
    }
    let depth = 0
    for (let i = start; i < records.length; i++) {
      const rec = records[i] as Rec
      const at = rec.at
      // Charts and other substreams nest inside a sheet; skip their records.
      if (rec.type === 0x0809) depth++
      else if (rec.type === 0x000a) {
        depth--
        if (depth === 0) break
      }
      if (depth !== 1 || rec.size < 6) continue
      const row = r.u16(at)
      const col = r.u16(at + 2)
      const format = r.u16(at + 4)
      switch (rec.type) {
        case 0x00fd:
          put(row, col, format, strings[r.u32(at + 6)] ?? '')
          break
        case 0x0203:
          put(row, col, format, r.f64(at + 6))
          break
        case 0x027e:
          put(row, col, format, rk(r.u32(at + 6)))
          break
        case 0x00bd:
          for (let o = at + 4, c = col; o + 6 <= at + rec.size - 2; o += 6, c++) {
            put(row, c, r.u16(o), rk(r.u32(o + 2)))
          }
          break
        case 0x0205:
          put(
            row,
            col,
            format,
            r.u8(at + 7) ? new FormulaError(errors[r.u8(at + 6)] ?? '#N/A') : r.u8(at + 6) === 1,
          )
          break
        case 0x0204:
          put(row, col, format, readString(at + 8, r.u16(at + 6)).text)
          break
        case 0x0006: {
          if (r.u16(at + 12) !== 0xffff) put(row, col, format, r.f64(at + 6), true)
          else {
            const kind = r.u8(at + 6)
            if (kind === 0) pendingString = cellKey(row, col)
            put(
              row,
              col,
              format,
              kind === 1
                ? r.u8(at + 8) === 1
                : kind === 2
                  ? new FormulaError(errors[r.u8(at + 8)] ?? '#N/A')
                  : '',
              true,
            )
          }
          break
        }
        case 0x0207: {
          // The text result of the formula cell just before it.
          const cell = pendingString === null ? undefined : cells.get(pendingString)
          if (cell) cell.value = readString(at + 2, r.u16(at)).text
          pendingString = null
          break
        }
        case 0x00e5:
          for (let o = at + 2, n = r.u16(at); n > 0 && o + 8 <= at + rec.size; o += 8, n--) {
            const m = { r1: r.u16(o), r2: r.u16(o + 2), c1: r.u16(o + 4), c2: r.u16(o + 6) }
            merges.push(m)
            rows = Math.max(rows, m.r2 + 1)
            cols = Math.max(cols, m.c2 + 1)
          }
          break
        default:
          break
      }
    }
    sheets.push({ name: b.name, part: null, cells, rows, cols, merges, widths: new Map(), hidden: b.hidden })
  }
  if (sheets.length === 0) throw new DocumentError('This workbook has no sheets Astra can read.')

  const kept = ['Formulas (their saved results are shown)', 'Fonts, colours and borders']
  if (charts) kept.push('Chart sheets')
  if (cfb.entries.some((e) => e.path.toLowerCase().startsWith('_vba_project')))
    kept.push('Macros (never run)')
  return {
    kind: 'xls',
    readOnly: true,
    archive: null,
    part: '',
    sheets,
    formats,
    date1904,
    macros: false,
    kept,
    edits: new Map(),
  }
}
