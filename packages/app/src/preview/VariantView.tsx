import { buttonClass, cx, Data, KVList, Select, Spec, TextInput } from '@astra/ui'
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useState } from 'react'
import { isCompressedVariants } from './formats'
import { PreviewError, PreviewFrame, Toggle, ToolButton } from './frame'
import {
  chromosomeLength,
  deleteRecord,
  duplicateRecord,
  gunzipText,
  isSorted,
  KIND_LABEL,
  MAF,
  parseInfo,
  parseVariants,
  setField,
  sortRecords,
  summarise,
  V,
  type VariantFile,
  type VariantFormat,
  type VariantKind,
  type VariantRecord,
  type VariantSummary,
  validateField,
  variantFormatOf,
} from './variants'

/** Rows shown per page of the table. */
export const PAGE_SIZE = 200
/** VCF sample columns shown in the table; every sample is in the record panel. */
const MAX_SAMPLE_COLUMNS = 6

const count = (n: number) => n.toLocaleString('en-US')
const percent = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : '—')

/**
 * A VCF or MAF file: where its variants fall on the genome, a table to filter and sort, and a panel that
 * summarises the file or edits the selected record. A `.gz` file arrives as `bytes` and is shown read only.
 */
export function VariantView({
  path,
  text,
  bytes,
  onChange,
}: {
  path: string
  text: string
  bytes: Uint8Array | null
  onChange?: (text: string) => void
}) {
  const format = variantFormatOf(path) ?? 'vcf'
  if (bytes && isCompressedVariants(path))
    return <CompressedVariants path={path} bytes={bytes} format={format} />
  if (bytes) return <LargeVariants bytes={bytes} format={format} />
  return <VariantExplorer text={text} format={format} onChange={onChange} />
}

type Inflated =
  | { status: 'loading' }
  | { status: 'ready'; text: string; truncated: boolean }
  | { status: 'error'; error: string }

function CompressedVariants({
  path,
  bytes,
  format,
}: {
  path: string
  bytes: Uint8Array
  format: VariantFormat
}) {
  const [state, setState] = useState<Inflated>({ status: 'loading' })
  useEffect(() => {
    let live = true
    setState({ status: 'loading' })
    gunzipText(bytes).then(
      (r) => live && setState({ status: 'ready', ...r }),
      (err) => live && setState({ status: 'error', error: err instanceof Error ? err.message : String(err) }),
    )
    return () => {
      live = false
    }
  }, [bytes])
  if (state.status === 'loading') {
    return <p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Decompressing {path}…</p>
  }
  if (state.status === 'error') {
    return <PreviewError title="This compressed file can't be read.">{state.error}</PreviewError>
  }
  return (
    <VariantExplorer
      text={state.text}
      format={format}
      note={
        <Spec title="Decompress the file (bgzip -d) to edit it">
          {state.truncated ? 'FIRST 64 MB · READ ONLY' : 'COMPRESSED · READ ONLY'}
        </Spec>
      }
    />
  )
}

/** A plain variant file opened from its bytes because it is too large to edit as text (or not UTF-8). */
function LargeVariants({ bytes, format }: { bytes: Uint8Array; format: VariantFormat }) {
  const text = useMemo(() => new TextDecoder('utf-8').decode(bytes), [bytes])
  return (
    <VariantExplorer
      text={text}
      format={format}
      note={
        <Spec title="The editor edits files up to 2 MB; larger ones are shown read only">
          {`${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB · READ ONLY`}
        </Spec>
      }
    />
  )
}

// ── Explorer ───────────────────────────────────────────────────────────────

interface Column {
  key: string
  label: string
  value: (r: VariantRecord) => string
  sort: (r: VariantRecord) => number | string
  numeric?: boolean
  mono?: boolean
}

/** Variant types as words in a sentence-case list. */
const KIND_WORDS: Record<VariantKind, string> = {
  snv: 'SNVs',
  mnv: 'MNVs',
  ins: 'Insertions',
  del: 'Deletions',
  complex: 'Complex',
  sv: 'Structural',
}

