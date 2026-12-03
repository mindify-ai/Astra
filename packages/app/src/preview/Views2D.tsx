import { Data, KVList, Spec } from '@astra/ui'
import { useMemo, useState } from 'react'
import { extensionOf } from './formats'
import { PreviewError, PreviewFrame, Toggle, usePanZoom } from './frame'
import { pathOf } from './geom2d'
import { type Aperture, type Gerber, parseGerber } from './gerber'
import { type Pcb, type PcbGroup, type PcbPad, parsePcb, parseSchematic, type Schematic } from './kicad'

const mm = (v: number) => `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} mm`

function attempt<T>(parse: () => T): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: parse() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ── KiCad board ────────────────────────────────────────────────────────────

const GROUPS: { id: PcbGroup; label: string }[] = [
  { id: 'front', label: 'FRONT' },
  { id: 'back', label: 'BACK' },
  { id: 'inner', label: 'INNER' },
  { id: 'silk', label: 'SILK' },
  { id: 'edge', label: 'EDGE' },
]

/** Token colours per layer group: stroke and fill classes are written out so Tailwind sees them. */
const groupStroke: Record<PcbGroup, string> = {
  front: 'stroke-warning',
  back: 'stroke-chart-3',
  inner: 'stroke-chart-4',
  silk: 'stroke-ink',
  edge: 'stroke-signal',
}
const groupFill: Record<PcbGroup, string> = {
  front: 'fill-warning',
  back: 'fill-chart-3',
  inner: 'fill-chart-4',
  silk: 'fill-ink',
  edge: 'fill-signal',
}
const groupSwatch: Record<PcbGroup, string> = {
  front: 'bg-warning',
  back: 'bg-chart-3',
  inner: 'bg-chart-4',
  silk: 'bg-ink',
  edge: 'bg-signal',
}

function PadShape({ pad, className }: { pad: PcbPad; className: string }) {
  const round = pad.shape === 'circle' || (pad.shape === 'oval' && pad.w === pad.h)
  const radius =
    pad.shape === 'oval'
      ? Math.min(pad.w, pad.h) / 2
      : pad.shape === 'roundrect'
        ? Math.min(pad.w, pad.h) / 4
        : 0
  return (
    <g transform={`rotate(${-pad.angle} ${pad.x} ${pad.y})`}>
      {round ? (
        <circle cx={pad.x} cy={pad.y} r={pad.w / 2} className={className} />
      ) : (
        <rect
          x={pad.x - pad.w / 2}
          y={pad.y - pad.h / 2}
          width={pad.w}
          height={pad.h}
          rx={radius}
          className={className}
        />
      )}
      {pad.drill ? <circle cx={pad.x} cy={pad.y} r={pad.drill / 2} className="fill-surface-sunken" /> : null}
    </g>
  )
}

export function BoardView({ text }: { text: string }) {
  const parsed = useMemo(() => attempt(() => parsePcb(text)), [text])
  if (!parsed.ok) return <PreviewError title="This board can't be drawn.">{parsed.error}</PreviewError>
  return <Board pcb={parsed.value} />
}

