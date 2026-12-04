import { cx, Data, KVList, Spec } from '@astra/ui'
import {
  type ClipboardEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { PreviewFrame } from '../frame'
import { columnName, generalNumber, toA1 } from './formula'
import {
  areaName,
  cellKey,
  describe,
  extent,
  inputOf,
  MAX_COLS,
  type Merge,
  setCell,
  shown,
  summarise,
  type Workbook,
} from './sheet'
import { Kept } from './TextDocView'
import type { ViewProps } from './viewProps'

const ROW_H = 24
const HEAD_H = 24
const HEAD_W = 52
const COL_W = 96
const MAX_ROWS = 500_000

interface At {
  r: number
  c: number
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))
const areaOf = (a: At, b: At): Merge => ({
  r1: Math.min(a.r, b.r),
  c1: Math.min(a.c, b.c),
  r2: Math.max(a.r, b.r),
  c2: Math.max(a.c, b.c),
})

const kindClass = {
  empty: '',
  number: 'justify-end tabular-nums',
  text: '',
  logical: 'justify-center',
  error: 'justify-center text-danger',
  pending: 'justify-end text-ink-muted tabular-nums',
} as const

/**
 * A workbook as a grid: sheets along the bottom, the selected cell's contents in the bar above. Only the
 * cells in view are drawn, so a sheet with a hundred thousand rows scrolls like a small one. Typing into a
 * cell recomputes the formulas that read it.
 */
