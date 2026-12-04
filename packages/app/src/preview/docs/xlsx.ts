import { DocumentError } from './bytes'
import { columnIndex, FormulaError, parseA1, shiftFormula, toA1 } from './formula'
import { mainPart, relsOf, relsPath, xmlPart } from './opc'
import {
  BUILTIN_FORMATS,
  type Cell,
  cellKey,
  computed,
  keyCol,
  keyRow,
  parseInput,
  type Sheet,
  type Workbook,
} from './sheet'
import { all, attr, attrNs, kid, kids, make, num, serializeXml } from './xml'
import { type Archive, entry, readZip, writeZip } from './zip'

const XML_NS = 'http://www.w3.org/XML/1998/namespace'

/** Reads an Excel workbook (.xlsx, .xlsm): every sheet's cells, formulas, formats and merged areas. */
export function openXlsx(bytes: Uint8Array): Workbook {
  const archive = readZip(bytes, 'workbook')
  const part = mainPart(archive, 'workbook')
  const doc = xmlPart(archive, part, 'The workbook')
  if (!doc) throw new DocumentError('This workbook has no sheets Astra can read.')
  const rels = relsOf(archive, part)
  const rel = (id: string | null) => rels.find((r) => r.id === id)

  const strings: string[] = []
  const stringsPart = rels.find((r) => r.type === 'sharedStrings')?.target
  for (const si of all(stringsPart ? xmlPart(archive, stringsPart) : null, 'si')) strings.push(richText(si))

  // Each cell format names a number format, built in or defined by the workbook.
  const stylesPart = rels.find((r) => r.type === 'styles')?.target
  const styles = stylesPart ? xmlPart(archive, stylesPart) : null
  const codes = new Map<number, string>()
  for (const f of all(styles, 'numFmt'))
    codes.set(num(attr(f, 'numFmtId')), attr(f, 'formatCode') ?? 'General')
  const formats = kids(all(styles, 'cellXfs')[0], 'xf').map((xf) => {
    const id = num(attr(xf, 'numFmtId'))
    return codes.get(id) ?? BUILTIN_FORMATS[id] ?? 'General'
  })
  if (formats.length === 0) formats.push('General')

  const kept = new Set<string>()
  const sheets: Sheet[] = []
  for (const s of all(doc, 'sheet')) {
    const target = rel(attrNs(s, 'id'))
    if (target?.type !== 'worksheet') {
      kept.add('Chart sheets')
      continue
    }
    const sheet = readSheet(archive, target.target, strings)
    sheet.name = attr(s, 'name') ?? `Sheet${sheets.length + 1}`
    sheet.hidden = (attr(s, 'state') ?? 'visible') !== 'visible'
    sheets.push(sheet)
    const types = new Set(relsOf(archive, target.target).map((r) => r.type))
    if (types.has('drawing')) kept.add('Charts and pictures')
    if (types.has('pivotTable')) kept.add('Pivot tables')
    if (types.has('comments')) kept.add('Cell comments')
    if (types.has('table')) kept.add('Table definitions')
  }
  if (sheets.length === 0) throw new DocumentError('This workbook has no sheets Astra can read.')
  const macros = entry(archive, 'xl/vbaProject.bin') !== null
  if (macros) kept.add('Macros (kept, never run)')
  if (all(doc, 'definedName').length > 0) kept.add('Named ranges')
  kept.add('Fonts, colours and borders')

  return {
    kind: 'xlsx',
    readOnly: false,
    archive,
    part,
    sheets,
    formats,
    date1904: ['1', 'true'].includes(attr(all(doc, 'workbookPr')[0], 'date1904') ?? ''),
    macros,
    kept: [...kept],
    edits: new Map(),
  }
}

/** A string item's text: its runs joined, without the phonetic guides East Asian text may carry. */
function richText(si: Element | null): string {
  let out = ''
  for (const c of kids(si)) {
    if (c.localName === 't') out += c.textContent ?? ''
    else if (c.localName === 'r') out += kid(c, 't')?.textContent ?? ''
  }
  return out
}