const vafText = (v: number | null) => (v === null ? '' : `${(v * 100).toFixed(1)}%`)

function columnsFor(file: VariantFile): Column[] {
  const text = (key: string, label: string, value: (r: VariantRecord) => string, mono = true): Column => ({
    key,
    label,
    value,
    sort: value,
    mono,
  })
  const anyGene = file.records.some((r) => r.gene)
  const anyConsequence = file.records.some((r) => r.consequence)
  const position: Column = {
    key: 'pos',
    label: file.format === 'vcf' ? 'POS' : 'START',
    value: (r) => count(r.pos),
    sort: (r) => r.pos,
    numeric: true,
    mono: true,
  }
  const kind = text('kind', 'TYPE', (r) => KIND_LABEL[r.kind], false)
  if (file.format === 'vcf') {
    const cols: Column[] = [
      text('chrom', 'CHROM', (r) => r.chrom),
      position,
      text('id', 'ID', (r) => r.id),
      text('ref', 'REF', (r) => r.ref),
      text('alt', 'ALT', (r) => r.alt.join(',')),
      {
        key: 'qual',
        label: 'QUAL',
        value: (r) => (r.qual === null ? '.' : String(r.qual)),
        sort: (r) => r.qual ?? -1,
        numeric: true,
        mono: true,
      },
      text('filter', 'FILTER', (r) => r.filter),
      kind,
    ]
    if (anyGene) cols.push(text('gene', 'GENE', (r) => r.gene ?? '', false))
    if (anyConsequence) cols.push(text('consequence', 'CONSEQUENCE', (r) => r.consequence ?? '', false))
    const gtAt = (r: VariantRecord) => (r.cells[V.format] ?? '').split(':').indexOf('GT')
    file.samples.slice(0, MAX_SAMPLE_COLUMNS).forEach((sample, i) => {
      cols.push(
        text(`sample:${i}`, sample, (r) => {
          const at = gtAt(r)
          const value = r.cells[9 + i]
          return at < 0 || value === undefined ? '' : (value.split(':')[at] ?? '')
        }),
      )
    })
    return cols
  }
  const cols: Column[] = [
    text('gene', 'GENE', (r) => r.gene ?? '', false),
    text('chrom', 'CHROM', (r) => r.chrom),
    position,
    text('ref', 'REF', (r) => r.ref),
    text('alt', 'ALT', (r) => r.alt.join(',')),
    kind,
  ]
  if (anyConsequence) cols.push(text('consequence', 'CLASSIFICATION', (r) => r.consequence ?? '', false))
  if (file.records.some((r) => r.protein)) cols.push(text('protein', 'PROTEIN', (r) => r.protein ?? ''))
  if (file.samples.length > 0) cols.push(text('sample', 'SAMPLE', (r) => r.sample ?? ''))
  if (file.records.some((r) => r.vaf !== null)) {
    cols.push({
      key: 'vaf',
      label: 'VAF',
      value: (r) => vafText(r.vaf),
      sort: (r) => r.vaf ?? -1,
      numeric: true,
      mono: true,
    })
  }
  return cols
}

type Parsed = { ok: true; file: VariantFile } | { ok: false; error: string }

