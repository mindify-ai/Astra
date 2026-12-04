import {
  evaluate,
  FormulaError,
  generalNumber,
  parseFormula,
  type Scope,
  serialDate,
  toA1,
  Unsupported,
  type Value,
} from './formula'
import type { Archive } from './zip'

/**
 * A workbook as the grid shows it, whatever file it came from (.xlsx, .xlsm, .xls, .csv). The cells read
 * from the file are never changed; edits are kept beside them as what was typed, and the value shown is
 * worked out from both.
 */
export interface Cell {
  value: Value
  /** The formula without its `=`, when the cell has one. */
  formula: string | null
  /** The cell's format (an index into the workbook's `formats`). */
  format: number
  /** A formula this engine must not recompute (an array formula, or one read from a binary file). */
  opaque?: boolean
}

export interface Merge {
  r1: number
  c1: number
  r2: number
  c2: number
}

export interface Sheet {
  name: string
  /** The sheet's part in the package, for saving. */
  part: string | null
  cells: Map<number, Cell>
  rows: number
  cols: number
  merges: Merge[]
  /** Column widths in pixels, where the file sets them. */
  widths: Map<number, number>
  hidden: boolean
}

export interface Workbook {
  kind: 'xlsx' | 'xls' | 'csv'
  readOnly: boolean
  archive: Archive | null
  part: string
  sheets: Sheet[]
  /** Number format codes, by cell format index. */
  formats: string[]
  date1904: boolean
  macros: boolean
  /** Parts of the file the grid doesn't draw (charts, pivot tables…). They are kept on save. */
  kept: string[]
  /** What was typed into cells here: sheet index → cell key → input. */
  edits: ReadonlyMap<number, ReadonlyMap<number, string>>
  /** For delimited text: how the file separates fields and lines. */
  text?: { delimiter: string; eol: string; bom: boolean; trailingEol: boolean; widths: number[] }
}

/** Excel's column limit; a cell's key is its row times this plus its column. */
export const MAX_COLS = 16384
export const cellKey = (row: number, col: number): number => row * MAX_COLS + col
export const keyRow = (key: number): number => Math.floor(key / MAX_COLS)
export const keyCol = (key: number): number => key % MAX_COLS

export function setCell(wb: Workbook, sheet: number, row: number, col: number, input: string): Workbook {
  if (wb.readOnly || inputOf(wb, sheet, row, col) === input) return wb
  const edits = new Map(wb.edits)
  const forSheet = new Map(edits.get(sheet))
  forSheet.set(cellKey(row, col), input)
  edits.set(sheet, forSheet)
  return { ...wb, edits }
}

export const hasEdits = (wb: Workbook): boolean => wb.edits.size > 0

/** What typing into a cell means: a formula, a number, a logical value, text, or nothing. */
export function parseInput(wb: Workbook, input: string): { formula: string } | { value: Value } {
  if (wb.kind === 'csv') return { value: input === '' ? null : input }
  if (input.startsWith('=') && input.length > 1) return { formula: input.slice(1) }
  const text = input.trim()
  if (text === '') return { value: null }
  if (/^(true|false)$/i.test(text)) return { value: text.toLowerCase() === 'true' }
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(text)) return { value: Number(text) }
  if (/^[-+]?(\d+\.?\d*|\.\d+)%$/.test(text)) return { value: Number(text.slice(0, -1)) / 100 }
  // A leading apostrophe forces text, as in Excel.
  return { value: input.startsWith("'") ? input.slice(1) : input }
}

/** What the formula bar shows for a cell: its formula, or its value as it would be typed. */
export function inputOf(wb: Workbook, sheet: number, row: number, col: number): string {
  const typed = wb.edits.get(sheet)?.get(cellKey(row, col))
  if (typed !== undefined) return typed
  const cell = wb.sheets[sheet]?.cells.get(cellKey(row, col))
  if (!cell) return ''
  if (cell.formula !== null) return `=${cell.formula}`
  const v = cell.value
  if (v === null) return ''
  if (v instanceof FormulaError) return v.code
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  return typeof v === 'number' ? generalNumber(v) : v
}

/** The size of a sheet including cells added here. */
export function extent(wb: Workbook, sheet: number): { rows: number; cols: number } {
  const s = wb.sheets[sheet]
  let rows = s?.rows ?? 0
  let cols = s?.cols ?? 0
  for (const key of wb.edits.get(sheet)?.keys() ?? []) {
    rows = Math.max(rows, keyRow(key) + 1)
    cols = Math.max(cols, keyCol(key) + 1)
  }
  return { rows, cols }
}

// ── Calculation ────────────────────────────────────────────────────────────

export interface Computed {
  value: Value
  formula: string | null
  /** The formula can't be computed here: the value is the file's last saved one, or missing. */
  pending: boolean
}

