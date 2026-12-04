import { cx, Data, KVList, Spec } from '@astra/ui'
import { useMemo, useState } from 'react'
import { type Dxf, parseDxf } from './dxf'
import { PreviewError, PreviewFrame, ToolButton, usePanZoom } from './frame'
import { pathOf } from './geom2d'

const MAX_LAYERS_LISTED = 80

/** A DXF drawing: every model-space entity as hairlines, with layers that switch on and off. */
export function DrawingView({ text, onThermal }: { text: string; onThermal?: () => void }) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, dxf: parseDxf(text) }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  }, [text])
  if (!parsed.ok) return <PreviewError title="This drawing can't be drawn.">{parsed.error}</PreviewError>
  return <Drawing dxf={parsed.dxf} onThermal={onThermal} />
}

function Drawing({ dxf, onThermal }: { dxf: Dxf; onThermal?: () => void }) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const { canvas, controls } = usePanZoom(dxf.bounds, 'Drawing')
  // One path per layer keeps large drawings light: thousands of entities, a handful of elements.
  const layers = useMemo(() => {
    const d = new Map<string, string>()
    for (const p of dxf.paths) d.set(p.layer, (d.get(p.layer) ?? '') + pathOf(p.points, p.closed))
    return d
  }, [dxf])
  const b = dxf.bounds
  const drawn = Object.values(dxf.entities).reduce((a, n) => a + n, 0)
  const unit = dxf.units ? ` ${dxf.units}` : ''
  const size = (v: number) =>
    Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)
  const toggle = (name: string) =>
    setHidden((h) => {
      const next = new Set(h)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  const skipped = Object.entries(dxf.skipped)

  return (
    <PreviewFrame
      label="CAD · DXF"
      toolbar={
        <>
          {controls}
          {onThermal ? (
            <ToolButton onClick={onThermal} label="Simulate cooling in Thermal design">
              THERMAL →
            </ToolButton>
          ) : null}
        </>
      }
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              DRAWING
            </Spec>
            <KVList
              dense
              items={[
                { k: 'Units', v: <Data>{dxf.units || 'Not declared'}</Data> },
                {
                  k: 'Extent',
                  v: (
                    <Data>
                      {drawn > 0 ? `${size(b.maxX - b.minX)} × ${size(b.maxY - b.minY)}${unit}` : '—'}
                    </Data>
                  ),
                },
                { k: 'Entities', v: <Data>{drawn.toLocaleString('en-US')}</Data> },
                ...Object.entries(dxf.entities)
                  .sort((x, y) => y[1] - x[1])
                  .map(([type, count]) => ({
                    k: <Data className="text-ink-muted">{type}</Data>,
                    v: <Data>{count.toLocaleString('en-US')}</Data>,
                  })),
                ...(skipped.length > 0
                  ? [
                      {
                        k: 'Not drawn',
                        v: (
                          <span className="text-body-sm text-ink-muted">
                            {skipped.map(([type, count]) => `${type} × ${count}`).join(', ')}
                          </span>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </div>
          {dxf.layers.length > 0 ? (
            <fieldset className="m-0 border-0 p-0">
              <legend className="mb-2 p-0">
                <Spec>LAYERS · {dxf.layers.length}</Spec>
              </legend>
              <div className="flex flex-col border-b border-line">
                {dxf.layers.slice(0, MAX_LAYERS_LISTED).map((l) => {
                  const on = !hidden.has(l.name)
                  return (
                    <button
                      key={l.name}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggle(l.name)}
                      className={cx(
                        'flex items-center gap-3 border-0 border-t border-line bg-transparent px-0 py-2.5 text-left',
                        on ? 'text-ink' : 'text-ink-muted',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cx(
                          'inline-block size-2 shrink-0',
                          on ? 'bg-ink' : 'border border-line-strong',
                        )}
                      />
                      <Data className="min-w-0 grow truncate">{l.name}</Data>
                      <Data className="text-ink-muted">{l.count.toLocaleString('en-US')}</Data>
                    </button>
                  )
                })}
              </div>
              {dxf.layers.length > MAX_LAYERS_LISTED ? (
                <p className="m-0 mt-2 text-body-sm text-ink-muted">
                  {dxf.layers.length - MAX_LAYERS_LISTED} more layers are drawn but not listed.
                </p>
              ) : null}
            </fieldset>
          ) : null}
        </>
      }
    >
      {canvas(
        <>
          {[...layers]
            .filter(([name]) => !hidden.has(name))
            .map(([name, d]) => (
              <path
                key={name}
                data-layer={name}
                d={d}
                strokeWidth={1.25}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                className="fill-none stroke-ink"
              />
            ))}
          {dxf.texts
            .filter((t) => !hidden.has(t.layer))
            .map((t, i) => (
              <text
                // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
                key={i}
                x={t.x}
                y={t.y}
                fontSize={t.size}
                transform={t.angle ? `rotate(${-t.angle} ${t.x} ${t.y})` : undefined}
                className="fill-ink-muted font-mono"
              >
                {t.text}
              </text>
            ))}
        </>,
      )}
    </PreviewFrame>
  )
}