function VariantExplorer({
  text,
  format,
  onChange,
  note,
}: {
  text: string
  format: VariantFormat
  onChange?: (text: string) => void
  note?: ReactNode
}) {
  const parsed = useMemo<Parsed>(() => {
    try {
      return { ok: true, file: parseVariants(text, format) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }, [text, format])
  const [query, setQuery] = useState('')
  const [chrom, setChrom] = useState<string | null>(null)
  const [kind, setKind] = useState<VariantKind | null>(null)
  const [passOnly, setPassOnly] = useState(false)
  const [sort, setSort] = useState<{ key: string; desc: boolean } | null>(null)
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<number | null>(null)

  const file = parsed.ok ? parsed.file : null
  const summary = useMemo(() => (file ? summarise(file) : null), [file])
  const columns = useMemo(() => (file ? columnsFor(file) : []), [file])
  const rows = useMemo(() => {
    if (!file) return []
    const q = query.trim().toLowerCase()
    let out = file.records.filter(
      (r) =>
        (chrom === null || r.chrom === chrom) &&
        (kind === null || r.kind === kind) &&
        (!passOnly ||
          r.filter === 'PASS' ||
          (file.format === 'maf' && (r.filter === '.' || r.filter === ''))) &&
        (q === '' ||
          `${r.chrom}:${r.pos}`.toLowerCase().includes(q) ||
          columns.some((c) => c.value(r).toLowerCase().includes(q))),
    )
    const col = sort ? columns.find((c) => c.key === sort.key) : undefined
    if (sort && col) {
      const dir = sort.desc ? -1 : 1
      out = [...out].sort((a, b) => {
        const x = col.sort(a)
        const y = col.sort(b)
        const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))
        return c * dir || a.line - b.line
      })
    }
    return out
  }, [file, columns, query, chrom, kind, passOnly, sort])

  // A filter that hides the page you were on goes back to the first page.
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const record = file?.records.find((r) => r.line === selected) ?? null

  if (!file || !summary) {
    return (
      <PreviewError title="This variant file can't be read.">{parsed.ok ? '' : parsed.error}</PreviewError>
    )
  }

  const label = `GENOMICS · ${format.toUpperCase()}`
  const filtered =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v)
      setPage(0)
    }
  const edit = onChange
    ? (next: (text: string) => string, select?: number | null) => {
        onChange(next(text))
        if (select !== undefined) setSelected(select)
      }
    : null
  const sorted = isSorted(file)

  const toolbar = (
    <>
      {note}
      <TextInput
        size="sm"
        type="search"
        aria-label="Filter variants"
        placeholder="Gene, position, ID…"
        value={query}
        onChange={(e) => filtered(setQuery)(e.target.value)}
        className="w-44"
      />
      <Select
        size="sm"
        aria-label="Chromosome"
        value={chrom ?? ''}
        onChange={(e) => filtered(setChrom)(e.target.value || null)}
      >
        <option value="">ALL CHROMOSOMES</option>
        {summary.chromosomes.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </Select>
      <Select
        size="sm"
        aria-label="Variant type"
        value={kind ?? ''}
        onChange={(e) => filtered(setKind)((e.target.value || null) as VariantKind | null)}
      >
        <option value="">ALL TYPES</option>
        {(Object.keys(KIND_LABEL) as VariantKind[])
          .filter((k) => summary.kinds[k] > 0)
          .map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
      </Select>
      {summary.filters.length > 0 ? (
        <Toggle
          pressed={passOnly}
          onChange={filtered(setPassOnly)}
          title="Show only records that pass every filter"
        >
          PASS ONLY
        </Toggle>
      ) : null}
      {edit && !sorted ? (
        <ToolButton onClick={() => edit((t) => sortRecords(t, file), null)}>SORT FILE</ToolButton>
      ) : null}
    </>
  )

  return (
    <PreviewFrame
      label={label}
      toolbar={toolbar}
      aside={
        record ? (
          <RecordPanel
            key={record.line}
            file={file}
            record={record}
            onClose={() => setSelected(null)}
            onField={edit ? (col, value) => edit((t) => setField(t, record.line, col, value)) : null}
            onDuplicate={edit ? () => edit((t) => duplicateRecord(t, record.line), record.line + 1) : null}
            onDelete={edit ? () => edit((t) => deleteRecord(t, record.line), null) : null}
          />
        ) : (
          <SummaryPanel file={file} summary={summary} sorted={sorted} editable={edit !== null} />
        )
      }
    >
      <GenomeStrip
        file={file}
        records={rows}
        chromosomes={summary.chromosomes}
        chrom={chrom}
        selected={record}
        onChrom={(c) => filtered(setChrom)(c === chrom ? null : c)}
      />
      <VariantTable
        columns={columns}
        rows={rows.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)}
        sort={sort}
        onSort={(key) =>
          setSort((s) => (s?.key !== key ? { key, desc: false } : s.desc ? null : { key, desc: true }))
        }
        selected={selected}
        onSelect={(line) => setSelected((s) => (s === line ? null : line))}
        empty={
          file.records.length === 0 ? 'This file has no variant records.' : 'No variants match the filter.'
        }
      />
      <footer className="flex h-9 shrink-0 items-center gap-3 border-t border-line bg-surface-alt px-4">
        <Spec>
          {rows.length === file.records.length
            ? `${count(rows.length)} VARIANTS`
            : `${count(rows.length)} OF ${count(file.records.length)} VARIANTS`}
        </Spec>
        <span className="grow" />
        {pages > 1 ? (
          <>
            <Spec>
              {count(current * PAGE_SIZE + 1)}–{count(Math.min(rows.length, (current + 1) * PAGE_SIZE))}
            </Spec>
            <ToolButton disabled={current === 0} onClick={() => setPage(current - 1)}>
              PREVIOUS
            </ToolButton>
            <ToolButton disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
              NEXT
            </ToolButton>
          </>
        ) : null}
      </footer>
    </PreviewFrame>
  )
}