const calcs = new WeakMap<Workbook, (sheet: number, row: number, col: number) => Computed>()

/**
 * The value of every cell of a workbook, worked out on demand. A file that hasn't been edited shows the
 * values it was saved with. Once a cell is edited, formulas are recomputed here; a formula this engine can't
 * compute keeps its saved value and is marked pending, and so is every formula that reads it.
 */
export function computed(wb: Workbook, sheet: number, row: number, col: number): Computed {
  let calc = calcs.get(wb)
  if (!calc) {
    calc = calculator(wb)
    calcs.set(wb, calc)
  }
  return calc(sheet, row, col)
}

function calculator(wb: Workbook) {
  const edited = hasEdits(wb)
  const byName = new Map(wb.sheets.map((s, i) => [s.name.toLowerCase(), i]))
  const memo = new Map<string, Computed | 'busy'>()

  const value = (sheet: number, row: number, col: number): Computed => {
    const key = cellKey(row, col)
    const typed = wb.edits.get(sheet)?.get(key)
    const cell = wb.sheets[sheet]?.cells.get(key)
    if (typed === undefined && !cell) return { value: null, formula: null, pending: false }
    const id = `${sheet}:${key}`
    const hit = memo.get(id)
    if (hit === 'busy') return { value: new FormulaError('#CYCLE!'), formula: null, pending: false }
    if (hit) return hit

    let out: Computed
    const input = typed === undefined ? null : parseInput(wb, typed)
    const formula = input ? ('formula' in input ? input.formula : null) : (cell?.formula ?? null)
    if (formula === null) {
      out = {
        value: input && 'value' in input ? input.value : (cell?.value ?? null),
        formula: null,
        pending: false,
      }
    } else {
      // The file's own result is trusted until something changes; openpyxl-style files that carry no
      // results are computed straight away.
      const saved = input ? null : (cell?.value ?? null)
      const trustFile = !input && (cell?.opaque || (!edited && saved !== null))
      if (trustFile) {
        out = { value: saved, formula, pending: edited && !!cell?.opaque }
      } else {
        memo.set(id, 'busy')
        let pending = false
        const scope: Scope = {
          cell(name, r, c) {
            const target = name === null ? sheet : byName.get(name.toLowerCase())
            if (target === undefined) return new FormulaError('#REF!')
            const dep = value(target, r, c)
            if (dep.pending) pending = true
            return dep.value
          },
          extent(name) {
            const target = name === null ? sheet : byName.get(name.toLowerCase())
            return target === undefined ? { rows: 0, cols: 0 } : extent(wb, target)
          },
        }
        try {
          const result = evaluate(parseFormula(formula), scope)
          out =
            pending && saved !== null
              ? { value: saved, formula, pending }
              : { value: result, formula, pending }
        } catch (e) {
          if (!(e instanceof Unsupported)) throw e
          out = { value: saved, formula, pending: true }
        }
      }
    }
    memo.set(id, out)
    return out
  }
  return value
}

// ── Display ────────────────────────────────────────────────────────────────

export interface Shown {
  text: string
  kind: 'empty' | 'number' | 'text' | 'logical' | 'error' | 'pending'
  formula: string | null
}

export function shown(wb: Workbook, sheet: number, row: number, col: number): Shown {
  const c = computed(wb, sheet, row, col)
  const cell = wb.sheets[sheet]?.cells.get(cellKey(row, col))
  const v = c.value
  if (c.pending && v === null) return { text: `=${c.formula}`, kind: 'pending', formula: c.formula }
  const kind = c.pending
    ? 'pending'
    : v === null
      ? 'empty'
      : v instanceof FormulaError
        ? 'error'
        : typeof v === 'number'
          ? 'number'
          : typeof v === 'boolean'
            ? 'logical'
            : wb.kind === 'csv' && /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?%?$/.test(v.trim())
              ? 'number'
              : 'text'
  return {
    text: formatValue(v, wb.formats[cell?.format ?? 0] ?? 'General', wb.date1904),
    kind,
    formula: c.formula,
  }
}

/** Excel's built-in number formats, by id. Ids not listed (and unknown codes) read as General. */
export const BUILTIN_FORMATS: Record<number, string> = {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  5: '$#,##0',
  6: '$#,##0',
  7: '$#,##0.00',
  8: '$#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'yyyy-mm-dd',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm',
  19: 'h:mm:ss',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'yyyy-mm-dd h:mm',
  37: '#,##0',
  38: '#,##0',
  39: '#,##0.00',
  40: '#,##0.00',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mm:ss',
  48: '0.0E+0',
  49: '@',
}
for (const id of [27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]) {
  BUILTIN_FORMATS[id] = 'yyyy-mm-dd'
}

