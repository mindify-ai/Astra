/**
 * Jupyter notebooks (`.ipynb`, nbformat 4): read into a list of cells, edited, and written back.
 *
 * A notebook is JSON, and a person's notebook is usually under version control, so writing one back must not
 * rewrite the file. A cell that wasn't edited is written as the very text it had in the file. An edited
 * cell keeps its own text too, with only the values that changed (its source, outputs or execution count)
 * written again, in the file's indentation. A new cell is written the way Jupyter writes one: sorted keys,
 * source as a list of lines. Saving a notebook that wasn't changed gives back the same bytes.
 *
 * Running a cell (`kernel.ts`, `execution.ts`) is an edit like any other: its outputs and execution count
 * are set with `setExecution`, and only that cell is written again.
 */

export type CellType = 'code' | 'markdown' | 'raw'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }

/** A MIME bundle: each representation of one output, by MIME type. */
export type MimeBundle = Readonly<Record<string, unknown>>

export type Output =
  | { type: 'stream'; name: string; text: string }
  | {
      type: 'display_data' | 'execute_result'
      data: MimeBundle
      metadata: Readonly<Record<string, unknown>>
      executionCount: number | null
    }
  | { type: 'error'; ename: string; evalue: string; traceback: readonly string[] }
  | { type: 'unknown'; outputType: string }

export interface Cell {
  /** Stable for the life of the open notebook (React keys, selection); not written to the file. */
  readonly key: string
  /** The cell as it is now. */
  readonly json: JsonObject
  /** The cell as it was last read or written, with its text in the file; null for a new cell. */
  readonly written: { readonly json: JsonObject; readonly text: string } | null
}

interface Layout {
  /** The file up to and including the `[` of the cells list. */
  head: string
  /** From the `]` of the cells list to the end. */
  tail: string
  /** Between `[` and the first cell, between cells, and after the last one. */
  lead: string
  sep: string
  trail: string
  /** One level of indentation ('' for a file written without line breaks), and a cell's indentation. */
  unit: string
  cellIndent: string
}

export interface Notebook {
  readonly nbformat: number
  readonly minor: number
  /** The kernel the notebook was last run with (`metadata.kernelspec`). */
  readonly kernel: { readonly name: string | null; readonly displayName: string | null }
  /** The language of its code cells (`metadata.language_info`, else the kernel's). */
  readonly language: { readonly name: string; readonly version: string | null }
  /** Whether cells carry ids (nbformat 4.5 and later): a new cell gets one. */
  readonly ids: boolean
  readonly cells: readonly Cell[]
  readonly layout: Layout
}

/** A notebook that can't be read, with a message a person can act on. */
export class NotebookError extends Error {
  override name = 'NotebookError'
}

// ── Reading ────────────────────────────────────────────────────────────────

let nextKey = 0
const newKey = () => `cell-${++nextKey}`

const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** Text that nbformat stores either as one string or as a list of lines. */
export function joinText(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : '')).join('')
  return ''
}

