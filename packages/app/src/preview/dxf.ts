/**
 * An ASCII DXF reader for previews: the model-space entities of a 2D drawing (LINE, LWPOLYLINE, POLYLINE,
 * CIRCLE, ARC, ELLIPSE, SPLINE, POINT, TEXT, MTEXT) and block references (INSERT, DIMENSION) expanded in
 * place. Curves are sampled to polylines. Output is in the drawing's own units with Y down, as the views draw.
 */
import { arcAround, type Bounds, emptyBounds, grow, type Pt } from './geom2d'

export interface DxfPath {
  layer: string
  points: Pt[]
  closed: boolean
}
export interface DxfText {
  layer: string
  x: number
  y: number
  size: number
  /** Degrees, counter-clockwise on screen. */
  angle: number
  text: string
}
export interface Dxf {
  /** The drawing's unit from $INSUNITS ('' when it declares none). */
  units: string
  paths: DxfPath[]
  texts: DxfText[]
  /** Layers in order of first use, with how many drawn items each holds. */
  layers: { name: string; count: number }[]
  /** Entities drawn, by type. */
  entities: Record<string, number>
  /** Entity types the preview doesn't draw, with their counts. */
  skipped: Record<string, number>
  bounds: Bounds
}

interface Pair {
  code: number
  value: string
}
interface Entity {
  type: string
  pairs: Pair[]
  /** POLYLINE vertices. */
  vertices: Entity[]
}

const UNITS: Record<number, string> = {
  1: 'in',
  2: 'ft',
  3: 'mi',
  4: 'mm',
  5: 'cm',
  6: 'm',
  7: 'km',
  10: 'yd',
  13: 'µm',
  14: 'dm',
}

/** x' = a·x + c·y + e, y' = b·x + d·y + f */
interface Affine {
  a: number
  b: number
  c: number
  d: number
  e: number
  f: number
}
const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }
const apply = (m: Affine, p: Pt): Pt => ({ x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f })
/** The transform that applies `inner` first, then `outer`. */
const compose = (outer: Affine, inner: Affine): Affine => ({
  a: outer.a * inner.a + outer.c * inner.b,
  b: outer.b * inner.a + outer.d * inner.b,
  c: outer.a * inner.c + outer.c * inner.d,
  d: outer.b * inner.c + outer.d * inner.d,
  e: outer.a * inner.e + outer.c * inner.f + outer.e,
  f: outer.b * inner.e + outer.d * inner.f + outer.f,
})

function readPairs(source: string): Pair[] {
  const lines = source.split(/\r?\n/)
  const out: Pair[] = []
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number.parseInt((lines[i] as string).trim(), 10)
    if (Number.isNaN(code)) throw new Error(`Not a DXF file: expected a group code on line ${i + 1}`)
    out.push({ code, value: (lines[i + 1] as string).trim() })
  }
  return out
}

/** Splits a run of pairs into entities (each starts at a group code 0), nesting VERTEX under POLYLINE. */
function readEntities(pairs: Pair[], from: number, to: number): Entity[] {
  const out: Entity[] = []
  let current: Entity | null = null
  let polyline: Entity | null = null
  for (let i = from; i < to; i++) {
    const p = pairs[i] as Pair
    if (p.code !== 0) {
      current?.pairs.push(p)
      continue
    }
    current = { type: p.value.toUpperCase(), pairs: [], vertices: [] }
    if (current.type === 'VERTEX' && polyline) polyline.vertices.push(current)
    else if (current.type === 'SEQEND') polyline = null
    else {
      out.push(current)
      polyline = current.type === 'POLYLINE' ? current : null
    }
  }
  return out
}

const num = (e: Entity, code: number, fallback = 0): number => {
  const p = e.pairs.find((x) => x.code === code)
  if (!p) return fallback
  const v = Number.parseFloat(p.value)
  return Number.isFinite(v) ? v : fallback
}
const str = (e: Entity, code: number, fallback = ''): string =>
  e.pairs.find((x) => x.code === code)?.value ?? fallback
const all = (e: Entity, code: number): number[] =>
  e.pairs.filter((x) => x.code === code).map((x) => Number.parseFloat(x.value))