export function SheetView({ label, model, onChange, tools }: ViewProps<Workbook>) {
  const [tab, setTab] = useState(() =>
    Math.max(
      0,
      model.sheets.findIndex((s) => !s.hidden),
    ),
  )
  const index = Math.min(tab, model.sheets.length - 1)
  const sheet = model.sheets[index]
  const [sel, setSel] = useState<At>({ r: 0, c: 0 })
  const [anchor, setAnchor] = useState<At>({ r: 0, c: 0 })
  /** What is being typed, and whether in the cell or in the bar above the grid. */
  const [draft, setDraft] = useState<{ text: string; where: 'cell' | 'bar' } | null>(null)
  const [scroll, setScroll] = useState({ top: 0, left: 0 })
  const [viewport, setViewport] = useState({ w: 1200, h: 600 })
  const scroller = useRef<HTMLDivElement | null>(null)
  const cancelled = useRef(false)
  const readOnly = model.readOnly

  const size = useMemo(() => {
    const used = extent(model, index)
    return {
      used,
      rows: clamp(used.rows + 40, 60, MAX_ROWS),
      cols: clamp(used.cols + 8, 26, MAX_COLS),
    }
  }, [model, index])
  // A file that sets no column widths (delimited text, some .xls) gets them from what the first rows hold.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sized when the sheet is opened, not on every edit
  const fitted = useMemo(() => {
    const out = new Map<number, number>()
    if (!sheet || sheet.widths.size > 0) return out
    for (let r = 0; r < Math.min(size.used.rows, 200); r++) {
      for (let c = 0; c < Math.min(size.used.cols, 200); c++) {
        const length = shown(model, index, r, c).text.length
        if (length > 10) out.set(c, Math.max(out.get(c) ?? 0, Math.min(40, length) * 8 + 20))
      }
    }
    return out
  }, [sheet, index])
  const lefts = useMemo(() => {
    const out = new Float64Array(size.cols + 1)
    for (let c = 0; c < size.cols; c++) {
      out[c + 1] = (out[c] as number) + clamp(sheet?.widths.get(c) ?? fitted.get(c) ?? COL_W, 32, 480)
    }
    return out
  }, [sheet, size.cols, fitted])
  const merged = useMemo(() => {
    const out = new Map<number, Merge>()
    for (const m of sheet?.merges ?? []) {
      if ((m.r2 - m.r1 + 1) * (m.c2 - m.c1 + 1) > 20_000) continue
      for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) out.set(cellKey(r, c), m)
    }
    return out
  }, [sheet])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) setViewport({ w: el.clientWidth, h: el.clientHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Keep the selected cell in view as it moves.
  useEffect(() => {
    const el = scroller.current
    if (!el || el.clientWidth === 0) return
    const x = lefts[sel.c] ?? 0
    const right = lefts[sel.c + 1] ?? x
    const y = sel.r * ROW_H
    const w = el.clientWidth - HEAD_W
    const h = el.clientHeight - HEAD_H
    if (x < el.scrollLeft) el.scrollLeft = x
    else if (right > el.scrollLeft + w) el.scrollLeft = right - w
    if (y < el.scrollTop) el.scrollTop = y
    else if (y + ROW_H > el.scrollTop + h) el.scrollTop = y + ROW_H - h
  }, [sel, lefts])

  if (!sheet) {
    return (
      <PreviewFrame label={label}>
        <p className="m-0 p-6 text-ink-muted">This workbook has no sheets.</p>
      </PreviewFrame>
    )
  }

  const select = (to: At, extend = false) => {
    const next = { r: clamp(to.r, 0, size.rows - 1), c: clamp(to.c, 0, size.cols - 1) }
    setSel(next)
    if (!extend) setAnchor(next)
  }
  const area = areaOf(sel, anchor)
  const single = area.r1 === area.r2 && area.c1 === area.c2
  const input = inputOf(model, index, sel.r, sel.c)

  const commit = (move?: At) => {
    if (draft && !cancelled.current && draft.text !== input) {
      onChange(setCell(model, index, sel.r, sel.c, draft.text))
    }
    cancelled.current = false
    setDraft(null)
    if (move) select(move)
  }
  const cancel = () => {
    cancelled.current = true
    setDraft(null)
    scroller.current?.focus()
  }
  const begin = (text: string, where: 'cell' | 'bar' = 'cell') => {
    if (readOnly) return
    cancelled.current = false
    setDraft({ text, where })
  }

  const onGridKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (draft || e.target !== e.currentTarget) return
    const page = Math.max(1, Math.floor((viewport.h - HEAD_H) / ROW_H) - 1)
    const moves: Record<string, At> = {
      ArrowUp: { r: sel.r - 1, c: sel.c },
      ArrowDown: { r: sel.r + 1, c: sel.c },
      ArrowLeft: { r: sel.r, c: sel.c - 1 },
      ArrowRight: { r: sel.r, c: sel.c + 1 },
      PageUp: { r: sel.r - page, c: sel.c },
      PageDown: { r: sel.r + page, c: sel.c },
      Home: e.ctrlKey || e.metaKey ? { r: 0, c: 0 } : { r: sel.r, c: 0 },
      End:
        e.ctrlKey || e.metaKey
          ? { r: Math.max(0, size.used.rows - 1), c: Math.max(0, size.used.cols - 1) }
          : { r: sel.r, c: Math.max(0, size.used.cols - 1) },
    }
    const move = moves[e.key]
    if (move) {
      e.preventDefault()
      select(move, e.shiftKey)
    } else if (e.key === 'Tab') {
      // Tab walks along the row until the used cells end, then leaves the grid like any other control.
      const to = sel.c + (e.shiftKey ? -1 : 1)
      if (to < 0 || to >= Math.max(1, size.used.cols)) return
      e.preventDefault()
      select({ r: sel.r, c: to })
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      begin(input)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && !readOnly) {
      e.preventDefault()
      let next = model
      for (let r = area.r1; r <= area.r2; r++) {
        for (let c = area.c1; c <= area.c2; c++) {
          if (inputOf(next, index, r, c) !== '') next = setCell(next, index, r, c, '')
        }
      }
      if (next !== model) onChange(next)
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      begin(e.key)
    }
  }

  const onCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    if (draft || e.target !== e.currentTarget) return
    const lines: string[] = []
    for (let r = area.r1; r <= area.r2; r++) {
      const cells: string[] = []
      for (let c = area.c1; c <= area.c2; c++)
        cells.push(shown(model, index, r, c).text.replace(/[\t\r\n]+/g, ' '))
      lines.push(cells.join('\t'))
    }
    e.clipboardData.setData('text/plain', lines.join('\n'))
    e.preventDefault()
  }
  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (draft || readOnly || e.target !== e.currentTarget) return
    const text = e.clipboardData.getData('text/plain')
    if (text === '') return
    e.preventDefault()
    let next = model
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
    lines.forEach((line, dr) => {
      line.split('\t').forEach((value, dc) => {
        const r = area.r1 + dr
        const c = area.c1 + dc
        if (r < MAX_ROWS && c < MAX_COLS) next = setCell(next, index, r, c, value)
      })
    })
    if (next !== model) onChange(next)
  }

  // The window of rows and columns to draw.
  const r1 = clamp(Math.floor(scroll.top / ROW_H) - 3, 0, size.rows - 1)
  const r2 = clamp(Math.ceil((scroll.top + viewport.h) / ROW_H) + 3, 0, size.rows - 1)
  let c1 = 0
  let hi = size.cols
  while (c1 < hi) {
    const mid = (c1 + hi) >> 1
    if ((lefts[mid + 1] as number) <= scroll.left) c1 = mid + 1
    else hi = mid
  }
  c1 = clamp(c1 - 1, 0, size.cols - 1)
  let c2 = c1
  while (c2 < size.cols - 1 && (lefts[c2] as number) < scroll.left + viewport.w) c2++
  const rows: number[] = []
  for (let r = r1; r <= r2; r++) rows.push(r)
  const cols: number[] = []
  for (let c = c1; c <= c2; c++) cols.push(c)
  const left = (c: number) => lefts[c] as number
  const width = (c: number, to = c) => (lefts[to + 1] as number) - (lefts[c] as number)
  const inArea = (r: number, c: number) => r >= area.r1 && r <= area.r2 && c >= area.c1 && c <= area.c2

  const cell = (r: number, c: number, merge: Merge | null) => {
    const s = shown(model, index, r, c)
    const active = sel.r === r && sel.c === c
    const drafting = active && draft !== null
    const name = toA1(r, c)
    return (
      // biome-ignore lint/a11y/useSemanticElements: a virtual grid can't be a table; only the cells in view exist
      // biome-ignore lint/a11y/useFocusableInteractive: the grid itself holds focus and moves the selection
      <div
        key={name}
        role="gridcell"
        aria-selected={active || (!single && inArea(r, c))}
        aria-label={s.text === '' ? name : `${name} ${s.text}`}
        data-cell={name}
        title={
          s.kind === 'pending'
            ? 'This formula is computed in Excel; the value shown is the last one saved.'
            : undefined
        }
        onMouseDown={(e) => {
          if (e.button !== 0) return
          if (draft) commit()
          select({ r, c }, e.shiftKey)
          // Keep focus on the grid, so the keyboard carries on from the clicked cell.
          e.preventDefault()
          scroller.current?.focus()
        }}
        onMouseEnter={(e) => {
          if (e.buttons === 1 && !draft) select({ r, c }, true)
        }}
        onDoubleClick={() => begin(inputOf(model, index, r, c))}
        style={{
          left: HEAD_W + left(merge ? merge.c1 : c),
          top: merge ? HEAD_H + merge.r1 * ROW_H : 0,
          width: merge ? width(merge.c1, Math.min(merge.c2, size.cols - 1)) : width(c),
          height: merge ? (merge.r2 - merge.r1 + 1) * ROW_H : ROW_H,
        }}
        className={cx(
          'absolute box-border flex items-center overflow-hidden border-r border-b border-line-subtle px-1.5 font-mono text-data whitespace-nowrap',
          merge ? 'z-[1] bg-surface' : '',
          kindClass[s.kind],
          !single && inArea(r, c) ? 'bg-signal-soft' : '',
          active ? 'z-[2] outline-2 -outline-offset-2 outline-signal' : '',
        )}
      >
        {drafting ? '' : s.text}
      </div>
    )
  }

  const visibleMerges = (sheet.merges ?? []).filter(
    (m) => m.r2 >= r1 && m.r1 <= r2 && m.c2 >= c1 && m.c1 <= c2 && merged.get(cellKey(m.r1, m.c1)) === m,
  )
  const edits = [...model.edits.values()].reduce((n, m) => n + m.size, 0)
  const sum = single ? null : summarise(model, index, area)
  const active = shown(model, index, sel.r, sel.c)
  const editorMerge = merged.get(cellKey(sel.r, sel.c)) ?? null

  return (
    <PreviewFrame
      label={label}
      asideLabel="Workbook details"
      toolbar={tools}
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              {single ? 'CELL' : 'SELECTION'}
            </Spec>
            <KVList
              dense
              items={
                sum
                  ? [
                      { k: 'Cells', v: <Data>{areaName(area)}</Data> },
                      { k: 'Filled', v: <Data>{sum.filled}</Data> },
                      { k: 'Numbers', v: <Data>{sum.count}</Data> },
                      { k: 'Sum', v: <Data>{sum.count > 0 ? generalNumber(sum.sum) : '—'}</Data> },
                      {
                        k: 'Average',
                        v: <Data>{sum.average === null ? '—' : generalNumber(sum.average)}</Data>,
                      },
                    ]
                  : [
                      { k: 'Cell', v: <Data>{toA1(sel.r, sel.c)}</Data> },
                      {
                        k: 'Holds',
                        v: <span className="text-body-sm">{describe(model, index, sel.r, sel.c)}</span>,
                      },
                      { k: 'Shows', v: <Data>{active.text || '—'}</Data> },
                      ...(active.formula !== null
                        ? [{ k: 'Formula', v: <Data>={active.formula}</Data> }]
                        : []),
                    ]
              }
            />
          </div>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              {model.kind === 'csv' ? 'TABLE' : 'WORKBOOK'}
            </Spec>
            <KVList
              dense
              items={[
                ...(model.kind === 'csv' ? [] : [{ k: 'Sheets', v: <Data>{model.sheets.length}</Data> }]),
                { k: 'Rows', v: <Data>{size.used.rows}</Data> },
                { k: 'Columns', v: <Data>{size.used.cols}</Data> },
                ...(model.text
                  ? [
                      {
                        k: 'Separator',
                        v: (
                          <span className="text-body-sm">
                            {{ ',': 'Comma', '\t': 'Tab', ';': 'Semicolon', '|': 'Bar' }[
                              model.text.delimiter
                            ] ?? model.text.delimiter}
                          </span>
                        ),
                      },
                    ]
                  : []),
                ...(model.macros
                  ? [{ k: 'Macros', v: <span className="text-body-sm">Kept, never run</span> }]
                  : []),
                ...(readOnly || model.kind === 'csv' ? [] : [{ k: 'Edited cells', v: <Data>{edits}</Data> }]),
              ]}
            />
          </div>
          <p className="m-0 text-body-sm text-ink-muted">
            {readOnly
              ? 'Excel 97–2003 files open read-only. Save the file as .xlsx in Excel to edit it here.'
              : 'Type to replace a cell, or press Enter to edit it. Start with = for a formula. Formulas Astra can’t compute keep the value the file was saved with.'}
          </p>
          <Kept items={model.kept} />
        </>
      }
    >
      <div className="flex h-8 shrink-0 items-center border-b border-line bg-surface-alt">
        <Data className="w-24 shrink-0 border-r border-line px-3 text-ink-muted">{areaName(area)}</Data>
        <input
          aria-label="Cell contents"
          value={draft ? draft.text : input}
          readOnly={readOnly}
          spellCheck={false}
          onFocus={() => {
            if (!draft) begin(input, 'bar')
          }}
          onChange={(e) => setDraft({ text: e.target.value, where: draft?.where ?? 'bar' })}
          onBlur={() => {
            if (draft?.where === 'bar') commit()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit({ r: sel.r + 1, c: sel.c })
              scroller.current?.focus()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              cancel()
            }
          }}
          className="h-full min-w-0 grow border-0 bg-transparent px-3 font-mono text-data text-ink outline-none"
        />
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: see the cells: a virtual grid */}
      <div
        ref={scroller}
        role="grid"
        aria-label={`Sheet ${sheet.name}`}
        aria-rowcount={size.rows}
        aria-colcount={size.cols}
        aria-readonly={readOnly}
        tabIndex={0}
        onKeyDown={onGridKey}
        onCopy={onCopy}
        onPaste={onPaste}
        onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft })}
        className="relative min-h-0 grow overflow-auto bg-surface outline-none"
      >
        <div
          className="relative"
          style={{ width: HEAD_W + left(size.cols), height: HEAD_H + size.rows * ROW_H }}
        >
          {/* biome-ignore lint/a11y/useSemanticElements: a virtual grid */}
          {/* biome-ignore lint/a11y/useFocusableInteractive: the grid holds focus */}
          <div role="row" className="sticky top-0 z-[4] h-6" style={{ width: HEAD_W + left(size.cols) }}>
            <div
              className="sticky left-0 z-[1] box-border h-6 border-r border-b border-line bg-surface-alt"
              style={{ width: HEAD_W }}
            />
            {cols.map((c) => (
              // biome-ignore lint/a11y/useSemanticElements: a virtual grid
              // biome-ignore lint/a11y/useFocusableInteractive: the grid holds focus
              <div
                key={c}
                role="columnheader"
                style={{ left: HEAD_W + left(c), width: width(c) }}
                className={cx(
                  'absolute top-0 box-border flex h-6 items-center justify-center border-r border-b border-line bg-surface-alt font-mono text-spec',
                  c >= area.c1 && c <= area.c2 ? 'text-ink' : 'text-ink-muted',
                )}
              >
                {columnName(c)}
              </div>
            ))}
          </div>
          {rows.map((r) => (
            // biome-ignore lint/a11y/useSemanticElements: a virtual grid
            // biome-ignore lint/a11y/useFocusableInteractive: the grid holds focus
            <div
              key={r}
              role="row"
              aria-rowindex={r + 1}
              className="absolute left-0"
              style={{ top: HEAD_H + r * ROW_H, height: ROW_H, width: HEAD_W + left(size.cols) }}
            >
              {/* biome-ignore lint/a11y/useSemanticElements: a virtual grid */}
              {/* biome-ignore lint/a11y/useFocusableInteractive: the grid holds focus */}
              <div
                role="rowheader"
                style={{ width: HEAD_W }}
                className={cx(
                  'sticky left-0 z-[3] box-border flex h-6 items-center justify-center border-r border-b border-line bg-surface-alt font-mono text-spec',
                  r >= area.r1 && r <= area.r2 ? 'text-ink' : 'text-ink-muted',
                )}
              >
                {r + 1}
              </div>
              {cols.map((c) => (merged.has(cellKey(r, c)) ? null : cell(r, c, null)))}
            </div>
          ))}
          {visibleMerges.length > 0 ? (
            // biome-ignore lint/a11y/useSemanticElements: a virtual grid
            // biome-ignore lint/a11y/useFocusableInteractive: the grid holds focus
            <div role="row" className="absolute top-0 left-0">
              {visibleMerges.map((m) => cell(m.r1, m.c1, m))}
            </div>
          ) : null}
          {draft?.where === 'cell' ? (
            <input
              aria-label={`Editing ${toA1(sel.r, sel.c)}`}
              // biome-ignore lint/a11y/noAutofocus: typing in a cell opens this field under the caret
              autoFocus
              value={draft.text}
              spellCheck={false}
              onChange={(e) => setDraft({ text: e.target.value, where: 'cell' })}
              onBlur={() => commit()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commit({ r: sel.r + (e.shiftKey ? -1 : 1), c: sel.c })
                  scroller.current?.focus()
                } else if (e.key === 'Tab') {
                  e.preventDefault()
                  commit({ r: sel.r, c: sel.c + (e.shiftKey ? -1 : 1) })
                  scroller.current?.focus()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  cancel()
                }
              }}
              style={{
                left: HEAD_W + left(editorMerge ? editorMerge.c1 : sel.c),
                top: HEAD_H + (editorMerge ? editorMerge.r1 : sel.r) * ROW_H,
                minWidth: width(sel.c),
                height: ROW_H,
              }}
              className="absolute z-[5] box-border border-0 bg-surface-raised px-1.5 font-mono text-data text-ink outline-2 -outline-offset-2 outline-signal"
            />
          ) : null}
        </div>
      </div>
      {model.kind === 'csv' ? null : (
        <div
          role="tablist"
          aria-label="Sheets"
          className="flex h-8 shrink-0 items-stretch overflow-x-auto border-t border-line bg-surface-alt"
        >
          {model.sheets.map((s, i) => (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: sheets keep their order, and two can't share a name
              key={i}
              type="button"
              role="tab"
              aria-selected={i === index}
              title={s.hidden ? 'Hidden in Excel' : undefined}
              onClick={() => {
                if (draft) commit()
                setTab(i)
                select({ r: 0, c: 0 })
              }}
              className={cx(
                'shrink-0 border-0 border-r border-line px-4 font-mono text-data',
                i === index ? 'bg-surface text-ink' : 'bg-transparent text-ink-muted hover:text-ink',
              )}
            >
              {s.name}
              {s.hidden ? ' · HIDDEN' : ''}
            </button>
          ))}
        </div>
      )}
    </PreviewFrame>
  )
}
