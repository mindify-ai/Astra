/**
 * A small spreadsheet formula engine: enough of Excel's language to keep a sheet's numbers right while its
 * cells are edited here. It parses a formula to a tree and evaluates it against a `Scope` of cell values.
 * Anything it doesn't know (an unlisted function, an array constant, a defined name) raises `Unsupported`,
 * and the caller falls back to the value the file last saved rather than showing a wrong number.
 */

export class FormulaError {
  constructor(readonly code: string) {}
}
export class Unsupported extends Error {}

export type Value = number | string | boolean | null | FormulaError
/** A rectangle of values, as a range reference yields. */
export interface Grid {
  rows: Value[][]
}
type Arg = Value | Grid

export interface Scope {
  /** A cell's value; `sheet` is null for the formula's own sheet. Unknown sheets raise `#REF!`. */
  cell(sheet: string | null, row: number, col: number): Value
  /** The used size of a sheet, which bounds whole-column and whole-row references. */
  extent(sheet: string | null): { rows: number; cols: number }
}

const err = (code: string) => new FormulaError(code)
const isGrid = (a: Arg): a is Grid => typeof a === 'object' && a !== null && !(a instanceof FormulaError)

// ── References ─────────────────────────────────────────────────────────────

export function columnName(col: number): string {
  let out = ''
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26))
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out
  return out
}

export function columnIndex(name: string): number {
  let n = 0
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** `B7` → row 6, column 1 (both from zero); null when the text isn't a cell reference. */
export function parseA1(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref.trim())
  if (!m) return null
  return { row: Number(m[2]) - 1, col: columnIndex(m[1] as string) }
}

export const toA1 = (row: number, col: number): string => `${columnName(col)}${row + 1}`

const SHIFT =
  /"(?:[^"]|"")*"|'(?:[^']|'')*'|(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(!.])|(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![\w(!.])|(?<![\w.$])(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\w.])|[A-Za-z_][\w.]*/g

/** Moves a formula's relative references by a number of rows and columns: how shared formulas are filled. */
export function shiftFormula(source: string, rows: number, cols: number): string {
  const column = (abs: string, name: string): string | null => {
    const c = abs ? columnIndex(name) : columnIndex(name) + cols
    return c < 0 ? null : `${abs}${columnName(c)}`
  }
  const line = (abs: string, number: string): string | null => {
    const r = abs ? Number(number) : Number(number) + rows
    return r < 1 ? null : `${abs}${r}`
  }
  return source.replace(
    SHIFT,
    (match, absCol, col, absRow, row, absC1, c1, absC2, c2, absR1, r1, absR2, r2) => {
      // A cell (B2), whole columns (A:C) or whole rows (1:3); strings and names pass through.
      let parts: (string | null)[]
      if (col !== undefined) parts = [column(absCol, col), line(absRow, row)]
      else if (c1 !== undefined) parts = [column(absC1, c1), ':', column(absC2, c2)]
      else if (r1 !== undefined) parts = [line(absR1, r1), ':', line(absR2, r2)]
      else return match
      return parts.includes(null) ? '#REF!' : parts.join('')
    },
  )
}

// ── Parsing ────────────────────────────────────────────────────────────────

type Node =
  | { t: 'value'; v: Value }
  | { t: 'ref'; sheet: string | null; row: number; col: number }
  | { t: 'range'; sheet: string | null; r1: number; c1: number; r2: number; c2: number }
  | { t: 'unary'; op: string; x: Node }
  | { t: 'binary'; op: string; a: Node; b: Node }
  | { t: 'call'; name: string; args: Node[] }

const CELL = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})(?![\w(])/
const COLS = /^\$?([A-Za-z]{1,3}):\$?([A-Za-z]{1,3})(?![\w(])/
const ROWS = /^\$?(\d{1,7}):\$?(\d{1,7})/
const SHEET = /^(?:'((?:[^']|'')+)'|([A-Za-z_][\w.]*))!/
const ERROR = /^#(?:DIV\/0!|N\/A|NAME\?|NULL!|NUM!|REF!|VALUE!)/
const NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/
const NAME = /^[A-Za-z_][\w.]*/