export function openNotebook(text: string): Notebook {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch (err) {
    throw new NotebookError(
      `The notebook isn't valid JSON (${err instanceof Error ? err.message : String(err)}).`,
    )
  }
  if (!isObject(root)) throw new NotebookError('The notebook should be a JSON object.')
  const nbformat = typeof root.nbformat === 'number' ? root.nbformat : null
  if (nbformat === null) throw new NotebookError('The file has no nbformat version, so it is not a notebook.')
  if (nbformat < 4) {
    throw new NotebookError(
      `This is a version ${nbformat} notebook. Convert it to version 4 with \`jupyter nbconvert --to notebook\` to open it here.`,
    )
  }
  if (nbformat > 4)
    throw new NotebookError(`Notebook format ${nbformat} is newer than this editor reads (4).`)
  if (!Array.isArray(root.cells)) throw new NotebookError('The notebook has no list of cells.')
  const minor = typeof root.nbformat_minor === 'number' ? root.nbformat_minor : 0

  const top = objectSpans(text, skipSpace(text, 0))
  const cellsSpan = top.get('cells')
  if (!cellsSpan) throw new NotebookError('The notebook has no list of cells.')
  const items = arraySpans(text, cellsSpan.start)
  const unit = indentUnit(text)
  const keyIndent = lineIndent(text, cellsSpan.start)
  const cellIndent = keyIndent + unit
  const first = items[0]
  const last = items[items.length - 1]
  const layout: Layout = {
    head: text.slice(0, cellsSpan.start + 1),
    tail: text.slice(cellsSpan.end - 1),
    unit,
    cellIndent,
    lead: first ? text.slice(cellsSpan.start + 1, first.start) : unit ? `\n${cellIndent}` : '',
    sep:
      items.length > 1
        ? text.slice((first as Span).end, (items[1] as Span).start)
        : unit
          ? `,\n${cellIndent}`
          : ',',
    trail: last ? text.slice(last.end, cellsSpan.end - 1) : unit ? `\n${keyIndent}` : '',
  }

  const cells = (root.cells as Json[]).map((json, i): Cell => {
    if (!isObject(json)) throw new NotebookError(`Cell ${i + 1} isn't a JSON object.`)
    const span = items[i] as Span
    return { key: newKey(), json, written: { json, text: text.slice(span.start, span.end) } }
  })

  const metadata = isObject(root.metadata) ? root.metadata : {}
  const kernelspec = isObject(metadata.kernelspec) ? metadata.kernelspec : {}
  const info = isObject(metadata.language_info) ? metadata.language_info : {}
  const language = str(info.name) ?? str(kernelspec.language) ?? 'python'
  return {
    nbformat,
    minor,
    kernel: { name: str(kernelspec.name), displayName: str(kernelspec.display_name) },
    language: { name: language.toLowerCase(), version: str(info.version) },
    ids: minor >= 5 || cells.some((c) => typeof c.json.id === 'string'),
    cells,
    layout,
  }
}

// ── What a cell holds ──────────────────────────────────────────────────────

export interface CellView {
  type: CellType
  id: string | null
  source: string
  executionCount: number | null
  outputs: readonly Output[]
  /** Pictures a Markdown cell embeds (`attachment:name`), by name. */
  attachments: Readonly<Record<string, MimeBundle>>
}

const views = new WeakMap<JsonObject, CellView>()
const outputViews = new WeakMap<object, Output>()

export function cellType(json: JsonObject): CellType {
  return json.cell_type === 'code' || json.cell_type === 'markdown' ? json.cell_type : 'raw'
}

/** What a cell holds, read from its JSON (cached: a cell's JSON never changes in place). */
export function viewOf(cell: Cell): CellView {
  const json = cell.json
  let view = views.get(json)
  if (!view) {
    const attachments: Record<string, MimeBundle> = {}
    if (isObject(json.attachments)) {
      for (const [name, bundle] of Object.entries(json.attachments)) {
        if (isObject(bundle)) attachments[name] = bundle
      }
    }
    view = {
      type: cellType(json),
      id: str(json.id),
      source: joinText(json.source),
      executionCount: typeof json.execution_count === 'number' ? json.execution_count : null,
      outputs: Array.isArray(json.outputs) ? json.outputs.map(readOutput) : [],
      attachments,
    }
    views.set(json, view)
  }
  return view
}