// ── Genome strip ───────────────────────────────────────────────────────────

/** The strip's width before it is measured. */
const STRIP_W = 1000
const BAR_H = 34
const GAP = 3
const MIN_W = 4
const BIN_W = 2

/**
 * The chromosomes end to end, each as long as its ##contig length (or its last variant), with a histogram of
 * where the shown variants fall. Clicking a chromosome filters to it; the toolbar does the same by keyboard.
 */
function GenomeStrip({
  file,
  records,
  chromosomes,
  chrom,
  selected,
  onChrom,
}: {
  file: VariantFile
  records: VariantRecord[]
  chromosomes: string[]
  chrom: string | null
  selected: VariantRecord | null
  onChrom: (chrom: string) => void
}) {
  const [width, setWidth] = useState(STRIP_W)
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    // Draw at the strip's real width, so the labels stay a readable size in a narrow pane.
    if (!box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const w = Math.round(entry?.contentRect.width ?? 0)
      if (w > 0) setWidth(w)
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [box])

  const layout = useMemo(() => {
    const lengths = chromosomes.map((c) => chromosomeLength(file, c))
    const total = lengths.reduce((a, b) => a + b, 0)
    const avail = width - GAP * Math.max(0, chromosomes.length - 1)
    const spare = avail - MIN_W * chromosomes.length
    let x = 0
    return chromosomes.map((name, i) => {
      const length = lengths[i] as number
      const w = spare > 0 ? MIN_W + (spare * length) / total : avail / chromosomes.length
      const band = { name, x, w, length }
      x += w + GAP
      return band
    })
  }, [file, chromosomes, width])

  const bins = useMemo(() => {
    const out = new Map<string, number[]>()
    for (const b of layout) out.set(b.name, new Array(Math.max(1, Math.floor(b.w / BIN_W))).fill(0))
    const byName = new Map(layout.map((b) => [b.name, b]))
    let max = 0
    for (const r of records) {
      const band = byName.get(r.chrom)
      const counts = out.get(r.chrom)
      if (!band || !counts) continue
      const i = Math.min(counts.length - 1, Math.floor(((r.pos - 1) / band.length) * counts.length))
      counts[i] = (counts[i] ?? 0) + 1
      if ((counts[i] as number) > max) max = counts[i] as number
    }
    return { out, max }
  }, [layout, records])

  if (layout.length === 0) return null
  const marker = selected ? layout.find((b) => b.name === selected.chrom) : undefined
  return (
    <div ref={setBox} className="shrink-0 border-b border-line px-4 pt-3 pb-1">
      <svg
        role="img"
        aria-label="Variants along the genome"
        viewBox={`0 0 ${width} 52`}
        className="block h-[52px] w-full select-none"
      >
        {layout.map((b) => {
          const counts = bins.out.get(b.name) ?? []
          const bw = b.w / counts.length
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: a mouse shortcut for the Chromosome select
            <g key={b.name} data-chrom={b.name} onClick={() => onChrom(b.name)} className="cursor-pointer">
              <title>{`${b.name}: ${count(counts.reduce((a, c) => a + c, 0))} shown`}</title>
              <rect
                x={b.x}
                y={0}
                width={b.w}
                height={BAR_H}
                className={b.name === chrom ? 'fill-signal-soft' : 'fill-surface-raised'}
              />
              <path d={histogram(counts, b.x, bw, bins.max)} className="fill-chart-1" />
              {b.w >= 8 * b.name.replace(/^chr/i, '').length ? (
                <text
                  x={b.x + b.w / 2}
                  y={48}
                  fontSize={10}
                  textAnchor="middle"
                  className={cx('font-mono', b.name === chrom ? 'fill-ink' : 'fill-ink-muted')}
                >
                  {b.name.replace(/^chr/i, '')}
                </text>
              ) : null}
            </g>
          )
        })}
        {marker && selected ? (
          <line
            x1={marker.x + ((selected.pos - 1) / marker.length) * marker.w}
            x2={marker.x + ((selected.pos - 1) / marker.length) * marker.w}
            y1={-2}
            y2={BAR_H + 2}
            strokeWidth={2}
            className="stroke-signal"
          />
        ) : null}
      </svg>
    </div>
  )
}

