import { type Cell, cellKey, keyCol, keyRow, type Workbook } from './sheet'

/**
 * Delimited text (.csv, .tsv) as a one-sheet workbook. Fields may be quoted, quotes inside a quoted field
 * are doubled, and a quoted field may span lines. Every value is text: nothing is reinterpreted, so saving
 * writes back exactly what the cells hold.
 */
export function openCsv(text: string, path: string): Workbook {
  const bom = text.startsWith('﻿')
  const body = bom ? text.slice(1) : text
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const delimiter = /\.tsv$|\.tab$/i.test(path) ? '\t' : sniff(body)

  const cells = new Map<number, Cell>()
  let row = 0
  let col = 0
  let cols = 0
  let field = ''
  let quoted = false
  let any = false
  /** How many fields each line has, so a ragged file is written back with the same shape. */
  const widths: number[] = []
  const end = () => {
    if (field !== '') cells.set(cellKey(row, col), { value: field, formula: null, format: 0 })
    field = ''
    col++
    cols = Math.max(cols, col)
  }
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        field += '"'
        i++
      } else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"' && field === '') {
      quoted = true
      any = true
    } else if (ch === delimiter) {
      end()
      any = true
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i++
      end()
      widths[row] = col
      row++
      col = 0
      any = false
    } else {
      field += ch
      any = true
    }
  }
  if (any || field !== '') {
    end()
    widths[row] = col
    row++
  }
  return {
    kind: 'csv',
    readOnly: false,
    archive: null,
    part: '',
    sheets: [
      { name: 'Rows', part: null, cells, rows: row, cols, merges: [], widths: new Map(), hidden: false },
    ],
    formats: ['@'],
    date1904: false,
    macros: false,
    kept: [],
    edits: new Map(),
    text: { delimiter, eol, bom, trailingEol: /[\r\n]$/.test(body), widths },
  }
}

/** The delimiter that splits the first lines most evenly: comma, semicolon, tab or pipe. */
function sniff(text: string): string {
  const lines = text.split(/\r?\n/, 6).filter((l) => l !== '')
  let best = ','
  let score = 0
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map((l) => l.split(d).length - 1)
    const min = Math.min(...counts)
    if (counts.length > 0 && min > 0 && min * 10 - (Math.max(...counts) - min) > score) {
      best = d
      score = min * 10 - (Math.max(...counts) - min)
    }
  }
  return best
}

/** The workbook's one sheet as delimited text, with the edits applied. */
export function saveCsv(wb: Workbook): string {
  const sheet = wb.sheets[0]
  const format = wb.text ?? { delimiter: ',', eol: '\n', bom: false, trailingEol: true, widths: [] }
  if (!sheet) return ''
  const edits = wb.edits.get(0) ?? new Map<number, string>()
  const values = new Map<number, string>()
  for (const [key, cell] of sheet.cells) if (typeof cell.value === 'string') values.set(key, cell.value)
  for (const [key, input] of edits) {
    if (input === '') values.delete(key)
    else values.set(key, input)
  }
  let rows = 0
  const width: number[] = []
  for (const key of values.keys()) {
    const r = keyRow(key)
    rows = Math.max(rows, r + 1)
    width[r] = Math.max(width[r] ?? 0, keyCol(key) + 1)
  }
  rows = Math.max(rows, sheet.rows)
  const needsQuotes = new RegExp(`["\\r\\n${format.delimiter === '|' ? '\\|' : format.delimiter}]|^\\s|\\s$`)
  const lines: string[] = []
  for (let r = 0; r < rows; r++) {
    const fields: string[] = []
    // Rows keep the file's width, so a ragged file doesn't gain trailing separators it never had.
    const n = Math.max(width[r] ?? 0, format.widths[r] ?? 0)
    for (let c = 0; c < n; c++) {
      const v = values.get(cellKey(r, c)) ?? ''
      fields.push(needsQuotes.test(v) ? `"${v.replaceAll('"', '""')}"` : v)
    }
    lines.push(fields.join(format.delimiter))
  }
  const text = lines.join(format.eol) + (format.trailingEol && lines.length > 0 ? format.eol : '')
  return (format.bom ? '﻿' : '') + text
}