function readOutput(raw: Json): Output {
  if (!isObject(raw)) return { type: 'unknown', outputType: typeof raw }
  const cached = outputViews.get(raw)
  if (cached) return cached
  let out: Output
  switch (raw.output_type) {
    case 'stream':
      out = { type: 'stream', name: str(raw.name) ?? 'stdout', text: joinText(raw.text) }
      break
    case 'display_data':
    case 'execute_result':
      out = {
        type: raw.output_type,
        data: isObject(raw.data) ? raw.data : {},
        metadata: isObject(raw.metadata) ? raw.metadata : {},
        executionCount: typeof raw.execution_count === 'number' ? raw.execution_count : null,
      }
      break
    case 'error':
      out = {
        type: 'error',
        ename: str(raw.ename) ?? 'Error',
        evalue: str(raw.evalue) ?? '',
        traceback: Array.isArray(raw.traceback)
          ? raw.traceback.map((l) => (typeof l === 'string' ? l : ''))
          : [],
      }
      break
    default:
      out = { type: 'unknown', outputType: str(raw.output_type) ?? 'unknown' }
  }
  outputViews.set(raw, out)
  return out
}

/** Whether a cell was edited since it was read or last written. */
export const isEdited = (cell: Cell) => cell.written?.json !== cell.json

// ── Choosing what to draw ──────────────────────────────────────────────────

/** The representations a notebook view can draw, best first (Jupyter's own order). */
const PREFERENCE = [
  'application/vnd.jupyter.widget-view+json',
  'text/html',
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/markdown',
  'text/latex',
  'application/json',
  'text/plain',
] as const
export type Mime = (typeof PREFERENCE)[number]

/**
 * The representation of an output to draw, and whether a richer one was passed over because it runs code
 * (an interactive chart's HTML and script, a widget) that the editor never runs.
 */
export function chooseMime(data: MimeBundle): { mime: Mime; value: unknown; interactive: boolean } | null {
  let interactive = false
  for (const mime of PREFERENCE) {
    if (!(mime in data)) continue
    const value = data[mime]
    if (mime === 'application/vnd.jupyter.widget-view+json') {
      interactive = true
      continue
    }
    if (mime === 'text/html' && /<script[\s>]/i.test(joinText(value))) {
      interactive = true
      continue
    }
    return { mime, value, interactive }
  }
  // Only the code that draws something interactive: draw nothing, but say what is there.
  if (interactive) return { mime: 'text/plain', value: '', interactive }
  return null
}

// ── Editing ────────────────────────────────────────────────────────────────

const withCells = (nb: Notebook, cells: readonly Cell[]): Notebook => ({ ...nb, cells })

const replace = (nb: Notebook, key: string, json: JsonObject): Notebook =>
  withCells(
    nb,
    nb.cells.map((c) => (c.key === key ? { ...c, json } : c)),
  )

/** The source in the shape the cell already uses: one string, or (as Jupyter writes it) a list of lines. */
function sourceJson(source: string, before: unknown): Json {
  return typeof before === 'string' ? source : splitLines(source)
}

/** Lines with their line breaks, as nbformat stores multi-line text. */
export function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

export function setSource(nb: Notebook, key: string, source: string): Notebook {
  const cell = nb.cells.find((c) => c.key === key)
  if (!cell || viewOf(cell).source === source) return nb
  return replace(nb, key, { ...cell.json, source: sourceJson(source, cell.json.source) })
}