const cache = new Map<string, Node | Unsupported>()

/** Parses a formula (without its leading `=`). Results are cached by source text. */
export function parseFormula(source: string): Node {
  const hit = cache.get(source)
  if (hit instanceof Unsupported) throw hit
  if (hit) return hit
  try {
    const node = new Parser(source).parse()
    cache.set(source, node)
    return node
  } catch (e) {
    const u = e instanceof Unsupported ? e : new Unsupported(String(e))
    cache.set(source, u)
    throw u
  }
}

class Parser {
  private at = 0
  constructor(private readonly src: string) {}

  parse(): Node {
    const node = this.comparison()
    this.space()
    if (this.at < this.src.length)
      throw new Unsupported(`Unexpected "${this.src.slice(this.at, this.at + 8)}"`)
    return node
  }

  private space() {
    while (this.src[this.at] === ' ' || this.src[this.at] === '\n' || this.src[this.at] === '\r') this.at++
  }
  private take(...ops: string[]): string | null {
    this.space()
    for (const op of ops) {
      if (this.src.startsWith(op, this.at)) {
        this.at += op.length
        return op
      }
    }
    return null
  }
  private match(re: RegExp): RegExpExecArray | null {
    const m = re.exec(this.src.slice(this.at))
    if (m) this.at += m[0].length
    return m
  }

  private binary(next: () => Node, ...ops: string[]): Node {
    let a = next()
    for (let op = this.take(...ops); op; op = this.take(...ops)) a = { t: 'binary', op, a, b: next() }
    return a
  }
  private comparison = (): Node => this.binary(this.concat, '<=', '>=', '<>', '<', '>', '=')
  private concat = (): Node => this.binary(this.additive, '&')
  private additive = (): Node => this.binary(this.multiplicative, '+', '-')
  private multiplicative = (): Node => this.binary(this.power, '*', '/')
  private power = (): Node => this.binary(this.unary, '^')
  // Excel binds a leading minus tighter than `^`: -2^2 is 4.
  private unary = (): Node => {
    const op = this.take('-', '+')
    if (op) return { t: 'unary', op, x: this.unary() }
    let x = this.primary()
    while (this.take('%')) x = { t: 'unary', op: '%', x }
    return x
  }