function readSheet(archive: Archive, part: string, strings: string[]): Sheet {
  const doc = xmlPart(archive, part, 'A sheet')
  const cells = new Map<number, Cell>()
  const shared = new Map<string, { formula: string; row: number; col: number }>()
  let rows = 0
  let cols = 0
  let nextRow = 0
  for (const rowEl of kids(all(doc, 'sheetData')[0], 'row')) {
    const r = attr(rowEl, 'r')
    const row = r ? Number(r) - 1 : nextRow
    nextRow = row + 1
    let nextCol = 0
    for (const c of kids(rowEl, 'c')) {
      const at = parseA1(attr(c, 'r') ?? '')
      const col = at ? at.col : nextCol
      nextCol = col + 1
      const type = attr(c, 't') ?? 'n'
      const raw = kid(c, 'v')?.textContent ?? null
      let value: Cell['value'] = null
      if (type === 'inlineStr') value = richText(kid(c, 'is'))
      else if (raw !== null) {
        if (type === 's') value = strings[Number(raw)] ?? ''
        else if (type === 'b') value = raw === '1'
        else if (type === 'e') value = new FormulaError(raw)
        else if (type === 'str' || type === 'd') value = raw
        else value = raw === '' ? null : Number(raw)
      }
      let formula: string | null = null
      let opaque = false
      const f = kid(c, 'f')
      if (f) {
        const kind = attr(f, 't')
        const si = attr(f, 'si')
        const text = f.textContent ?? ''
        if (kind === 'shared' && si !== null) {
          const master = shared.get(si)
          if (text !== '') {
            shared.set(si, { formula: text, row, col })
            formula = text
          } else if (master) formula = shiftFormula(master.formula, row - master.row, col - master.col)
        } else if (text !== '') {
          formula = text
          // Array formulas and data tables fill several cells at once; their saved results are kept.
          opaque = kind === 'array' || kind === 'dataTable'
        }
      }
      if (value === null && formula === null && !c.hasAttribute('s')) continue
      const cell: Cell = { value, formula, format: num(attr(c, 's')) }
      if (opaque) cell.opaque = true
      cells.set(cellKey(row, col), cell)
      if (value !== null || formula !== null) {
        rows = Math.max(rows, row + 1)
        cols = Math.max(cols, col + 1)
      }
    }
  }

  const merges = all(doc, 'mergeCell').flatMap((m) => {
    const [a, b] = (attr(m, 'ref') ?? '').split(':').map(parseA1)
    return a && b ? [{ r1: a.row, c1: a.col, r2: b.row, c2: b.col }] : []
  })
  for (const m of merges) {
    rows = Math.max(rows, m.r2 + 1)
    cols = Math.max(cols, m.c2 + 1)
  }
  const widths = new Map<number, number>()
  for (const c of all(doc, 'col')) {
    const width = num(attr(c, 'width'))
    if (width <= 0 || attr(c, 'hidden') === '1') continue
    // A width is in characters of the default font; about seven pixels each, plus padding.
    const px = Math.round(width * 7 + 5)
    for (let i = num(attr(c, 'min'), 1); i <= Math.min(num(attr(c, 'max'), 1), 512); i++)
      widths.set(i - 1, px)
  }
  return { name: '', part, cells, rows, cols, merges, widths, hidden: false }
}

// ── Writing ────────────────────────────────────────────────────────────────

/**
 * The workbook as a file. Only sheets with edits are rewritten, and in them only the edited cells; the rest
 * of the package (styles, charts, macros, pivot caches) is carried over byte for byte. Text is written
 * inline in its cell, and Excel is told to recalculate when it opens the file.
 */