const rad = (deg: number) => (deg * Math.PI) / 180

/** The points of a polyline segment from a to b with DXF bulge (tan of a quarter of the arc's angle). */
function bulgeArc(a: Pt, b: Pt, bulge: number): Pt[] {
  if (!bulge) return [b]
  const dx = b.x - a.x
  const dy = b.y - a.y
  const k = (1 - bulge * bulge) / (4 * bulge)
  const c = { x: (a.x + b.x) / 2 - dy * k, y: (a.y + b.y) / 2 + dx * k }
  const t0 = Math.atan2(a.y - c.y, a.x - c.x)
  const pts = arcAround(c, Math.hypot(a.x - c.x, a.y - c.y), t0, t0 + 4 * Math.atan(bulge))
  pts[pts.length - 1] = b
  return pts.slice(1)
}

function polyline(vertices: { p: Pt; bulge: number }[], closed: boolean): Pt[] {
  const out: Pt[] = []
  const n = vertices.length
  if (n === 0) return out
  out.push((vertices[0] as { p: Pt }).p)
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const v = vertices[i] as { p: Pt; bulge: number }
    const next = vertices[(i + 1) % n] as { p: Pt }
    out.push(...bulgeArc(v.p, next.p, v.bulge))
  }
  // A closed path returns to its start through the last bulge; the view closes it, so drop the repeat.
  if (closed && out.length > 1) out.pop()
  return out
}

/** Samples a B-spline by de Boor's algorithm. */
function bspline(control: Pt[], knots: number[], degree: number): Pt[] {
  const n = control.length
  if (n <= degree || knots.length !== n + degree + 1) return control
  const lo = knots[degree] as number
  const hi = knots[n] as number
  const samples = Math.max(16, n * 8)
  const out: Pt[] = []
  for (let s = 0; s <= samples; s++) {
    const u = s === samples ? hi - (hi - lo) * 1e-9 : lo + ((hi - lo) * s) / samples
    let k = degree
    while (k < n - 1 && u >= (knots[k + 1] as number)) k++
    const d = Array.from({ length: degree + 1 }, (_, j) => ({ ...(control[j + k - degree] as Pt) }))
    for (let r = 1; r <= degree; r++) {
      for (let j = degree; j >= r; j--) {
        const i = j + k - degree
        const span = (knots[i + degree - r + 1] as number) - (knots[i] as number)
        const alpha = span ? (u - (knots[i] as number)) / span : 0
        const a = d[j - 1] as Pt
        const b = d[j] as Pt
        d[j] = { x: (1 - alpha) * a.x + alpha * b.x, y: (1 - alpha) * a.y + alpha * b.y }
      }
    }
    out.push(d[degree] as Pt)
  }
  return out
}

/** MTEXT formatting codes (\P paragraph, \fArial; fonts, {…} groups) reduced to plain text. */
function plainText(raw: string): string {
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\[ACFHQTWfacfhqtw][^;]*;/g, '')
    .replace(/\\[LlOoKk]/g, '')
    .replace(/%%[cC]/g, '⌀')
    .replace(/%%[dD]/g, '°')
    .replace(/%%[pP]/g, '±')
    .replace(/[{}]/g, '')
    .trim()
}