  private primary(): Node {
    this.space()
    if (this.take('(')) {
      const inner = this.comparison()
      if (!this.take(')')) throw new Unsupported('Missing )')
      return inner
    }
    if (this.src[this.at] === '"') {
      const m = this.match(/^"((?:[^"]|"")*)"/)
      if (!m) throw new Unsupported('Unclosed string')
      return { t: 'value', v: (m[1] as string).replaceAll('""', '"') }
    }
    const error = this.match(ERROR)
    if (error) return { t: 'value', v: err(error[0]) }

    const sheetMatch = this.match(SHEET)
    const sheet = sheetMatch ? (sheetMatch[1]?.replaceAll("''", "'") ?? (sheetMatch[2] as string)) : null
    const cols = this.match(COLS)
    if (cols) {
      return {
        t: 'range',
        sheet,
        r1: 0,
        c1: columnIndex(cols[1] as string),
        r2: Number.POSITIVE_INFINITY,
        c2: columnIndex(cols[2] as string),
      }
    }
    const cell = this.match(CELL)
    if (cell) {
      const a = { row: Number(cell[2]) - 1, col: columnIndex(cell[1] as string) }
      if (this.src[this.at] === ':') {
        const save = this.at
        this.at++
        const other = this.match(CELL)
        if (other) {
          const b = { row: Number(other[2]) - 1, col: columnIndex(other[1] as string) }
          return {
            t: 'range',
            sheet,
            r1: Math.min(a.row, b.row),
            c1: Math.min(a.col, b.col),
            r2: Math.max(a.row, b.row),
            c2: Math.max(a.col, b.col),
          }
        }
        this.at = save
      }
      return { t: 'ref', sheet, ...a }
    }
    const rows = this.match(ROWS)
    if (rows) {
      return {
        t: 'range',
        sheet,
        r1: Number(rows[1]) - 1,
        c1: 0,
        r2: Number(rows[2]) - 1,
        c2: Number.POSITIVE_INFINITY,
      }
    }
    if (sheet !== null) throw new Unsupported('A sheet name without a reference')

    const number = this.match(NUMBER)
    if (number) return { t: 'value', v: Number(number[0]) }
    const name = this.match(NAME)
    if (name) {
      const upper = name[0].toUpperCase()
      if (this.take('(')) {
        const args: Node[] = []
        if (!this.take(')')) {
          do {
            this.space()
            // An omitted argument, as in IF(A1,,0), is an empty value.
            if (this.src[this.at] === ',' || this.src[this.at] === ')') args.push({ t: 'value', v: null })
            else args.push(this.comparison())
          } while (this.take(','))
          if (!this.take(')')) throw new Unsupported('Missing )')
        }
        return { t: 'call', name: upper.replace(/^_XLFN\./, ''), args }
      }
      if (upper === 'TRUE') return { t: 'value', v: true }
      if (upper === 'FALSE') return { t: 'value', v: false }
      throw new Unsupported(`The name ${name[0]}`)
    }
    throw new Unsupported(`Unexpected "${this.src.slice(this.at, this.at + 8)}"`)
  }
}

// ── Evaluation ─────────────────────────────────────────────────────────────

export function evaluate(node: Node, scope: Scope): Value {
  const out = evalNode(node, scope)
  return isGrid(out) ? single(out) : out
}

/** A range used where one value is expected: a single cell passes, a bigger range is `#VALUE!`. */
function single(g: Grid): Value {
  if (g.rows.length === 1 && g.rows[0]?.length === 1) return g.rows[0][0] as Value
  return err('#VALUE!')
}

function evalNode(node: Node, scope: Scope): Arg {
  switch (node.t) {
    case 'value':
      return node.v
    case 'ref':
      return scope.cell(node.sheet, node.row, node.col)
    case 'range': {
      const size = scope.extent(node.sheet)
      const r2 = Math.min(node.r2, Math.max(size.rows - 1, node.r1))
      const c2 = Math.min(node.c2, Math.max(size.cols - 1, node.c1))
      const rows: Value[][] = []
      for (let r = node.r1; r <= r2; r++) {
        const row: Value[] = []
        for (let c = node.c1; c <= c2; c++) row.push(scope.cell(node.sheet, r, c))
        rows.push(row)
      }
      return { rows }
    }
    case 'unary': {
      const x = toNumber(scalar(evalNode(node.x, scope)))
      if (x instanceof FormulaError) return x
      return node.op === '-' ? -x : node.op === '%' ? x / 100 : x
    }
    case 'binary':
      return binary(node.op, scalar(evalNode(node.a, scope)), scalar(evalNode(node.b, scope)))
    case 'call':
      return call(node.name, node.args, scope)
  }
}

const scalar = (a: Arg): Value => (isGrid(a) ? single(a) : a)

function toNumber(v: Value): number | FormulaError {
  if (v instanceof FormulaError) return v
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v === null) return 0
  const text = v.trim()
  const n = text === '' ? Number.NaN : Number(text)
  return Number.isFinite(n) ? n : err('#VALUE!')
}

/** A number as Excel's General format writes it into text. */
export function generalNumber(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n)
  return String(Number(n.toPrecision(15)))
}