/** A new cell's JSON, keys in the order Jupyter writes them. */
function freshJson(type: CellType, source: string, id: string | null, extra: JsonObject = {}): JsonObject {
  const json: JsonObject = { cell_type: type }
  if (type === 'code') json.execution_count = null
  if (id !== null) json.id = id
  json.metadata = isObject(extra.metadata) ? extra.metadata : {}
  if (type === 'code') json.outputs = []
  if (type !== 'code' && isObject(extra.attachments)) json.attachments = extra.attachments
  json.source = splitLines(source)
  return Object.fromEntries(Object.entries(json).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

export function setType(nb: Notebook, key: string, type: CellType): Notebook {
  const cell = nb.cells.find((c) => c.key === key)
  if (!cell || cellType(cell.json) === type) return nb
  const view = viewOf(cell)
  const json = freshJson(type, view.source, view.id, cell.json)
  // Keep the shape the source had (a string stays a string).
  json.source = sourceJson(view.source, cell.json.source)
  return replace(nb, key, json)
}

/** A cell id as Jupyter makes them: unique in the notebook, letters, digits and dashes. */
export function newCellId(taken: ReadonlySet<string>): string {
  for (;;) {
    const bytes = new Uint8Array(4)
    globalThis.crypto.getRandomValues(bytes)
    const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    if (!taken.has(id)) return id
  }
}

const takenIds = (nb: Notebook) =>
  new Set(nb.cells.map((c) => viewOf(c).id).filter((id): id is string => id !== null))

/** Inserts an empty cell at `index`; returns the notebook and the new cell's key. */
export function insertCell(
  nb: Notebook,
  index: number,
  type: CellType,
  source = '',
): { notebook: Notebook; key: string } {
  const cell: Cell = {
    key: newKey(),
    json: freshJson(type, source, nb.ids ? newCellId(takenIds(nb)) : null),
    written: null,
  }
  const cells = [...nb.cells]
  cells.splice(Math.max(0, Math.min(index, cells.length)), 0, cell)
  return { notebook: withCells(nb, cells), key: cell.key }
}

export function deleteCells(nb: Notebook, keys: ReadonlySet<string>): Notebook {
  return withCells(
    nb,
    nb.cells.filter((c) => !keys.has(c.key)),
  )
}

/** Moves a cell up (`by` < 0) or down; a move past either end does nothing. */
export function moveCell(nb: Notebook, key: string, by: number): Notebook {
  const from = nb.cells.findIndex((c) => c.key === key)
  const to = from + by
  if (from < 0 || to < 0 || to >= nb.cells.length) return nb
  const cells = [...nb.cells]
  const [cell] = cells.splice(from, 1)
  cells.splice(to, 0, cell as Cell)
  return withCells(nb, cells)
}

/** Clears the outputs and execution counts of the given code cells (all of them when `keys` is null). */
export function clearOutputs(nb: Notebook, keys: ReadonlySet<string> | null): Notebook {
  let changed = false
  const cells = nb.cells.map((c) => {
    if (keys && !keys.has(c.key)) return c
    const view = viewOf(c)
    if (view.type !== 'code' || (view.outputs.length === 0 && view.executionCount === null)) return c
    changed = true
    return { ...c, json: { ...c.json, execution_count: null, outputs: [] } }
  })
  return changed ? withCells(nb, cells) : nb
}

/**
 * Sets what running a code cell gave: its execution count and its outputs (as nbformat stores them). The
 * same count and the same outputs change nothing.
 */
export function setExecution(
  nb: Notebook,
  key: string,
  executionCount: number | null,
  outputs: readonly Json[],
): Notebook {
  const cell = nb.cells.find((c) => c.key === key)
  if (!cell || cellType(cell.json) !== 'code') return nb
  const before = Array.isArray(cell.json.outputs) ? cell.json.outputs : null
  const same = before !== null && before.length === outputs.length && before.every((o, i) => o === outputs[i])
  const count = typeof cell.json.execution_count === 'number' ? cell.json.execution_count : null
  if (same && count === executionCount && 'execution_count' in cell.json) return nb
  return replace(nb, key, {
    ...cell.json,
    execution_count: executionCount,
    outputs: same ? before : [...outputs],
  })
}

/** Pastes copies of cells at `index`, each with a new id where the notebook uses ids; returns their keys. */
export function pasteCells(
  nb: Notebook,
  index: number,
  copies: readonly JsonObject[],
): { notebook: Notebook; keys: string[] } {
  const taken = takenIds(nb)
  const pasted = copies.map((json): Cell => {
    let copy = json
    if (nb.ids) {
      const id = newCellId(taken)
      taken.add(id)
      copy = 'id' in json ? { ...json, id } : freshJsonWithId(json, id)
    } else if ('id' in json) {
      const { id: _, ...rest } = json
      copy = rest
    }
    return { key: newKey(), json: copy, written: null }
  })
  const cells = [...nb.cells]
  cells.splice(Math.max(0, Math.min(index, cells.length)), 0, ...pasted)
  return { notebook: withCells(nb, cells), keys: pasted.map((c) => c.key) }
}

/** Adds an id to a cell written without one, where Jupyter would put it (keys stay sorted if they were). */
function freshJsonWithId(json: JsonObject, id: string): JsonObject {
  const entries = Object.entries(json)
  const at = entries.findIndex(([k]) => k > 'id')
  entries.splice(at < 0 ? entries.length : at, 0, ['id', id])
  return Object.fromEntries(entries)
}

// ── Writing ────────────────────────────────────────────────────────────────

/** The notebook as file text, and the notebook with every cell now matching that text. */
export function writeNotebook(nb: Notebook): { text: string; notebook: Notebook } {
  const { layout } = nb
  let changed = false
  const cells = nb.cells.map((cell) => {
    if (cell.written && cell.written.json === cell.json) return cell
    changed = true
    return { ...cell, written: { json: cell.json, text: writeCell(cell, layout) } }
  })
  const texts = cells.map((c) => (c.written as { text: string }).text)
  const body = texts.length > 0 ? layout.lead + texts.join(layout.sep) + layout.trail : ''
  const text = layout.head + body + layout.tail
  return { text, notebook: changed ? withCells(nb, cells) : nb }
}

const stringify = (value: Json, unit: string, indent: string) => {
  const out = unit ? JSON.stringify(value, null, unit) : JSON.stringify(value)
  return indent ? out.replace(/\n/g, `\n${indent}`) : out
}

function writeCell(cell: Cell, layout: Layout): string {
  const { json, written } = cell
  const { unit, cellIndent } = layout
  if (written) {
    const before = Object.keys(written.json)
    const after = Object.keys(json)
    // The same keys in the same order: write only the values that changed into the cell's own text.
    if (before.length === after.length && before.every((k, i) => k === after[i])) {
      const spans = objectSpans(written.text, 0)
      const edits = after
        .filter((k) => json[k] !== written.json[k])
        .map((k) => ({ span: spans.get(k) as Span, value: json[k] as Json }))
        .filter((e) => e.span)
        .sort((a, b) => b.span.start - a.span.start)
      let text = written.text
      for (const { span, value } of edits) {
        text = text.slice(0, span.start) + stringify(value, unit, cellIndent + unit) + text.slice(span.end)
      }
      return text
    }
  }
  return stringify(json, unit, cellIndent)
}

// ── Where values are in the text ───────────────────────────────────────────

interface Span {
  start: number
  end: number
}

const isSpace = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09

function skipSpace(text: string, i: number): number {
  while (i < text.length && isSpace(text.charCodeAt(i))) i++
  return i
}

function skipString(text: string, i: number): number {
  // text[i] is the opening quote.
  for (i++; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x5c) i++
    else if (c === 0x22) return i + 1
  }
  throw new NotebookError('The notebook ends inside a string.')
}

/** The index just past the JSON value starting at `i` (the text is known to be valid JSON). */
function skipValue(text: string, i: number): number {
  const c = text[i]
  if (c === '"') return skipString(text, i)
  if (c === '{' || c === '[') {
    let depth = 0
    for (; i < text.length; i++) {
      const ch = text[i]
      if (ch === '"') i = skipString(text, i) - 1
      else if (ch === '{' || ch === '[') depth++
      else if (ch === '}' || ch === ']') {
        depth--
        if (depth === 0) return i + 1
      }
    }
    throw new NotebookError('The notebook ends inside a list or object.')
  }
  while (i < text.length && !/[\s,\]}]/.test(text[i] as string)) i++
  return i
}