export function saveXlsx(wb: Workbook): Uint8Array {
  if (!wb.archive) throw new DocumentError('This workbook can only be read.')
  const archive: Archive = new Map(wb.archive)
  let formulasChanged = false

  for (let index = 0; index < wb.sheets.length; index++) {
    const sheet = wb.sheets[index] as Sheet
    const edits = wb.edits.get(index) ?? new Map<number, string>()
    // Formulas elsewhere whose results moved with the edits: their saved results are refreshed too, so a
    // reader that doesn't recalculate (this one included) shows the right numbers.
    const refreshed = new Map<number, Cell['value']>()
    if (wb.edits.size > 0) {
      for (const [key, cell] of sheet.cells) {
        if (cell.formula === null || edits.has(key)) continue
        const result = computed(wb, index, keyRow(key), keyCol(key))
        if (!result.pending && !sameValue(result.value, cell.value)) refreshed.set(key, result.value)
      }
    }
    if (!sheet.part || (edits.size === 0 && refreshed.size === 0)) continue
    const doc = xmlPart(archive, sheet.part, 'A sheet')
    const data = all(doc, 'sheetData')[0]
    if (!doc || !data) continue

    // Give every row and cell an explicit reference, and spell shared formulas out, so cells can be
    // rewritten one at a time without breaking their neighbours.
    const rowEls = new Map<number, Element>()
    const cellEls = new Map<number, Element>()
    let nextRow = 0
    for (const rowEl of kids(data, 'row')) {
      const row = attr(rowEl, 'r') ? Number(attr(rowEl, 'r')) - 1 : nextRow
      nextRow = row + 1
      rowEl.setAttribute('r', String(row + 1))
      rowEls.set(row, rowEl)
      let nextCol = 0
      for (const c of kids(rowEl, 'c')) {
        const at = parseA1(attr(c, 'r') ?? '')
        const col = at ? at.col : nextCol
        nextCol = col + 1
        c.setAttribute('r', toA1(row, col))
        cellEls.set(cellKey(row, col), c)
        const f = kid(c, 'f')
        if (f && attr(f, 't') === 'shared' && edits.size > 0) {
          const formula = sheet.cells.get(cellKey(row, col))?.formula
          f.removeAttribute('t')
          f.removeAttribute('si')
          f.removeAttribute('ref')
          if (formula) f.textContent = formula
          else f.remove()
        }
      }
    }

    const put = (c: Element, name: string, text: string) => {
      const el = make(data, name)
      el.textContent = text
      c.appendChild(el)
    }
    const putValue = (c: Element, v: Cell['value']) => {
      c.removeAttribute('t')
      if (typeof v === 'number') put(c, 'v', String(v))
      else if (typeof v === 'boolean') {
        c.setAttribute('t', 'b')
        put(c, 'v', v ? '1' : '0')
      } else if (v instanceof FormulaError) {
        c.setAttribute('t', 'e')
        put(c, 'v', v.code)
      } else if (typeof v === 'string') {
        c.setAttribute('t', 'str')
        put(c, 'v', v)
      }
    }

    for (const [key, value] of refreshed) {
      const c = cellEls.get(key)
      if (!c) continue
      kid(c, 'v')?.remove()
      putValue(c, value)
    }

    for (const [key, input] of edits) {
      const row = keyRow(key)
      const col = keyCol(key)
      const before = sheet.cells.get(key)
      const parsed = parseInput(wb, input)
      if (before?.formula != null || 'formula' in parsed) formulasChanged = true

      let rowEl = rowEls.get(row)
      if (!rowEl) {
        if ('value' in parsed && parsed.value === null) continue
        rowEl = make(data, 'row')
        rowEl.setAttribute('r', String(row + 1))
        const after = kids(data, 'row').find((r) => Number(attr(r, 'r')) - 1 > row)
        data.insertBefore(rowEl, after ?? null)
        rowEls.set(row, rowEl)
      }
      rowEl.removeAttribute('spans')
      let c = cellEls.get(key)
      if (!c) {
        if ('value' in parsed && parsed.value === null) continue
        c = make(data, 'c')
        c.setAttribute('r', toA1(row, col))
        const after = kids(rowEl, 'c').find(
          (x) => columnIndex((attr(x, 'r') ?? '').replace(/\d+/g, '')) > col,
        )
        rowEl.insertBefore(c, after ?? null)
        cellEls.set(key, c)
      }
      for (const child of kids(c)) if (['v', 'f', 'is'].includes(child.localName)) child.remove()
      c.removeAttribute('t')

      if ('formula' in parsed) {
        put(c, 'f', parsed.formula)
        // The computed result rides along so other readers have something to show before recalculating.
        const result = computed(wb, index, row, col)
        if (!result.pending) putValue(c, result.value)
      } else if (typeof parsed.value === 'string') {
        c.setAttribute('t', 'inlineStr')
        const is = make(data, 'is')
        const t = make(data, 't')
        t.textContent = parsed.value
        t.setAttributeNS(XML_NS, 'xml:space', 'preserve')
        is.appendChild(t)
        c.appendChild(is)
      } else putValue(c, parsed.value)
    }
    archive.set(sheet.part, serializeXml(doc))
  }

  if (wb.edits.size > 0) {
    const doc = xmlPart(archive, wb.part, 'The workbook')
    const root = doc?.documentElement
    if (doc && root) {
      // Values that depend on the edits are stale in the file: have Excel recompute on open.
      let calcPr = kid(root, 'calcPr')
      if (!calcPr) {
        calcPr = make(root, 'calcPr')
        const order = ['definedNames', 'externalReferences', 'functionGroups', 'sheets']
        const anchor = order.map((n) => kid(root, n)).find((el) => el !== null)
        root.insertBefore(calcPr, anchor ? anchor.nextSibling : null)
      }
      calcPr.setAttribute('fullCalcOnLoad', '1')
      archive.set(wb.part, serializeXml(doc))
    }
    if (formulasChanged) dropCalcChain(archive, wb.part)
  }
  return writeZip(archive)
}

function sameValue(a: Cell['value'], b: Cell['value']): boolean {
  if (a instanceof FormulaError || b instanceof FormulaError) {
    return a instanceof FormulaError && b instanceof FormulaError && a.code === b.code
  }
  if (typeof a === 'number' && typeof b === 'number')
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a))
  return a === b
}

/** The calculation chain lists formula cells in order; once formulas change it is wrong, and optional. */
function dropCalcChain(archive: Archive, workbookPart: string) {
  const chain = relsOf(archive, workbookPart).find((r) => r.type === 'calcChain')
  if (!chain) return
  archive.delete(chain.target)
  const rels = xmlPart(archive, relsPath(workbookPart))
  for (const r of all(rels, 'Relationship')) if (attr(r, 'Id') === chain.id) r.remove()
  if (rels) archive.set(relsPath(workbookPart), serializeXml(rels))
  const types = xmlPart(archive, '[Content_Types].xml')
  for (const o of all(types, 'Override')) if (attr(o, 'PartName') === `/${chain.target}`) o.remove()
  if (types) archive.set('[Content_Types].xml', serializeXml(types))
}