function toText(v: Value): string | FormulaError {
  if (v instanceof FormulaError) return v
  if (v === null) return ''
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  return typeof v === 'number' ? generalNumber(v) : v
}

/** Excel's ordering: numbers before text before logical values; text compares without case. */
function compare(a: Value, b: Value): number {
  const rank = (v: Value) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2)
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0
  if (rank(a) !== rank(b)) return rank(a) - rank(b)
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase()
    const y = b.toLowerCase()
    return x < y ? -1 : x > y ? 1 : 0
  }
  return Number(a) - Number(b)
}

function binary(op: string, a: Value, b: Value): Value {
  if (a instanceof FormulaError) return a
  if (b instanceof FormulaError) return b
  switch (op) {
    case '&': {
      return (toText(a) as string) + (toText(b) as string)
    }
    case '=':
      return compare(a, b) === 0
    case '<>':
      return compare(a, b) !== 0
    case '<':
      return compare(a, b) < 0
    case '>':
      return compare(a, b) > 0
    case '<=':
      return compare(a, b) <= 0
    case '>=':
      return compare(a, b) >= 0
  }
  const x = toNumber(a)
  const y = toNumber(b)
  if (x instanceof FormulaError) return x
  if (y instanceof FormulaError) return y
  let out: number
  switch (op) {
    case '+':
      out = x + y
      break
    case '-':
      out = x - y
      break
    case '*':
      out = x * y
      break
    case '/':
      if (y === 0) return err('#DIV/0!')
      out = x / y
      break
    default:
      out = x ** y
  }
  return Number.isFinite(out) ? out : err('#NUM!')
}

// ── Functions ──────────────────────────────────────────────────────────────

const flat = (args: Arg[]): Value[] => args.flatMap((a) => (isGrid(a) ? a.rows.flat() : [a]))

/**
 * The numbers an aggregate sees. In a range only numbers count (text and logical values are skipped);
 * an argument typed into the formula is converted. The first error found is returned instead.
 */
function numbers(args: Arg[]): number[] | FormulaError {
  const out: number[] = []
  for (const a of args) {
    if (isGrid(a)) {
      for (const v of a.rows.flat()) {
        if (v instanceof FormulaError) return v
        if (typeof v === 'number') out.push(v)
      }
    } else if (a !== null) {
      const n = toNumber(a)
      if (n instanceof FormulaError) return n
      out.push(n)
    }
  }
  return out
}

/** A SUMIF-style test: `">=10"`, `"<>done"`, `"a*"` or a plain value to equal. */
function criterion(c: Value): (v: Value) => boolean {
  if (typeof c !== 'string') return (v) => v !== null && compare(v, c) === 0
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(c) as RegExpExecArray
  const op = m[1] ?? '='
  const raw = m[2] as string
  const n = raw.trim() === '' ? Number.NaN : Number(raw)
  if (Number.isFinite(n)) {
    return (v) => {
      const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN
      if (!Number.isFinite(x)) return op === '<>'
      return binary(op, x, n) === true
    }
  }
  if (op === '=' || op === '<>') {
    const pattern = raw
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/~?\*/g, (s) => (s === '*' ? '.*' : '\\*'))
    const re = new RegExp(`^${pattern.replace(/~?\?/g, (s) => (s === '?' ? '.' : '\\?'))}$`, 'is')
    return (v) => re.test(v === null ? '' : String(toText(v))) === (op === '=')
  }
  return (v) => typeof v === 'string' && binary(op, v, raw) === true
}

/** Rounds at `digits` decimals. The scaled value is cleaned to 15 digits first, so 1.005 rounds as it reads. */
const round = (x: number, digits: number, mode: (n: number) => number): number => {
  const f = 10 ** digits
  const scaled = Number((x * f).toPrecision(15))
  return (Math.sign(scaled) * mode(Math.abs(scaled))) / f
}