/** The span of each value of the object starting at `start`, by key. */
function objectSpans(text: string, start: number): Map<string, Span> {
  const out = new Map<string, Span>()
  let i = skipSpace(text, start + 1)
  while (i < text.length && text[i] !== '}') {
    const keyEnd = skipString(text, i)
    const key = JSON.parse(text.slice(i, keyEnd)) as string
    i = skipSpace(text, skipSpace(text, keyEnd) + 1)
    const end = skipValue(text, i)
    out.set(key, { start: i, end })
    i = skipSpace(text, end)
    if (text[i] === ',') i = skipSpace(text, i + 1)
  }
  return out
}

/** The span of each item of the list starting at `start`. */
function arraySpans(text: string, start: number): Span[] {
  const out: Span[] = []
  let i = skipSpace(text, start + 1)
  while (i < text.length && text[i] !== ']') {
    const end = skipValue(text, i)
    out.push({ start: i, end })
    i = skipSpace(text, end)
    if (text[i] === ',') i = skipSpace(text, i + 1)
  }
  return out
}

/** The file's indentation step: Jupyter writes one space; '' when the file has no line breaks. */
function indentUnit(text: string): string {
  const m = /\n([ \t]+)\S/.exec(text)
  return m ? (m[1] as string) : text.includes('\n') ? ' ' : ''
}

