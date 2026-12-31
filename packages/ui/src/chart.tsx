import { type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import { cx } from './cx'

// A time-series line chart in the monochrome voice: series are told apart by ink weight and dash, never by
// hue, so it reads the same in both themes, in print and for colour-blind readers. One y axis, hairline grid,
// and a readout under the plot that names every series and follows the pointer (or the arrow keys).

export interface ChartSeries {
  name: string
  values: number[]
}

/** Series drawn at once: each needs its own line style. The rest are counted, not drawn. */
export const MAX_CHART_SERIES = 6

const lineStyles: { stroke: string; dash?: string }[] = [
  { stroke: 'stroke-ink' },
  { stroke: 'stroke-ink', dash: '7 4' },
  { stroke: 'stroke-ink', dash: '1.5 4' },
  { stroke: 'stroke-ink-muted' },
  { stroke: 'stroke-ink-muted', dash: '7 4' },
  { stroke: 'stroke-ink-muted', dash: '1.5 4' },
]

const compactNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 })
const plainNumber = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 })

/** An amount for a tick or the readout: "479.98", "1.2M", "0.0005". */
export function formatAmount(v: number, compact = false): string {
  if (!Number.isFinite(v)) return '–'
  const text = compact || Math.abs(v) >= 1e9 ? compactNumber.format(v) : plainNumber.format(v)
  return text.replace('-', '−')
}

/**
 * Round tick values for [min, max]: steps of 1, 2 or 5 times a power of ten, about `count` of them. They stay
 * inside the range, or with `cover` reach just past both ends (an axis that ends on a tick).
 */
export function niceTicks(min: number, max: number, count = 4, cover = false): number[] {
  if (!(max > min)) return [min]
  const raw = (max - min) / count
  const power = 10 ** Math.floor(Math.log10(raw))
  const fraction = raw / power
  const step = (fraction < 1.5 ? 1 : fraction < 3 ? 2 : fraction < 7 ? 5 : 10) * power
  const slack = step * 1e-9
  const first = cover ? Math.floor((min + slack) / step) : Math.ceil((min - slack) / step)
  const last = cover ? Math.ceil((max - slack) / step) : Math.floor((max + slack) / step)
  const ticks: number[] = []
  for (let i = first; i <= last; i++) ticks.push(Number((i * step).toPrecision(12)))
  return ticks
}

function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(fallback)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setWidth(el.clientWidth || fallback)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fallback])
  return [ref, width] as const
}

function Swatch({ index }: { index: number }) {
  const style = lineStyles[index % lineStyles.length]
  return (
    <svg aria-hidden="true" width={24} height={8} className="shrink-0">
      <line
        x1={1}
        x2={23}
        y1={4}
        y2={4}
        fill="none"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeDasharray={style?.dash}
        className={style?.stroke}
      />
    </svg>
  )
}

/**
 * Lines over a shared x axis. `x` and every series' `values` have the same length. The readout shows the last
 * point until the pointer or the arrow keys pick another.
 */