const DAY = 86_400_000
/** A calendar date as a serial day number (1900 system, with Excel's phantom 29 February 1900). */
export function dateSerial(y: number, m: number, d: number): number {
  const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / DAY)
  return days < 61 ? days - 1 : days
}
export function serialDate(serial: number, date1904 = false): Date {
  const whole = Math.floor(serial)
  const ms = Math.round((serial - whole) * DAY)
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, whole < 60 ? 31 : 30)
  return new Date(base + whole * DAY + ms)
}

type Fn = (args: Arg[]) => Arg

const num1 =
  (f: (x: number) => Value): Fn =>
  (args) => {
    const x = toNumber(scalar(args[0] ?? null))
    return x instanceof FormulaError ? x : f(x)
  }
const text1 =
  (f: (s: string) => Value): Fn =>
  (args) => {
    const s = toText(scalar(args[0] ?? null))
    return s instanceof FormulaError ? s : f(s)
  }
const aggregate =
  (f: (ns: number[]) => Value): Fn =>
  (args) => {
    const ns = numbers(args)
    return ns instanceof FormulaError ? ns : f(ns)
  }
/** Converts every argument to a number and applies `f`, or returns the first error. */
const numeric =
  (f: (...xs: number[]) => Value): Fn =>
  (args) => {
    const xs: number[] = []
    for (const a of args) {
      const x = toNumber(scalar(a))
      if (x instanceof FormulaError) return x
      xs.push(x)
    }
    return f(...xs)
  }