/** The format code with quoted text, colours, conditions and padding removed: what is left is pattern. */
const bare = (code: string): string =>
  code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, (m) => (/^\[(h+|m+|s+)\]$/i.test(m) ? m : ''))
    .replace(/[_*]./g, '')

const two = (n: number) => String(n).padStart(2, '0')

/**
 * A value as its number format shows it. Dates and times are written the ISO way (2026-03-14, 09:30), not
 * in the file's regional pattern; decimals, thousands separators, percentages and exponents follow the code.
 */
export function formatValue(v: Value, code: string, date1904 = false): string {
  if (v === null) return ''
  if (v instanceof FormulaError) return v.code
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (typeof v === 'string') return v
  const sections = code.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/)
  const section =
    (v < 0 && sections.length > 1
      ? sections[1]
      : v === 0 && sections.length > 2
        ? sections[2]
        : sections[0]) ?? ''
  const pattern = bare(section)
  if (pattern === '' || /^general$/i.test(pattern.trim()) || pattern.trim() === '@') {
    return generalNumber(Number(v.toPrecision(11)))
  }

  if (/[ymdhs]/i.test(pattern) && !/[0#?]/.test(pattern.replace(/\.0+/, ''))) {
    const elapsed = /\[h+\]/i.test(pattern)
    const hasDate = /[yd]/i.test(pattern) || (/m/i.test(pattern) && !/[hs]/i.test(pattern))
    const hasTime = /[hs]/i.test(pattern)
    const d = serialDate(v, date1904)
    const time = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${/s/i.test(pattern) ? `:${two(d.getUTCSeconds())}` : ''}`
    if (elapsed) {
      const seconds = Math.round(v * 86400)
      return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`
    }
    const date = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`
    return hasDate && hasTime ? `${date} ${time}` : hasDate ? date : time
  }

  const percent = pattern.includes('%')
  const n = percent ? v * 100 : v
  const decimals = /\.([0#?]+)/.exec(pattern)?.[1]?.length ?? 0
  const symbol = /[$€£¥]|\[\$([^\]-]*)/.exec(section)
  const prefix = symbol ? (symbol[1] ?? symbol[0]) : ''
  const negativeInSection = v < 0 && sections.length > 1
  const magnitude = negativeInSection ? Math.abs(n) : n
  let body: string
  if (/E[+-]/i.test(pattern)) body = magnitude.toExponential(decimals).replace('e', 'E')
  else {
    body = Math.abs(magnitude).toFixed(decimals)
    if (/[#0],[#0]/.test(pattern))
      body = body.replace(/\B(?=(\d{3})+(?!\d))/g, ',').replace(/\.(.*)$/, (m) => m.replaceAll(',', ''))
    if (magnitude < 0 && Number(body.replaceAll(',', '')) !== 0) body = `-${body}`
  }
  const text = `${prefix}${body}${percent ? '%' : ''}`
  return negativeInSection ? (section.includes('(') ? `(${text})` : `-${text}`) : text
}

/** A short name for the cell's kind of content, for the selection panel. */
export function describe(wb: Workbook, sheet: number, row: number, col: number): string {
  const s = shown(wb, sheet, row, col)
  const cell = wb.sheets[sheet]?.cells.get(cellKey(row, col))
  const code = wb.formats[cell?.format ?? 0] ?? 'General'
  if (s.kind === 'empty') return 'Empty'
  if (s.kind === 'pending') return 'Formula (computed in Excel)'
  if (s.kind === 'number' && /[ymdhs]/i.test(bare(code)) && !/[0#?]/.test(bare(code))) return 'Date or time'
  const names = { number: 'Number', text: 'Text', logical: 'Logical', error: 'Error' } as const
  return `${names[s.kind]}${s.formula !== null ? ' from a formula' : ''}`
}

/** The merged area a cell belongs to, if any. */
export function mergeAt(sheet: Sheet, row: number, col: number): Merge | null {
  return sheet.merges.find((m) => row >= m.r1 && row <= m.r2 && col >= m.c1 && col <= m.c2) ?? null
}

/** Sum, average and count of the numbers in a rectangle, for the selection panel. */
export function summarise(wb: Workbook, sheet: number, area: Merge) {
  let sum = 0
  let count = 0
  let filled = 0
  for (let r = area.r1; r <= area.r2; r++) {
    for (let c = area.c1; c <= area.c2; c++) {
      const v = computed(wb, sheet, r, c).value
      if (v !== null && v !== '') filled++
      if (typeof v === 'number') {
        sum += v
        count++
      }
    }
  }
  return { sum, count, filled, average: count > 0 ? sum / count : null }
}

export const areaName = (a: Merge): string =>
  a.r1 === a.r2 && a.c1 === a.c2 ? toA1(a.r1, a.c1) : `${toA1(a.r1, a.c1)}:${toA1(a.r2, a.c2)}`