export function SeriesChart({
  x,
  series,
  label,
  xName = 'Time',
  formatX = formatAmount,
  whole = false,
  height = 200,
  className,
}: {
  x: number[]
  series: ChartSeries[]
  /** What the chart shows, for assistive technology ("models/sir.sim.csv"). */
  label: string
  /** The x axis' name in the readout. */
  xName?: string
  /** An x value in words, for ticks and the readout (a day for its index); an amount unless given. */
  formatX?: (x: number, compact?: boolean) => string
  /** The values and x are counts: no tick falls between two whole numbers. */
  whole?: boolean
  height?: number
  className?: string
}) {
  const [ref, width] = useWidth(640)
  const [picked, setPicked] = useState<number | null>(null)
  const count = x.length

  const plot = useMemo(() => {
    const drawn = series.slice(0, MAX_CHART_SERIES)
    const left = 44
    const right = 12
    const top = 8
    const bottom = 22
    const x0 = x[0] ?? 0
    const x1 = x[x.length - 1] ?? 1
    let lo = 0
    let hi = 0
    for (const s of drawn) {
      for (const v of s.values) {
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
    }
    if (hi === lo) hi = lo + 1
    const steps = (range: number, count: number) => (whole ? Math.max(1, Math.min(count, range)) : count)
    const yTicks = niceTicks(lo, hi, steps(hi - lo, 4), true)
    const yMin = Math.min(lo, yTicks[0] ?? lo)
    const yMax = Math.max(hi, yTicks[yTicks.length - 1] ?? hi)
    const px = (v: number) => left + ((v - x0) / (x1 - x0 || 1)) * (width - left - right)
    const py = (v: number) => top + (1 - (v - yMin) / (yMax - yMin)) * (height - top - bottom)
    const paths = drawn.map((s) =>
      s.values
        .map((v, i) => `${i === 0 ? 'M' : 'L'}${px(x[i] ?? 0).toFixed(1)} ${py(v).toFixed(1)}`)
        .join(''),
    )
    const xTicks = niceTicks(x0, x1, steps(x1 - x0, width < 420 ? 3 : 5))
    return { drawn, left, right, top, bottom, px, py, paths, xTicks, yTicks }
  }, [x, series, width, height, whole])
  const { drawn } = plot

  if (count < 2 || drawn.length === 0) return null
  const at = Math.min(picked ?? count - 1, count - 1)

  const pick = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    const target = e.clientX - box.left
    let best = 0
    for (let i = 1; i < count; i++) {
      if (Math.abs(plot.px(x[i] ?? 0) - target) < Math.abs(plot.px(x[best] ?? 0) - target)) best = i
    }
    setPicked(best)
  }
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, PageUp: -10, PageDown: 10 }[e.key]
    if (step) setPicked(Math.max(0, Math.min(count - 1, at + step)))
    else if (e.key === 'Home') setPicked(0)
    else if (e.key === 'End' || e.key === 'Escape') setPicked(null)
    else return
    e.preventDefault()
  }
  const bottomY = height - plot.bottom

  return (
    <div ref={ref} className={cx('flex min-w-0 flex-col gap-3', className)}>
      <svg
        role="img"
        aria-label={`${label}: ${drawn.map((s) => s.name).join(', ')} over ${xName.toLowerCase()} ${formatX(x[0] ?? 0)} to ${formatX(x[count - 1] ?? 0)}. Arrow keys move the readout.`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the plot is explored with the arrow keys
        tabIndex={0}
        width={width}
        height={height}
        className="block touch-pan-y"
        onPointerMove={pick}
        onPointerDown={pick}
        onPointerLeave={() => setPicked(null)}
        onKeyDown={onKey}
      >
        {plot.yTicks.map((t) => (
          <g key={t}>
            <line
              x1={plot.left}
              x2={width - plot.right}
              y1={plot.py(t)}
              y2={plot.py(t)}
              strokeWidth={1}
              className="stroke-line"
            />
            <text
              x={plot.left - 8}
              y={plot.py(t)}
              textAnchor="end"
              dominantBaseline="middle"
              className="fill-ink-muted font-mono text-[11px]"
            >
              {formatAmount(t, true)}
            </text>
          </g>
        ))}
        {plot.xTicks.map((t) => (
          <text
            key={t}
            x={plot.px(t)}
            y={bottomY + 16}
            textAnchor="middle"
            className="fill-ink-muted font-mono text-[11px]"
          >
            {formatX(t, true)}
          </text>
        ))}
        {picked === null ? null : (
          <line
            x1={plot.px(x[at] ?? 0)}
            x2={plot.px(x[at] ?? 0)}
            y1={plot.top}
            y2={bottomY}
            strokeWidth={1}
            className="stroke-line-strong"
          />
        )}
        {plot.paths.map((d, i) => (
          <path
            key={drawn[i]?.name}
            d={d}
            fill="none"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={lineStyles[i]?.dash}
            className={lineStyles[i]?.stroke}
          />
        ))}
        {picked === null
          ? null
          : drawn.map((s, i) => (
              <circle
                key={s.name}
                cx={plot.px(x[at] ?? 0)}
                cy={plot.py(s.values[at] ?? 0)}
                r={3.5}
                strokeWidth={2}
                className={cx('stroke-surface', i < 3 ? 'fill-ink' : 'fill-ink-muted')}
              />
            ))}
      </svg>
      <dl className="m-0 flex flex-wrap items-center gap-x-5 gap-y-1 font-mono text-data">
        <div className="flex items-baseline gap-2">
          <dt className="text-spec uppercase text-ink-muted">{xName}</dt>
          <dd className="m-0 tabular-nums text-ink">{formatX(x[at] ?? 0)}</dd>
        </div>
        {drawn.map((s, i) => (
          <div key={s.name} className="flex items-center gap-2">
            <Swatch index={i} />
            <dt className="text-ink">{s.name}</dt>
            <dd className="m-0 tabular-nums text-ink-muted">{formatAmount(s.values[at] ?? Number.NaN)}</dd>
          </div>
        ))}
        {series.length > drawn.length ? (
          <div className="text-spec uppercase text-ink-muted">
            +{series.length - drawn.length} more in the file
          </div>
        ) : null}
      </dl>
    </div>
  )
}