const functions: Record<string, Fn> = {
  SUM: aggregate((ns) => ns.reduce((a, b) => a + b, 0)),
  PRODUCT: aggregate((ns) => ns.reduce((a, b) => a * b, 1)),
  AVERAGE: aggregate((ns) => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : err('#DIV/0!'))),
  MIN: aggregate((ns) => (ns.length ? Math.min(...ns) : 0)),
  MAX: aggregate((ns) => (ns.length ? Math.max(...ns) : 0)),
  MEDIAN: aggregate((ns) => {
    if (!ns.length) return err('#NUM!')
    const s = [...ns].sort((a, b) => a - b)
    const mid = s.length >> 1
    return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
  }),
  COUNT: (args) =>
    args.reduce<number>(
      (n, a) =>
        n +
        (isGrid(a)
          ? a.rows.flat().filter((v) => typeof v === 'number').length
          : a !== null && typeof toNumber(a) === 'number'
            ? 1
            : 0),
      0,
    ),
  COUNTA: (args) => flat(args).filter((v) => v !== null && v !== '').length,
  COUNTBLANK: (args) => flat(args).filter((v) => v === null || v === '').length,
  SUMPRODUCT: (args) => {
    const grids = args.map((a) => (isGrid(a) ? a.rows.flat() : [a]))
    const n = grids[0]?.length ?? 0
    if (grids.some((g) => g.length !== n)) return err('#VALUE!')
    let total = 0
    for (let i = 0; i < n; i++) {
      let p = 1
      for (const g of grids) {
        const v = g[i] as Value
        if (v instanceof FormulaError) return v
        p *= typeof v === 'number' ? v : 0
      }
      total += p
    }
    return total
  },
  SUMIF: (args) => conditional(args, (ns) => ns.reduce((a, b) => a + b, 0)),
  AVERAGEIF: (args) =>
    conditional(args, (ns) => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : err('#DIV/0!'))),
  COUNTIF: (args) => {
    const test = criterion(scalar(args[1] ?? null))
    return flat([args[0] ?? null]).filter(test).length
  },
  ABS: num1(Math.abs),
  INT: num1(Math.floor),
  SQRT: num1((x) => (x < 0 ? err('#NUM!') : Math.sqrt(x))),
  EXP: num1(Math.exp),
  LN: num1((x) => (x <= 0 ? err('#NUM!') : Math.log(x))),
  LOG10: num1((x) => (x <= 0 ? err('#NUM!') : Math.log10(x))),
  SIGN: num1(Math.sign),
  PI: () => Math.PI,
  ROUND: numeric((x, d = 0) => round(x, d, Math.round)),
  ROUNDUP: numeric((x, d = 0) => round(x, d, Math.ceil)),
  ROUNDDOWN: numeric((x, d = 0) => round(x, d, Math.floor)),
  TRUNC: numeric((x, d = 0) => round(x, d, Math.floor)),
  POWER: numeric((x, y = 1) => binary('^', x, y)),
  MOD: numeric((x, y = 1) => (y === 0 ? err('#DIV/0!') : x - y * Math.floor(x / y))),
  NOT: (args) => {
    const v = toNumber(scalar(args[0] ?? null))
    return v instanceof FormulaError ? v : v === 0
  },
  TRUE: () => true,
  FALSE: () => false,
  ISBLANK: (args) => scalar(args[0] ?? null) === null,
  ISNUMBER: (args) => typeof scalar(args[0] ?? null) === 'number',
  ISTEXT: (args) => typeof scalar(args[0] ?? null) === 'string',
  ISERROR: (args) => scalar(args[0] ?? null) instanceof FormulaError,
  ISNA: (args) => {
    const v = scalar(args[0] ?? null)
    return v instanceof FormulaError && v.code === '#N/A'
  },
  NA: () => err('#N/A'),
  CONCATENATE: (args) => joinText(args.map(scalar)),
  CONCAT: (args) => joinText(flat(args)),
  LEN: text1((s) => s.length),
  UPPER: text1((s) => s.toUpperCase()),
  LOWER: text1((s) => s.toLowerCase()),
  TRIM: text1((s) => s.trim().replace(/ +/g, ' ')),
  VALUE: (args) => toNumber(scalar(args[0] ?? null)),
  LEFT: (args) => part(args, (s, n = 1) => s.slice(0, n)),
  RIGHT: (args) => part(args, (s, n = 1) => (n === 0 ? '' : s.slice(-n))),
  MID: (args) =>
    part(args, (s, start = 1, n = 0) => (start < 1 ? err('#VALUE!') : s.slice(start - 1, start - 1 + n))),
  DATE: numeric((y, m, d) => dateSerial(y, m, d)),
  YEAR: num1((x) => serialDate(x).getUTCFullYear()),
  MONTH: num1((x) => serialDate(x).getUTCMonth() + 1),
  DAY: num1((x) => serialDate(x).getUTCDate()),
  INDEX: (args) => {
    const g = args[0]
    if (!g || !isGrid(g)) return err('#VALUE!')
    const a = toNumber(scalar(args[1] ?? 1))
    const b = toNumber(scalar(args[2] ?? null))
    if (a instanceof FormulaError) return a
    if (b instanceof FormulaError) return b
    // With one index, a single row or column is indexed along its length.
    const oneRow = g.rows.length === 1 && args.length < 3
    const row = oneRow ? 1 : a || 1
    const col = oneRow ? a : b || 1
    const v = g.rows[row - 1]?.[col - 1]
    return v === undefined ? err('#REF!') : v
  },
  MATCH: (args) => {
    const needle = scalar(args[0] ?? null)
    const g = args[1]
    const mode = toNumber(scalar(args[2] ?? 1))
    if (needle instanceof FormulaError) return needle
    if (mode instanceof FormulaError) return mode
    const values = g && isGrid(g) ? g.rows.flat() : [g ?? null]
    const at = lookup(values as Value[], needle, mode)
    return at < 0 ? err('#N/A') : at + 1
  },
  VLOOKUP: (args) => {
    const needle = scalar(args[0] ?? null)
    const g = args[1]
    const col = toNumber(scalar(args[2] ?? null))
    const approximate = toNumber(scalar(args[3] ?? true))
    if (needle instanceof FormulaError) return needle
    if (col instanceof FormulaError) return col
    if (approximate instanceof FormulaError) return approximate
    if (!g || !isGrid(g)) return err('#N/A')
    const at = lookup(
      g.rows.map((r) => r[0] as Value),
      needle,
      approximate ? 1 : 0,
    )
    if (at < 0) return err('#N/A')
    const v = g.rows[at]?.[col - 1]
    return v === undefined ? err('#REF!') : v
  },
}