/** Parses an ASCII DXF drawing. Throws when the text isn't one. */
export function parseDxf(source: string): Dxf {
  if (source.startsWith('AutoCAD Binary DXF')) {
    throw new Error(
      'Only ASCII DXF can be previewed here; this is binary DXF. Save it as ASCII DXF to preview it.',
    )
  }
  const pairs = readPairs(source)
  const sections = new Map<string, [number, number]>()
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i] as Pair
    if (p.code !== 0 || p.value !== 'SECTION') continue
    const name = pairs[i + 1]?.value ?? ''
    let end = i + 2
    while (
      end < pairs.length &&
      !((pairs[end] as Pair).code === 0 && (pairs[end] as Pair).value === 'ENDSEC')
    )
      end++
    sections.set(name, [i + 2, end])
    i = end
  }
  const entitiesAt = sections.get('ENTITIES')
  if (!entitiesAt) throw new Error('Not a DXF drawing: it has no ENTITIES section')

  let units = ''
  const header = sections.get('HEADER')
  if (header) {
    for (let i = header[0]; i < header[1]; i++) {
      const p = pairs[i] as Pair
      if (p.code === 9 && p.value === '$INSUNITS') units = UNITS[Number(pairs[i + 1]?.value)] ?? ''
    }
  }

  // Blocks: named groups of entities with a base point, placed by INSERT.
  const blocks = new Map<string, { base: Pt; entities: Entity[] }>()
  const blocksAt = sections.get('BLOCKS')
  if (blocksAt) {
    let open: { name: string; base: Pt; from: number } | null = null
    for (let i = blocksAt[0]; i < blocksAt[1]; i++) {
      const p = pairs[i] as Pair
      if (p.code !== 0) continue
      if (p.value === 'BLOCK') {
        let j = i + 1
        const head: Entity = { type: 'BLOCK', pairs: [], vertices: [] }
        while (j < blocksAt[1] && (pairs[j] as Pair).code !== 0) head.pairs.push(pairs[j++] as Pair)
        open = { name: str(head, 2), base: { x: num(head, 10), y: num(head, 20) }, from: j }
      } else if (p.value === 'ENDBLK' && open) {
        blocks.set(open.name, { base: open.base, entities: readEntities(pairs, open.from, i) })
        open = null
      }
    }
  }

  const dxf: Dxf = {
    units,
    paths: [],
    texts: [],
    layers: [],
    entities: {},
    skipped: {},
    bounds: emptyBounds(),
  }
  const layerCount = new Map<string, number>()
  const bump = (bag: Record<string, number>, key: string) => {
    bag[key] = (bag[key] ?? 0) + 1
  }

  const draw = (e: Entity, m: Affine, inherited: string | null, depth: number) => {
    if (num(e, 67) === 1) return // paper space
    const own = str(e, 8, '0')
    // Entities on layer 0 inside a block take the layer of the INSERT that places them.
    const layer = own === '0' && inherited ? inherited : own
    const path = (points: Pt[], closed = false) => {
      if (points.length === 0) return
      dxf.paths.push({ layer, points: points.map((p) => apply(m, p)), closed })
      layerCount.set(layer, (layerCount.get(layer) ?? 0) + 1)
    }
    const text = (raw: string) => {
      const content = plainText(raw)
      if (!content) return
      const p = apply(m, { x: num(e, 10), y: num(e, 20) })
      const turn = (Math.atan2(m.b, m.a) * 180) / Math.PI
      dxf.texts.push({
        layer,
        x: p.x,
        y: p.y,
        size: num(e, 40, 1) * Math.hypot(m.c, m.d),
        angle: num(e, 50) + turn,
        text: content,
      })
      layerCount.set(layer, (layerCount.get(layer) ?? 0) + 1)
    }
    switch (e.type) {
      case 'LINE':
        path([
          { x: num(e, 10), y: num(e, 20) },
          { x: num(e, 11), y: num(e, 21) },
        ])
        break
      case 'POINT':
        path([
          { x: num(e, 10), y: num(e, 20) },
          { x: num(e, 10), y: num(e, 20) },
        ])
        break
      case 'CIRCLE':
        path(arcAround({ x: num(e, 10), y: num(e, 20) }, num(e, 40), 0, 2 * Math.PI, 32).slice(0, -1), true)
        break
      case 'ARC': {
        const t0 = rad(num(e, 50))
        let t1 = rad(num(e, 51, 360))
        while (t1 <= t0) t1 += 2 * Math.PI
        path(arcAround({ x: num(e, 10), y: num(e, 20) }, num(e, 40), t0, t1))
        break
      }
      case 'ELLIPSE': {
        const c = { x: num(e, 10), y: num(e, 20) }
        const major = { x: num(e, 11), y: num(e, 21) }
        const ratio = num(e, 40, 1)
        const t0 = num(e, 41)
        let t1 = num(e, 42, 2 * Math.PI)
        while (t1 <= t0) t1 += 2 * Math.PI
        const full = Math.abs(t1 - t0 - 2 * Math.PI) < 1e-9
        const steps = Math.max(8, Math.ceil((64 * (t1 - t0)) / (2 * Math.PI)))
        const pts: Pt[] = []
        for (let i = 0; i <= steps - (full ? 1 : 0); i++) {
          const t = t0 + ((t1 - t0) * i) / steps
          pts.push({
            x: c.x + major.x * Math.cos(t) - major.y * ratio * Math.sin(t),
            y: c.y + major.y * Math.cos(t) + major.x * ratio * Math.sin(t),
          })
        }
        path(pts, full)
        break
      }
      case 'LWPOLYLINE': {
        const vertices: { p: Pt; bulge: number }[] = []
        for (const p of e.pairs) {
          const last = vertices[vertices.length - 1]
          if (p.code === 10) vertices.push({ p: { x: Number.parseFloat(p.value), y: 0 }, bulge: 0 })
          else if (p.code === 20 && last) last.p.y = Number.parseFloat(p.value)
          else if (p.code === 42 && last) last.bulge = Number.parseFloat(p.value)
        }
        const closed = (num(e, 70) & 1) === 1
        path(polyline(vertices, closed), closed)
        break
      }
      case 'POLYLINE': {
        const closed = (num(e, 70) & 1) === 1
        path(
          polyline(
            e.vertices.map((v) => ({ p: { x: num(v, 10), y: num(v, 20) }, bulge: num(v, 42) })),
            closed,
          ),
          closed,
        )
        break
      }
      case 'SPLINE': {
        const zip = (xs: number[], ys: number[]) => xs.map((x, i) => ({ x, y: ys[i] ?? 0 }))
        const control = zip(all(e, 10), all(e, 20))
        const fit = zip(all(e, 11), all(e, 21))
        const closed = (num(e, 70) & 1) === 1
        path(control.length > 0 ? bspline(control, all(e, 40), num(e, 71, 3)) : fit, closed)
        break
      }
      case 'TEXT':
      case 'ATTRIB':
        text(str(e, 1))
        break
      case 'MTEXT':
        text(
          e.pairs
            .filter((p) => p.code === 3)
            .map((p) => p.value)
            .join('') + str(e, 1),
        )
        break
      case 'INSERT':
      case 'DIMENSION': {
        const block = blocks.get(str(e, 2))
        if (!block || depth > 8) {
          bump(dxf.skipped, e.type)
          return
        }
        let place = IDENTITY
        if (e.type === 'INSERT') {
          const r = rad(num(e, 50))
          const sx = num(e, 41, 1)
          const sy = num(e, 42, 1)
          place = compose(
            {
              a: Math.cos(r) * sx,
              b: Math.sin(r) * sx,
              c: -Math.sin(r) * sy,
              d: Math.cos(r) * sy,
              e: num(e, 10),
              f: num(e, 20),
            },
            { ...IDENTITY, e: -block.base.x, f: -block.base.y },
          )
        }
        const inner = compose(m, place)
        for (const child of block.entities) draw(child, inner, layer, depth + 1)
        break
      }
      case 'ATTDEF':
      case 'VIEWPORT':
        return
      default:
        bump(dxf.skipped, e.type)
        return
    }
    if (depth === 0) bump(dxf.entities, e.type)
  }
  for (const e of readEntities(pairs, entitiesAt[0], entitiesAt[1])) draw(e, IDENTITY, null, 0)

  // DXF is Y up; the views draw Y down.
  for (const p of dxf.paths) {
    for (const pt of p.points) {
      pt.y = -pt.y
      grow(dxf.bounds, pt.x, pt.y)
    }
  }
  for (const t of dxf.texts) {
    t.y = -t.y
    // The text's box, estimated: it runs from its insertion point along the baseline and one line up.
    const a = (t.angle * Math.PI) / 180
    const along = { x: Math.cos(a), y: -Math.sin(a) }
    const up = { x: -Math.sin(a), y: -Math.cos(a) }
    const width = t.text.length * t.size * 0.6
    for (const [u, v] of [
      [0, 0],
      [width, 0],
      [0, t.size],
      [width, t.size],
    ] as const)
      grow(dxf.bounds, t.x + along.x * u + up.x * v, t.y + along.y * u + up.y * v)
  }
  dxf.layers = [...layerCount].map(([name, count]) => ({ name, count }))
  return dxf
}