function Board({ pcb }: { pcb: Pcb }) {
  const present = useMemo(() => {
    const out = new Set<PcbGroup>()
    for (const s of pcb.strokes) out.add(s.group)
    for (const z of pcb.zones) out.add(z.group)
    for (const t of pcb.texts) out.add(t.group)
    for (const p of pcb.pads) for (const g of p.groups) out.add(g)
    return out
  }, [pcb])
  const [hidden, setHidden] = useState<ReadonlySet<PcbGroup>>(() => new Set())
  const shown = (g: PcbGroup) => !hidden.has(g)
  const { canvas, controls } = usePanZoom(pcb.bounds, 'Board layout')
  const order: PcbGroup[] = ['back', 'inner', 'front', 'silk', 'edge']
  /** A pad draws once, on the topmost of its copper layers that is showing. */
  const padGroup = (p: PcbPad) =>
    (['front', 'inner', 'back'] as const).find((g) => p.groups.includes(g) && shown(g))

  return (
    <PreviewFrame
      label="EDA · KICAD PCB"
      toolbar={
        <>
          <fieldset className="m-0 flex items-center gap-1 border-0 p-0">
            <legend className="sr-only">Layers</legend>
            {GROUPS.filter((g) => present.has(g.id)).map((g) => (
              <Toggle
                key={g.id}
                pressed={shown(g.id)}
                onChange={(on) =>
                  setHidden((h) => {
                    const next = new Set(h)
                    if (on) next.delete(g.id)
                    else next.add(g.id)
                    return next
                  })
                }
              >
                <span aria-hidden="true" className={`inline-block size-2 ${groupSwatch[g.id]}`} />
                {g.label}
              </Toggle>
            ))}
          </fieldset>
          {controls}
        </>
      }
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              BOARD
            </Spec>
            <KVList
              dense
              items={[
                {
                  k: 'Size',
                  v: (
                    <Data>
                      {pcb.outline ? `${mm(pcb.outline.width)} × ${mm(pcb.outline.height)}` : 'No outline'}
                    </Data>
                  ),
                },
                { k: 'Copper layers', v: <Data>{pcb.copperLayers || '—'}</Data> },
                { k: 'Footprints', v: <Data>{pcb.footprints.length}</Data> },
                { k: 'Pads', v: <Data>{pcb.pads.length}</Data> },
                { k: 'Track segments', v: <Data>{pcb.tracks}</Data> },
                { k: 'Vias', v: <Data>{pcb.vias.length}</Data> },
                { k: 'Nets', v: <Data>{pcb.nets}</Data> },
              ]}
            />
          </div>
          {pcb.footprints.length > 0 ? (
            <div>
              <Spec as="h4" className="m-0 mb-2">
                FOOTPRINTS
              </Spec>
              <KVList
                dense
                items={pcb.footprints.slice(0, 40).map((f) => ({
                  k: <Data>{f.ref || '—'}</Data>,
                  v: <span className="text-body-sm text-ink-muted">{f.value}</span>,
                }))}
              />
            </div>
          ) : null}
        </>
      }
    >
      {canvas(
        order.filter(shown).map((group) => (
          <g key={group} data-layer={group}>
            {pcb.zones
              .filter((z) => z.group === group)
              .map((z, i) => (
                <path
                  // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
                  key={`z${i}`}
                  d={pathOf(z.points, true)}
                  strokeWidth={0.1}
                  fillOpacity={z.filled ? 0.35 : 0.12}
                  className={`${groupFill[group]} ${groupStroke[group]}`}
                />
              ))}
            {pcb.strokes
              .filter((s) => s.group === group)
              .map((s, i) => (
                <path
                  // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
                  key={`s${i}`}
                  d={pathOf(s.points, s.closed)}
                  strokeWidth={Math.max(s.width, 0.05)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={`${groupStroke[group]} ${s.fill ? groupFill[group] : 'fill-none'}`}
                />
              ))}
            {group === 'front' || group === 'back' || group === 'inner'
              ? pcb.pads
                  .filter((p) => padGroup(p) === group)
                  .map((p, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
                    <PadShape key={`p${i}`} pad={p} className={groupFill[group]} />
                  ))
              : null}
            {group === 'front'
              ? pcb.vias.map((v, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
                  <g key={`v${i}`}>
                    <circle cx={v.x} cy={v.y} r={v.size / 2} className="fill-ink-muted" />
                    <circle cx={v.x} cy={v.y} r={v.drill / 2} className="fill-surface-sunken" />
                  </g>
                ))
              : null}
            {pcb.texts
              .filter((t) => t.group === group)
              .map((t, i) => (
                <text
                  // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
                  key={`t${i}`}
                  x={t.x}
                  y={t.y}
                  fontSize={t.size}
                  textAnchor="middle"
                  dominantBaseline="central"
                  transform={t.angle ? `rotate(${-t.angle} ${t.x} ${t.y})` : undefined}
                  className={`font-mono ${groupFill[group]}`}
                >
                  {t.text}
                </text>
              ))}
          </g>
        )),
      )}
    </PreviewFrame>
  )
}

// ── Gerber ─────────────────────────────────────────────────────────────────

/** Copper and outline layers get the board view's colours; anything else draws in ink. */
function gerberTone(path: string): { stroke: string; fill: string; name: string } {
  const ext = extensionOf(path)
  const lower = path.toLowerCase()
  if (ext === 'gtl' || /f[._]cu/.test(lower))
    return { stroke: 'stroke-warning', fill: 'fill-warning', name: 'Top copper' }
  if (ext === 'gbl' || /b[._]cu/.test(lower))
    return { stroke: 'stroke-chart-3', fill: 'fill-chart-3', name: 'Bottom copper' }
  if (ext === 'gko' || ext === 'gm1' || /edge[._]cuts/.test(lower))
    return { stroke: 'stroke-signal', fill: 'fill-signal', name: 'Board outline' }
  if (ext === 'gto' || ext === 'gbo' || /silk/.test(lower))
    return { stroke: 'stroke-ink', fill: 'fill-ink', name: 'Silkscreen' }
  if (ext === 'gts' || ext === 'gbs' || /mask/.test(lower))
    return { stroke: 'stroke-success', fill: 'fill-success', name: 'Solder mask' }
  if (ext === 'gtp' || ext === 'gbp' || /paste/.test(lower))
    return { stroke: 'stroke-ink-muted', fill: 'fill-ink-muted', name: 'Solder paste' }
  return { stroke: 'stroke-ink', fill: 'fill-ink', name: 'Layer' }
}