function conditional(args: Arg[], f: (ns: number[]) => Value): Value {
  const range = flat([args[0] ?? null])
  const sums = args.length > 2 ? flat([args[2] ?? null]) : range
  const test = criterion(scalar(args[1] ?? null))
  const picked: number[] = []
  for (let i = 0; i < range.length; i++) {
    const v = sums[i]
    if (!test(range[i] as Value)) continue
    if (v instanceof FormulaError) return v
    if (typeof v === 'number') picked.push(v)
  }
  return f(picked)
}

function joinText(values: Value[]): Value {
  let out = ''
  for (const v of values) {
    const s = toText(v)
    if (s instanceof FormulaError) return s
    out += s
  }
  return out
}

function part(args: Arg[], f: (s: string, ...ns: number[]) => Value): Value {
  const s = toText(scalar(args[0] ?? null))
  if (s instanceof FormulaError) return s
  const ns: number[] = []
  for (const a of args.slice(1)) {
    const n = toNumber(scalar(a))
    if (n instanceof FormulaError) return n
    if (n < 0) return err('#VALUE!')
    ns.push(Math.floor(n))
  }
  return f(s, ...ns)
}

/** The position of `needle`: exact (mode 0), or the last value not above it in an ascending list (mode 1). */
function lookup(values: Value[], needle: Value, mode: number): number {
  if (mode === 0) {
    const test = typeof needle === 'string' && /[*?]/.test(needle) ? criterion(needle) : null
    return values.findIndex((v) => (test ? test(v) : v !== null && compare(v, needle) === 0))
  }
  let best = -1
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as Value
    if (v === null || v instanceof FormulaError || typeof v !== typeof needle) continue
    const c = compare(v, needle)
    if (mode > 0 ? c <= 0 : c >= 0) best = i
    else if (mode > 0) break
  }
  return best
}

function call(name: string, args: Node[], scope: Scope): Arg {
  // These decide which arguments to evaluate, so an error in the branch not taken doesn't spread.
  switch (name) {
    case 'IF': {
      const test = toNumber(scalar(evalNode(args[0] ?? { t: 'value', v: null }, scope)))
      if (test instanceof FormulaError) return test
      const branch = test !== 0 ? args[1] : args[2]
      return branch ? evalNode(branch, scope) : test !== 0
    }
    case 'IFERROR':
    case 'IFNA': {
      const v = evalNode(args[0] ?? { t: 'value', v: null }, scope)
      const failed = v instanceof FormulaError && (name === 'IFERROR' || v.code === '#N/A')
      return failed ? evalNode(args[1] ?? { t: 'value', v: null }, scope) : v
    }
    case 'AND':
    case 'OR': {
      let seen = false
      let out = name === 'AND'
      for (const v of flat(args.map((a) => evalNode(a, scope)))) {
        if (v instanceof FormulaError) return v
        if (v === null || typeof v === 'string') continue
        seen = true
        const truthy = v !== 0 && v !== false
        out = name === 'AND' ? out && truthy : out || truthy
      }
      return seen ? out : err('#VALUE!')
    }
  }
  const fn = functions[name]
  if (!fn) throw new Unsupported(`The function ${name}`)
  return fn(args.map((a) => evalNode(a, scope)))
}

/** The functions this engine computes, for the editor's note about the rest. */
export const supportedFunctions: readonly string[] = [
  ...Object.keys(functions),
  'IF',
  'IFERROR',
  'IFNA',
  'AND',
  'OR',
].sort()
