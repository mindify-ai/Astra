import { cx, Data, KVList, Spec, SpecStatus } from '@astra/ui'
import { type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import { PreviewError, PreviewFrame, ToolButton } from './frame'
import { engineering, type Netlist, parseNetlist, type Signal, type SimResult, simulate } from './spice'

type Run =
  | { status: 'running' }
  | { status: 'done'; result: SimResult; ms: number }
  | { status: 'error'; error: string }

/** A SPICE netlist, simulated in the editor: operating point, transient waveforms and their measurements. */
export function CircuitView({ text }: { text: string }) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, net: parseNetlist(text) }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  }, [text])
  const [run, setRun] = useState<Run>({ status: 'running' })
  const [nonce, setNonce] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `nonce` re-runs the same netlist on demand
  useEffect(() => {
    if (!parsed.ok) return
    setRun({ status: 'running' })
    // Let the "simulating" state paint before the solver takes the thread.
    const timer = setTimeout(() => {
      const started = performance.now()
      try {
        const result = simulate(parsed.net)
        setRun({ status: 'done', result, ms: performance.now() - started })
      } catch (err) {
        setRun({ status: 'error', error: err instanceof Error ? err.message : String(err) })
      }
    }, 0)
    return () => clearTimeout(timer)
  }, [parsed, nonce])

  if (!parsed.ok) return <PreviewError title="This netlist can't be simulated.">{parsed.error}</PreviewError>
  const { net } = parsed
  const result = run.status === 'done' ? run.result : null
  const volts = result?.signals.filter((s) => s.unit === 'V') ?? []
  const amps = result?.signals.filter((s) => s.unit === 'A') ?? []

  return (
    <PreviewFrame
      label="EDA · SPICE NETLIST"
      toolbar={
        <>
          {run.status === 'running' ? (
            <SpecStatus tone="working">SIMULATING</SpecStatus>
          ) : run.status === 'error' ? (
            <SpecStatus tone="danger">FAILED</SpecStatus>
          ) : (
            <SpecStatus tone="success">
              SIMULATED · {run.result.steps > 0 ? `${run.result.steps.toLocaleString('en-US')} STEPS · ` : ''}
              {Math.max(1, Math.round(run.ms))} MS
            </SpecStatus>
          )}
          <ToolButton onClick={() => setNonce((n) => n + 1)} disabled={run.status === 'running'}>
            RUN AGAIN
          </ToolButton>
        </>
      }
      aside={<Aside net={net} result={result} />}
    >
      <div className="flex min-h-0 grow flex-col gap-6 overflow-y-auto p-6">
        {run.status === 'error' ? (
          <p role="alert" className="m-0 text-danger">
            {run.error}
          </p>
        ) : null}
        {result?.time ? (
          <>
            {volts.length > 0 ? (
              <WaveChart title="Node voltages" unit="V" time={result.time} signals={volts} />
            ) : null}
            {amps.length > 0 ? (
              <WaveChart title="Branch currents" unit="A" time={result.time} signals={amps} initial={2} />
            ) : null}
            <Measurements signals={result.signals} />
          </>
        ) : result ? (
          <p className="m-0 text-ink-muted">
            This netlist has no <Data>.tran</Data> analysis, so there are no waveforms: the operating point is
            in the panel. Add a line such as <Data>.tran 1m 100m</Data> to plot it over time.
          </p>
        ) : null}
        {result && result.warnings.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {result.warnings.map((w) => (
              <li key={w} className="text-body-sm text-ink-muted">
                <SpecStatus tone="needsYou">NOTE</SpecStatus> <span className="ml-2">{w}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </PreviewFrame>
  )
}

function Aside({ net, result }: { net: Netlist; result: SimResult | null }) {
  const count = (k: string) => net.elements.filter((e) => e.kind === k).length
  const parts = (
    [
      ['R', 'Resistors'],
      ['C', 'Capacitors'],
      ['L', 'Inductors'],
      ['D', 'Diodes'],
      ['V', 'Voltage sources'],
      ['I', 'Current sources'],
    ] as const
  )
    .map(([k, word]) => [count(k), word] as const)
    .filter(([n]) => n > 0)
  return (
    <>
      <div>
        <Spec as="h4" className="m-0 mb-2">
          CIRCUIT
        </Spec>
        <KVList
          dense
          items={[
            ...(net.title ? [{ k: 'Title', v: <span className="text-body-sm">{net.title}</span> }] : []),
            { k: 'Nodes', v: <Data>{net.nodes.length}</Data> },
            ...parts.map(([n, word]) => ({ k: word, v: <Data>{n}</Data> })),
            {
              k: 'Analysis',
              v: (
                <Data>
                  {net.tran
                    ? `.tran ${engineering(net.tran.step, 's')} / ${engineering(net.tran.stop, 's')}`
                    : '.op'}
                </Data>
              ),
            },
          ]}
        />
      </div>
      {result ? (
        <div>
          <Spec as="h4" className="m-0 mb-2">
            OPERATING POINT
          </Spec>
          <KVList
            dense
            items={result.op.map((o) => ({
              k: <Data>{o.name}</Data>,
              v: <Data>{engineering(o.value, o.unit)}</Data>,
            }))}
          />
        </div>
      ) : null}
    </>
  )
}

function Measurements({ signals }: { signals: Signal[] }) {
  const cell = 'border-t border-line px-3 py-2 font-mono text-data'
  return (
    <div>
      <Spec as="h4" className="m-0 mb-2">
        MEASUREMENTS
      </Spec>
      <table className="w-full border-collapse border-b border-line">
        <thead>
          <tr>
            {['Signal', 'Min', 'Max', 'Final'].map((h, i) => (
              <th
                key={h}
                scope="col"
                className={cx(
                  'px-3 py-2 font-normal text-body-sm text-ink-muted',
                  i === 0 ? 'text-left' : 'text-right',
                )}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {signals.map((s) => {
            let min = Number.POSITIVE_INFINITY
            let max = Number.NEGATIVE_INFINITY
            for (const v of s.values) {
              if (v < min) min = v
              if (v > max) max = v
            }
            return (
              <tr key={s.name}>
                <th scope="row" className={cx(cell, 'text-left font-normal')}>
                  {s.name}
                </th>
                <td className={cx(cell, 'text-right')}>{engineering(min, s.unit)}</td>
                <td className={cx(cell, 'text-right')}>{engineering(max, s.unit)}</td>
                <td className={cx(cell, 'text-right')}>
                  {engineering(s.values[s.values.length - 1] ?? 0, s.unit)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Waveform chart ─────────────────────────────────────────────────────────

/** The design system's categorical chart slots, in their fixed order. A fifth series waits for a free slot. */
const SLOTS = [
  { stroke: 'stroke-chart-1', fill: 'fill-chart-1', bg: 'bg-chart-1' },
  { stroke: 'stroke-chart-2', fill: 'fill-chart-2', bg: 'bg-chart-2' },
  { stroke: 'stroke-chart-3', fill: 'fill-chart-3', bg: 'bg-chart-3' },
  { stroke: 'stroke-chart-4', fill: 'fill-chart-4', bg: 'bg-chart-4' },
] as const

/** Round tick values covering [min, max]. */
export function niceTicks(min: number, max: number, target = 5): number[] {
  if (!(max > min)) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.1 : 1
    return niceTicks(min - pad, max + pad, target)
  }
  const raw = (max - min) / target
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  const step = (norm > 5 ? 10 : norm > 2 ? 5 : norm > 1 ? 2 : 1) * mag
  const out: number[] = []
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) {
    out.push(Math.abs(v) < step * 1e-9 ? 0 : v)
  }
  return out
}

const HEIGHT = 240
const M = { top: 12, right: 84, bottom: 28, left: 80 }

function WaveChart({
  title,
  unit,
  time,
  signals,
  initial = 4,
}: {
  title: string
  unit: 'V' | 'A'
  time: Float64Array
  signals: Signal[]
  initial?: number
}) {
  const box = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(720)
  const [slots, setSlots] = useState<Record<string, number>>(() =>
    Object.fromEntries(signals.slice(0, Math.min(initial, SLOTS.length)).map((s, i) => [s.name, i])),
  )
  const [hover, setHover] = useState<number | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (el.clientWidth > 0) setWidth(el.clientWidth)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const visible = signals.filter((s) => slots[s.name] !== undefined)
  const t0 = time[0] ?? 0
  const t1 = time[time.length - 1] ?? 1
  const plotW = Math.max(width - M.left - M.right, 80)
  const plotH = HEIGHT - M.top - M.bottom

  const { ticks, lo, hi } = useMemo(() => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const s of signals) {
      if (slots[s.name] === undefined) continue
      for (const v of s.values) {
        if (v < min) min = v
        if (v > max) max = v
      }
    }
    if (!Number.isFinite(min)) {
      min = 0
      max = 1
    }
    const t = niceTicks(min, max)
    return { ticks: t, lo: Math.min(min, t[0] ?? min), hi: Math.max(max, t[t.length - 1] ?? max) }
  }, [signals, slots])

  const x = (t: number) => M.left + ((t - t0) / (t1 - t0 || 1)) * plotW
  const y = (v: number) => M.top + (1 - (v - lo) / (hi - lo || 1)) * plotH
  const xTicks = niceTicks(t0, t1, Math.max(3, Math.floor(plotW / 110)))

  const toggle = (name: string) =>
    setSlots((current) => {
      if (current[name] !== undefined) {
        const { [name]: _, ...rest } = current
        return rest
      }
      const used = new Set(Object.values(current))
      const free = SLOTS.findIndex((_, i) => !used.has(i))
      return free < 0 ? current : { ...current, [name]: free }
    })
  const full = Object.keys(slots).length >= SLOTS.length

  const onMove = (e: ReactPointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const t = t0 + ((e.clientX - rect.left) / (rect.width || 1)) * (t1 - t0)
    let a = 0
    let b = time.length - 1
    while (b - a > 1) {
      const mid = (a + b) >> 1
      if ((time[mid] as number) < t) a = mid
      else b = mid
    }
    setHover(Math.abs((time[a] as number) - t) <= Math.abs((time[b] as number) - t) ? a : b)
  }

  // Direct labels at the line ends, pushed apart so they never overlap.
  const ends = visible
    .map((s) => ({ name: s.name, y: y(s.values[s.values.length - 1] ?? 0) }))
    .sort((p, q) => p.y - q.y)
  for (let i = 1; i < ends.length; i++) {
    const prev = ends[i - 1] as { y: number }
    const cur = ends[i] as { y: number }
    if (cur.y - prev.y < 14) cur.y = prev.y + 14
  }

  return (
    <figure className="m-0 flex flex-col gap-2">
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Spec as="h4" className="m-0">
          {title.toUpperCase()} · {unit}
        </Spec>
        <span className="grow" />
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {signals.map((s) => {
            const slot = slots[s.name]
            const on = slot !== undefined
            return (
              <button
                key={s.name}
                type="button"
                aria-pressed={on}
                disabled={!on && full}
                title={!on && full ? 'Hide a signal to show this one' : undefined}
                onClick={() => toggle(s.name)}
                className={cx(
                  'flex h-6 items-center gap-2 border-0 bg-transparent p-0 font-mono text-data disabled:opacity-50',
                  on ? 'text-ink' : 'text-ink-muted',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx('inline-block h-0.5 w-3', on ? SLOTS[slot]?.bg : 'bg-line-strong')}
                />
                {s.name}
              </button>
            )
          })}
        </span>
      </figcaption>
      <div ref={box} className="relative">
        <svg width={width} height={HEIGHT} role="img" aria-label={`${title} over time`} className="block">
          {ticks.map((v) => (
            <g key={v}>
              <line
                x1={M.left}
                x2={M.left + plotW}
                y1={y(v)}
                y2={y(v)}
                strokeWidth={1}
                className="stroke-line"
              />
              <text
                x={M.left - 8}
                y={y(v)}
                textAnchor="end"
                dominantBaseline="central"
                className="fill-ink-muted font-mono text-spec"
              >
                {engineering(v, unit)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text
              key={t}
              x={x(t)}
              y={HEIGHT - 8}
              textAnchor="middle"
              className="fill-ink-muted font-mono text-spec"
            >
              {engineering(t, 's')}
            </text>
          ))}
          <line
            x1={M.left}
            x2={M.left + plotW}
            y1={M.top + plotH}
            y2={M.top + plotH}
            strokeWidth={1}
            className="stroke-line-strong"
          />
          {visible.map((s) => {
            let d = ''
            for (let i = 0; i < time.length; i++) {
              d += `${i === 0 ? 'M' : 'L'}${x(time[i] as number).toFixed(1)} ${y(s.values[i] as number).toFixed(1)}`
            }
            return (
              <path
                key={s.name}
                d={d}
                strokeWidth={2}
                strokeLinejoin="round"
                className={cx('fill-none', SLOTS[slots[s.name] as number]?.stroke)}
              />
            )
          })}
          {ends.map((e) => (
            <text
              key={e.name}
              x={M.left + plotW + 8}
              y={e.y}
              dominantBaseline="central"
              className="fill-ink font-mono text-spec"
            >
              {e.name}
            </text>
          ))}
          {hover !== null ? (
            <g pointerEvents="none">
              <line
                x1={x(time[hover] as number)}
                x2={x(time[hover] as number)}
                y1={M.top}
                y2={M.top + plotH}
                strokeWidth={1}
                className="stroke-line-strong"
              />
              {visible.map((s) => (
                <circle
                  key={s.name}
                  cx={x(time[hover] as number)}
                  cy={y(s.values[hover] as number)}
                  r={4}
                  strokeWidth={2}
                  className={cx('stroke-surface-sunken', SLOTS[slots[s.name] as number]?.fill)}
                />
              ))}
            </g>
          ) : null}
          <rect
            x={M.left}
            y={M.top}
            width={plotW}
            height={plotH}
            fill="transparent"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
        {hover !== null ? (
          <div
            role="status"
            style={{
              top: M.top,
              ...(x(time[hover] as number) > M.left + plotW / 2
                ? { right: width - x(time[hover] as number) + 12 }
                : { left: x(time[hover] as number) + 12 }),
            }}
            className="pointer-events-none absolute flex flex-col gap-1 rounded-sm border border-line bg-surface-overlay px-3 py-2"
          >
            {/* Not the capitals voice: upper-casing µs would read as Ms. */}
            <Data className="text-ink-muted">t = {engineering(time[hover] as number, 's')}</Data>
            {visible.map((s) => (
              <span key={s.name} className="flex items-center gap-2 font-mono text-data text-ink">
                <span
                  aria-hidden="true"
                  className={cx('inline-block h-0.5 w-3', SLOTS[slots[s.name] as number]?.bg)}
                />
                <span className="text-ink-muted">{s.name}</span>
                <span className="ml-auto pl-3">{engineering(s.values[hover] as number, unit)}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </figure>
  )
}