function Flash({ x, y, a, className }: { x: number; y: number; a: Aperture; className: string }) {
  if (a.shape === 'circle') return <circle cx={x} cy={y} r={a.d / 2} className={className} />
  if (a.shape === 'polygon') {
    const pts = Array.from({ length: a.sides }, (_, i) => {
      const t = (a.rotation * Math.PI) / 180 + (2 * Math.PI * i) / a.sides
      return { x: x + (a.d / 2) * Math.cos(t), y: y - (a.d / 2) * Math.sin(t) }
    })
    return <path d={pathOf(pts, true)} className={className} />
  }
  return (
    <rect
      x={x - a.w / 2}
      y={y - a.h / 2}
      width={a.w}
      height={a.h}
      rx={a.shape === 'obround' ? Math.min(a.w, a.h) / 2 : 0}
      className={className}
    />
  )
}

export function GerberView({ path, text }: { path: string; text: string }) {
  const parsed = useMemo(() => attempt(() => parseGerber(text)), [text])
  if (!parsed.ok) return <PreviewError title="This Gerber file can't be drawn.">{parsed.error}</PreviewError>
  return <GerberCanvas path={path} gerber={parsed.value} />
}

function GerberCanvas({ path, gerber }: { path: string; gerber: Gerber }) {
  const tone = gerberTone(path)
  const { canvas, controls } = usePanZoom(gerber.bounds, `${tone.name} artwork`)
  const b = gerber.bounds
  const counts = { stroke: 0, flash: 0, region: 0 }
  for (const it of gerber.items) counts[it.kind]++
  const has = gerber.items.length > 0
  return (
    <PreviewFrame
      label={`EDA · GERBER ${extensionOf(path).toUpperCase()}`}
      toolbar={controls}
      aside={
        <div>
          <Spec as="h4" className="m-0 mb-2">
            LAYER
          </Spec>
          <KVList
            dense
            items={[
              { k: 'Function', v: <span className="text-body-sm">{tone.name}</span> },
              { k: 'Units', v: <Data>{gerber.units === 'in' ? 'inch' : 'mm'}</Data> },
              {
                k: 'Extent',
                v: <Data>{has ? `${mm(b.maxX - b.minX)} × ${mm(b.maxY - b.minY)}` : '—'}</Data>,
              },
              { k: 'Traces', v: <Data>{counts.stroke}</Data> },
              { k: 'Flashes', v: <Data>{counts.flash}</Data> },
              { k: 'Regions', v: <Data>{counts.region}</Data> },
              ...(gerber.skipped.length > 0
                ? [
                    {
                      k: 'Not drawn',
                      v: <span className="text-body-sm text-ink-muted">{gerber.skipped.join(', ')}</span>,
                    },
                  ]
                : []),
            ]}
          />
        </div>
      }
    >
      {canvas(
        gerber.items.map((it, i) => {
          const fill = it.clear ? 'fill-surface-sunken' : tone.fill
          const stroke = it.clear ? 'stroke-surface-sunken' : tone.stroke
          if (it.kind === 'flash') {
            // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
            return <Flash key={i} x={it.x} y={it.y} a={it.aperture} className={fill} />
          }
          if (it.kind === 'region') {
            // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
            return <path key={i} d={pathOf(it.points, true)} className={fill} />
          }
          const a = it.aperture
          const round = a.shape === 'circle' || a.shape === 'obround' || a.shape === 'polygon'
          const width = a.shape === 'circle' || a.shape === 'polygon' ? a.d : Math.min(a.w, a.h)
          return (
            <path
              // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
              key={i}
              d={pathOf(it.points)}
              strokeWidth={Math.max(width, 0.02)}
              strokeLinecap={round ? 'round' : 'square'}
              strokeLinejoin="round"
              className={`fill-none ${stroke}`}
            />
          )
        }),
      )}
    </PreviewFrame>
  )
}