/** A chromosome's bins as one path of bars, on a square-root scale so a few variants still show. */
function histogram(counts: number[], x0: number, bw: number, max: number): string {
  let d = ''
  counts.forEach((c, i) => {
    if (c === 0) return
    const h = Math.max(1.5, BAR_H * Math.sqrt(c / Math.max(1, max)))
    d += `M${(x0 + i * bw).toFixed(2)} ${BAR_H}v${(-h).toFixed(2)}h${bw.toFixed(2)}v${h.toFixed(2)}Z`
  })
  return d
}

// ── Table ──────────────────────────────────────────────────────────────────

function VariantTable({
  columns,
  rows,
  sort,
  onSort,
  selected,
  onSelect,
  empty,
}: {
  columns: Column[]
  rows: VariantRecord[]
  sort: { key: string; desc: boolean } | null
  onSort: (key: string) => void
  selected: number | null
  onSelect: (line: number) => void
  empty: string
}) {
  const cell = 'max-w-56 truncate border-t border-line-subtle px-3 py-1.5 text-body-sm'
  if (rows.length === 0) {
    return <p className="m-0 grow p-6 text-ink-muted">{empty}</p>
  }
  return (
    <div className="min-h-0 grow overflow-auto">
      <table aria-label="Variants" className="w-full border-collapse">
        <thead className="sticky top-0 z-10 bg-surface-alt">
          <tr>
            {columns.map((c) => {
              const on = sort?.key === c.key
              return (
                <th
                  key={c.key}
                  scope="col"
                  aria-sort={on ? (sort.desc ? 'descending' : 'ascending') : undefined}
                  className={cx('p-0 font-normal', c.numeric ? 'text-right' : 'text-left')}
                >
                  <button
                    type="button"
                    onClick={() => onSort(c.key)}
                    title={`Sort by ${c.label}`}
                    className={cx(
                      'w-full cursor-pointer whitespace-nowrap border-0 bg-transparent px-3 py-2 font-mono text-spec uppercase',
                      c.numeric ? 'text-right' : 'text-left',
                      on ? 'text-ink' : 'text-ink-muted hover:text-ink',
                    )}
                  >
                    {c.label}
                    {on ? (sort.desc ? ' ↓' : ' ↑') : ''}
                  </button>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const on = r.line === selected
            return (
              <tr
                key={r.line}
                aria-selected={on}
                onClick={() => onSelect(r.line)}
                className={cx('cursor-pointer', on ? 'bg-signal-soft' : 'hover:bg-surface-raised')}
              >
                {columns.map((c, i) => {
                  const value = c.value(r)
                  const className = cx(cell, c.numeric && 'text-right', c.mono && 'font-mono text-data')
                  return i === 0 ? (
                    <th
                      key={c.key}
                      scope="row"
                      className={cx(className, 'font-normal', !c.numeric && 'text-left')}
                    >
                      <button
                        type="button"
                        aria-label={`${on ? 'Deselect' : 'Select'} ${r.gene ? `${r.gene} ` : ''}${r.chrom}:${r.pos}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          onSelect(r.line)
                        }}
                        className="w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-inherit"
                      >
                        {value || '—'}
                      </button>
                    </th>
                  ) : (
                    <td key={c.key} title={value.length > 24 ? value : undefined} className={className}>
                      {value}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Panels ─────────────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <Spec as="h4" className="m-0 mb-2">
        {title}
      </Spec>
      {children}
    </div>
  )
}

function SummaryPanel({
  file,
  summary,
  sorted,
  editable,
}: {
  file: VariantFile
  summary: VariantSummary
  sorted: boolean
  editable: boolean
}) {
  const s = summary
  const reference = file.meta.find((m) => m.key === 'reference')?.value
  const indels = s.kinds.ins + s.kinds.del
  return (
    <>
      <Section title="FILE">
        <KVList
          dense
          items={[
            { k: 'Format', v: <Data>{file.version ?? (file.format === 'vcf' ? 'VCF' : 'MAF')}</Data> },
            { k: 'Records', v: <Data>{count(s.records)}</Data> },
            {
              k: file.format === 'vcf' ? 'Samples' : 'Tumour samples',
              v: <Data>{count(file.samples.length)}</Data>,
            },
            { k: 'Chromosomes', v: <Data>{count(s.chromosomes.length)}</Data> },
            ...(reference
              ? [{ k: 'Reference', v: <Data className="truncate">{reference.split('/').pop()}</Data> }]
              : []),
            { k: 'Order', v: <Data>{sorted ? 'By position' : 'Unsorted'}</Data> },
          ]}
        />
      </Section>
      <Section title="VARIANT TYPES">
        <KVList
          dense
          items={[
            ...(Object.keys(KIND_LABEL) as VariantKind[])
              .filter((k) => s.kinds[k] > 0)
              .map((k) => ({
                k: KIND_WORDS[k],
                v: <Data>{count(s.kinds[k])}</Data>,
              })),
            ...(indels > 0 ? [{ k: 'Indels', v: <Data>{count(indels)}</Data> }] : []),
            ...(s.titv !== null ? [{ k: 'Ti/Tv', v: <Data>{s.titv.toFixed(2)}</Data> }] : []),
            ...(s.multiallelic > 0 ? [{ k: 'Multiallelic', v: <Data>{count(s.multiallelic)}</Data> }] : []),
          ]}
        />
      </Section>
      {s.filters.length > 0 ? (
        <Section title="FILTERS">
          <KVList
            dense
            items={[
              ...(s.filters.some((f) => f.id === 'PASS')
                ? []
                : [
                    { k: 'PASS', v: <Data>{`${count(s.passing)} · ${percent(s.passing, s.records)}`}</Data> },
                  ]),
              ...s.filters.slice(0, 8).map((f) => ({
                k: <span title={file.filters.get(f.id)}>{f.id}</span>,
                v: <Data>{`${count(f.count)} · ${percent(f.count, s.records)}`}</Data>,
              })),
            ]}
          />
        </Section>
      ) : null}
      {s.genes.length > 0 ? (
        <Section title="MOST MUTATED GENES">
          <RankList
            items={s.genes.slice(0, 10).map((g) => ({
              name: g.gene,
              count: g.count,
              detail:
                g.samples > 0 ? `${count(g.samples)} of ${count(file.samples.length)} samples` : undefined,
            }))}
          />
        </Section>
      ) : null}
      {s.consequences.length > 0 ? (
        <Section title={file.format === 'maf' ? 'CLASSIFICATIONS' : 'CONSEQUENCES'}>
          <RankList
            items={s.consequences
              .slice(0, 10)
              .map((c) => ({ name: c.name.replace(/_/g, ' '), count: c.count }))}
          />
        </Section>
      ) : null}
      {s.perSample.length > 0 ? (
        <Section title={file.format === 'maf' ? 'MUTATIONS PER SAMPLE' : 'VARIANT CALLS PER SAMPLE'}>
          <RankList
            items={[...s.perSample]
              .sort((a, b) => b.count - a.count)
              .slice(0, 12)
              .map((p) => ({ name: p.sample, count: p.count, mono: true }))}
          />
        </Section>
      ) : null}
      {file.skipped.length > 0 ? (
        <Section title={`UNREAD ROWS · ${count(file.skipped.length)}`}>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-body-sm text-ink-muted">
            {file.skipped.slice(0, 5).map((r) => (
              <li key={r.line}>
                Line {r.line + 1}: {r.reason}.
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <p className="m-0 text-body-sm text-ink-muted">
        Select a variant to see every field{editable ? ' and edit it' : ''}.
      </p>
    </>
  )
}

/** Names with a count and a bar to compare them by. */
function RankList({ items }: { items: { name: string; count: number; detail?: string; mono?: boolean }[] }) {
  const max = Math.max(1, ...items.map((i) => i.count))
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0">
      {items.map((it) => (
        <li key={it.name} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 text-body-sm">
            <span
              className={cx('min-w-0 truncate text-ink', it.mono && 'font-mono text-data')}
              title={it.name}
            >
              {it.name}
            </span>
            <Data className="shrink-0 text-ink-muted">{count(it.count)}</Data>
          </div>
          <div aria-hidden="true" className="h-1 bg-surface-raised">
            <div className="h-full bg-chart-1" style={{ width: `${(it.count / max) * 100}%` }} />
          </div>
          {it.detail ? <span className="text-body-sm text-ink-muted">{it.detail}</span> : null}
        </li>
      ))}
    </ul>
  )
}

function RecordPanel({
  file,
  record,
  onClose,
  onField,
  onDuplicate,
  onDelete,
}: {
  file: VariantFile
  record: VariantRecord
  onClose: () => void
  onField: ((col: number, value: string) => void) | null
  onDuplicate: (() => void) | null
  onDelete: (() => void) | null
}) {
  const [armed, setArmed] = useState(false)
  const [allFields, setAllFields] = useState(false)
  const title = `${record.chrom}:${count(record.pos)}`
  const change = `${record.ref || '-'} > ${record.alt.join(',') || '-'}`
  // A MAF has dozens of columns, most of them empty for any one row: those wait behind ALL FIELDS.
  const fields = file.columns
    .map((name, col) => ({ name, col, value: record.cells[col] ?? '' }))
    .filter((f) => allFields || file.format === 'vcf' || f.value !== '')
  const hidden = file.columns.length - fields.length
  const info = file.format === 'vcf' ? [...parseInfo(record.cells[V.info] ?? '')] : []
  const formatKeys = file.format === 'vcf' ? (record.cells[V.format] ?? '').split(':') : []

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h4 className="m-0 truncate text-heading text-ink">{record.gene ?? title}</h4>
          {record.gene ? <Data className="text-ink">{title}</Data> : null}
          <Data className="truncate text-ink-muted" title={change}>
            {change}
            {record.protein ? ` · ${record.protein}` : ''}
          </Data>
          <Spec>
            {KIND_LABEL[record.kind]}
            {record.vaf !== null ? ` · VAF ${vafText(record.vaf)}` : ''}
          </Spec>
        </div>
        <ToolButton label="Back to the summary" onClick={onClose}>
          CLOSE
        </ToolButton>
      </div>

      {onDuplicate && onDelete ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onDuplicate} className={buttonClass('outline', 'sm')}>
            DUPLICATE
          </button>
          <button
            type="button"
            onClick={() => (armed ? onDelete() : setArmed(true))}
            onBlur={() => setArmed(false)}
            className={buttonClass('outline', 'sm', armed ? 'border-danger text-danger' : undefined)}
          >
            {armed ? 'CONFIRM DELETE' : 'DELETE'}
          </button>
        </div>
      ) : null}

      <Section title={onField ? 'FIELDS · EDIT TO CHANGE THE FILE' : 'FIELDS'}>
        <div className="flex flex-col gap-3">
          {fields.map((f) =>
            onField ? (
              <FieldEditor
                key={`${f.col}:${f.value}`}
                name={f.name}
                value={f.value}
                description={describe(file, f.name)}
                validate={(v) => validateField(file, f.col, v)}
                onCommit={(v) => onField(f.col, v)}
              />
            ) : (
              <div key={f.col} className="flex flex-col gap-1">
                <span className="text-[13px] leading-5 text-ink-muted">{f.name}</span>
                <Data className="break-all text-ink">{f.value || '—'}</Data>
              </div>
            ),
          )}
        </div>
        {file.format === 'maf' && (hidden > 0 || allFields) ? (
          <Toggle pressed={allFields} onChange={setAllFields}>
            {allFields ? 'HIDE EMPTY FIELDS' : `ALL FIELDS · ${hidden} EMPTY`}
          </Toggle>
        ) : null}
      </Section>

      {info.length > 0 ? (
        <Section title="INFO">
          <KVList
            dense
            items={info.map(([key, value]) => ({
              k: (
                <span className="font-mono text-data" title={file.info.get(key)?.description}>
                  {key}
                </span>
              ),
              v: <Data className="break-all text-right">{value === true ? 'yes' : value}</Data>,
            }))}
          />
        </Section>
      ) : null}

      {file.samples.length > 0 && formatKeys.length > 0 && formatKeys[0] !== '' ? (
        <Section title="SAMPLES">
          <div className="flex flex-col gap-3">
            {file.samples.map((sample, i) => {
              const values = (record.cells[9 + i] ?? '').split(':')
              return (
                <div key={sample} className="flex flex-col gap-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <Data className="truncate text-ink">{sample}</Data>
                    <Spec>{genotypeWord(record.genotypes[i])}</Spec>
                  </span>
                  <KVList
                    dense
                    items={formatKeys.map((key, k) => ({
                      k: (
                        <span className="font-mono text-data" title={file.formatFields.get(key)?.description}>
                          {key}
                        </span>
                      ),
                      v: <Data>{values[k] ?? '.'}</Data>,
                    }))}
                  />
                </div>
              )
            })}
          </div>
        </Section>
      ) : null}
    </>
  )
}

const genotypeWord = (g: string | undefined) =>
  g === 'ref' ? 'HOM REF' : g === 'het' ? 'HET' : g === 'alt' ? 'HOM ALT' : 'NO CALL'

function describe(file: VariantFile, name: string): string | undefined {
  if (file.format === 'maf') {
    if (name === MAF.altCount) return 'Reads supporting the variant in the tumour'
    if (name === MAF.refCount) return 'Reads supporting the reference in the tumour'
    return undefined
  }
  if (name === 'FILTER') return 'PASS, or the filters that failed, separated by semicolons'
  if (name === 'INFO') return 'KEY=value pairs separated by semicolons'
  if (name === 'FORMAT') return 'The keys of each sample column, separated by colons'
  return undefined
}

/** One field of the record: commits on Enter or when it loses focus, and Escape puts the old value back. */
function FieldEditor({
  name,
  value,
  description,
  validate,
  onCommit,
}: {
  name: string
  value: string
  description?: string
  validate: (value: string) => string | null
  onCommit: (value: string) => void
}) {
  const [draft, setDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const commit = () => {
    if (draft === value) return setError(null)
    const problem = validate(draft)
    setError(problem)
    if (!problem) onCommit(draft)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      commit()
    } else if (e.key === 'Escape') {
      setDraft(value)
      setError(null)
    }
  }
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[13px] leading-5 text-ink-muted" title={description}>
        {name}
      </label>
      <TextInput
        id={id}
        size="sm"
        mono
        value={draft}
        aria-invalid={error !== null}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
        className={cx('w-full', error && 'border-danger')}
      />
      {error ? (
        <span id={`${id}-error`} role="alert" className="text-body-sm text-danger">
          {error}
        </span>
      ) : null}
    </div>
  )
}