function lineIndent(text: string, at: number): string {
  const lineStart = text.lastIndexOf('\n', at) + 1
  return /^[ \t]*/.exec(text.slice(lineStart, at))?.[0] ?? ''
}

// ── Summaries ──────────────────────────────────────────────────────────────

export interface Heading {
  /** Unique in the outline. */
  id: string
  /** The cell the heading is in. */
  key: string
  level: number
  text: string
}

/** The headings of the Markdown cells, for an outline. Lines inside fenced code are skipped. */
export function headings(nb: Notebook): Heading[] {
  const out: Heading[] = []
  for (const cell of nb.cells) {
    const view = viewOf(cell)
    if (view.type !== 'markdown') continue
    let fence: string | null = null
    for (const line of view.source.split('\n')) {
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
      if (f) {
        const mark = (f[1] as string)[0] as string
        if (fence === null) fence = mark
        else if (fence === mark) fence = null
        continue
      }
      if (fence) continue
      const h = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (h) {
        out.push({
          id: `${cell.key}:${out.length}`,
          key: cell.key,
          level: (h[1] as string).length,
          text: (h[2] as string).replace(/[*_`]/g, ''),
        })
      }
    }
  }
  return out
}

export interface NotebookStats {
  code: number
  markdown: number
  raw: number
  /** Code cells with an execution count. */
  run: number
  /** Cells whose outputs include an error, in order. */
  errors: string[]
  /** The execution counts don't increase down the notebook: it was run out of order. */
  outOfOrder: boolean
}

export function notebookStats(nb: Notebook): NotebookStats {
  const stats: NotebookStats = { code: 0, markdown: 0, raw: 0, run: 0, errors: [], outOfOrder: false }
  let last = 0
  for (const cell of nb.cells) {
    const view = viewOf(cell)
    stats[view.type]++
    if (view.type !== 'code') continue
    if (view.executionCount !== null) {
      stats.run++
      if (view.executionCount < last) stats.outOfOrder = true
      last = view.executionCount
    }
    if (view.outputs.some((o) => o.type === 'error')) stats.errors.push(cell.key)
  }
  return stats
}

/** The kernel's language as a file extension, for highlighting code cells. */
export function languageExtension(language: string): string {
  const name = language.toLowerCase()
  if (name.startsWith('python') || name === 'ipython') return 'py'
  const known: Record<string, string> = {
    javascript: 'js',
    typescript: 'ts',
    rust: 'rs',
    go: 'go',
    bash: 'sh',
    sh: 'sh',
    shell: 'sh',
    markdown: 'md',
    json: 'json',
    yaml: 'yaml',
  }
  return known[name] ?? 'txt'
}