// ── KiCad schematic ────────────────────────────────────────────────────────

const shapeClass: Record<Schematic['shapes'][number]['role'], string> = {
  wire: 'stroke-signal',
  bus: 'stroke-chart-3',
  body: 'stroke-ink',
  pin: 'stroke-ink',
  note: 'stroke-ink-muted',
}
const shapeWidth: Record<Schematic['shapes'][number]['role'], number> = {
  wire: 0.2,
  bus: 0.5,
  body: 0.25,
  pin: 0.15,
  note: 0.15,
}
const textClass: Record<Schematic['texts'][number]['role'], string> = {
  ref: 'fill-ink',
  value: 'fill-ink-muted',
  label: 'fill-signal',
  global: 'fill-signal',
  note: 'fill-ink-muted',
}

export function SchematicView({ text }: { text: string }) {
  const parsed = useMemo(() => attempt(() => parseSchematic(text)), [text])
  if (!parsed.ok) return <PreviewError title="This schematic can't be drawn.">{parsed.error}</PreviewError>
  return <SchematicCanvas sch={parsed.value} />
}

function SchematicCanvas({ sch }: { sch: Schematic }) {
  const { canvas, controls } = usePanZoom(sch.bounds, 'Schematic', 0.1)
  const parts = sch.symbols.filter((s) => s.ref && !s.ref.startsWith('#'))
  const wires = sch.shapes.filter((s) => s.role === 'wire').length
  return (
    <PreviewFrame
      label="EDA · KICAD SCHEMATIC"
      toolbar={controls}
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              SHEET
            </Spec>
            <KVList
              dense
              items={[
                ...(sch.title ? [{ k: 'Title', v: <span className="text-body-sm">{sch.title}</span> }] : []),
                { k: 'Components', v: <Data>{parts.length}</Data> },
                { k: 'Wires', v: <Data>{wires}</Data> },
                { k: 'Junctions', v: <Data>{sch.junctions.length}</Data> },
                {
                  k: 'Labels',
                  v: <Data>{sch.texts.filter((t) => t.role === 'label' || t.role === 'global').length}</Data>,
                },
              ]}
            />
          </div>
          {parts.length > 0 ? (
            <div>
              <Spec as="h4" className="m-0 mb-2">
                COMPONENTS
              </Spec>
              <KVList
                dense
                items={parts.slice(0, 60).map((p) => ({
                  k: <Data>{p.ref}</Data>,
                  v: <span className="text-body-sm text-ink-muted">{p.value}</span>,
                }))}
              />
            </div>
          ) : null}
        </>
      }
    >
      {canvas(
        <>
          {sch.shapes.map((s, i) => (
            <path
              // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
              key={i}
              d={pathOf(s.points, s.closed)}
              strokeWidth={shapeWidth[s.role]}
              strokeLinecap="round"
              strokeLinejoin="round"
              fillOpacity={0.5}
              className={`${shapeClass[s.role]} ${s.fill ? 'fill-surface-raised' : 'fill-none'}`}
            />
          ))}
          {sch.junctions.map((j, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
            <circle key={`j${i}`} cx={j.x} cy={j.y} r={0.5} className="fill-signal" />
          ))}
          {sch.noConnects.map((n, i) => (
            <path
              // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
              key={`n${i}`}
              d={`M${n.x - 0.6} ${n.y - 0.6}L${n.x + 0.6} ${n.y + 0.6}M${n.x - 0.6} ${n.y + 0.6}L${n.x + 0.6} ${n.y - 0.6}`}
              strokeWidth={0.15}
              className="fill-none stroke-ink-muted"
            />
          ))}
          {sch.texts.map((t, i) => (
            <text
              // biome-ignore lint/suspicious/noArrayIndexKey: drawing order is the identity
              key={`t${i}`}
              x={t.x}
              y={t.y}
              fontSize={t.size * 1.1}
              textAnchor={t.anchor}
              dominantBaseline={t.role === 'ref' || t.role === 'value' ? 'central' : 'auto'}
              dy={
                t.role === 'label' || t.role === 'note'
                  ? -0.4
                  : t.role === 'global'
                    ? t.size * 0.4
                    : undefined
              }
              transform={t.angle === 90 || t.angle === 270 ? `rotate(-90 ${t.x} ${t.y})` : undefined}
              className={`font-mono ${textClass[t.role]}`}
            >
              {t.text}
            </text>
          ))}
        </>,
      )}
    </PreviewFrame>
  )
}
