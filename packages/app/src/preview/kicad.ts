/**
 * KiCad board (`.kicad_pcb`) and schematic (`.kicad_sch`) readers: just enough of the S-expression formats
 * (KiCad 5 through 8) to draw them. Coordinates stay in millimetres with Y down, as KiCad stores them.
 */
import { arcAround, arcThrough, type Bounds, emptyBounds, grow, isEmpty, type Pt, rotate } from './geom2d'
import { child, children, flag, head, isList, num, parseSExpr, type SList, str } from './sexpr'

// ── Board ──────────────────────────────────────────────────────────────────

/** Which switchable group of layers an item belongs to. */
export type PcbGroup = 'front' | 'back' | 'inner' | 'silk' | 'edge'

export interface PcbStroke {
  group: PcbGroup
  layer: string
  width: number
  points: Pt[]
  closed: boolean
  fill: boolean
}
export interface PcbPad {
  x: number
  y: number
  w: number
  h: number
  angle: number
  shape: 'circle' | 'rect' | 'oval' | 'roundrect' | 'trapezoid' | 'custom'
  groups: PcbGroup[]
  drill: number | null
  number: string
  net: string | null
}
export interface PcbVia {
  x: number
  y: number
  size: number
  drill: number
}
export interface PcbText {
  group: PcbGroup
  x: number
  y: number
  angle: number
  size: number
  text: string
  mirrored: boolean
}
export interface PcbZone {
  group: PcbGroup
  points: Pt[]
  filled: boolean
}
export interface PcbFootprint {
  ref: string
  value: string
  x: number
  y: number
  back: boolean
}
export interface Pcb {
  bounds: Bounds
  /** The board outline's size, when it has one (Edge.Cuts). */
  outline: { width: number; height: number } | null
  strokes: PcbStroke[]
  pads: PcbPad[]
  vias: PcbVia[]
  texts: PcbText[]
  zones: PcbZone[]
  footprints: PcbFootprint[]
  copperLayers: number
  nets: number
  tracks: number
}

/** The display group for a KiCad layer name, or null for layers the preview leaves out (fab, courtyard…). */
export function groupOf(layer: string): PcbGroup | null {
  if (layer === 'F.Cu') return 'front'
  if (layer === 'B.Cu') return 'back'
  if (/^In\d+\.Cu$/.test(layer)) return 'inner'
  if (/^[FB]\.(SilkS|Silkscreen)$/.test(layer)) return 'silk'
  if (layer === 'Edge.Cuts') return 'edge'
  return null
}

const at = (l: SList | null): Pt & { angle: number } => ({ x: num(l, 1), y: num(l, 2), angle: num(l, 3) })
const pt = (l: SList | null): Pt => ({ x: num(l, 1), y: num(l, 2) })

/** The points of a `(pts (xy …) (arc …))` list. */
function ptsOf(list: SList | null): Pt[] {
  if (!list) return []
  const out: Pt[] = []
  for (const x of list) {
    if (head(x) === 'xy') out.push(pt(x as SList))
    else if (head(x) === 'arc') {
      const a = x as SList
      out.push(...arcThrough(pt(child(a, 'start')), pt(child(a, 'mid')), pt(child(a, 'end'))))
    }
  }
  return out
}

function strokeWidth(item: SList, fallback = 0.12): number {
  const stroke = child(item, 'stroke')
  if (stroke) return num(child(stroke, 'width'), 1, fallback)
  return num(child(item, 'width'), 1, fallback)
}

function filled(item: SList): boolean {
  const fill = child(item, 'fill')
  if (!fill) return false
  const t = str(fill, 1)
  if (t === 'solid' || t === 'yes') return true
  return str(child(fill, 'type'), 1) === 'solid' || str(child(fill, 'type'), 1) === 'background'
}

/**
 * The outline of a graphic item (`gr_*` or `fp_*`) as points in its own coordinate frame, or a circle.
 * KiCad 6+ arcs are start/mid/end; KiCad 5 arcs are centre (`start`), arc start (`end`) and an angle.
 */
function graphic(item: SList): { points: Pt[]; closed: boolean } | null {
  const kind = (head(item) ?? '').replace(/^(gr|fp)_/, '')
  switch (kind) {
    case 'line':
      return { points: [pt(child(item, 'start')), pt(child(item, 'end'))], closed: false }
    case 'rect': {
      const a = pt(child(item, 'start'))
      const b = pt(child(item, 'end'))
      return {
        points: [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }],
        closed: true,
      }
    }
    case 'poly':
      return { points: ptsOf(child(item, 'pts')), closed: true }
    case 'curve': {
      const p = ptsOf(child(item, 'pts'))
      return p.length === 4 ? { points: bezier(p as [Pt, Pt, Pt, Pt]), closed: false } : null
    }
    case 'circle': {
      const c = pt(child(item, 'center') ?? child(item, 'start'))
      const e = pt(child(item, 'end'))
      const r = Math.hypot(e.x - c.x, e.y - c.y)
      return { points: arcAround(c, r, 0, 2 * Math.PI, 32), closed: true }
    }
    case 'arc': {
      const mid = child(item, 'mid')
      if (mid) {
        return {
          points: arcThrough(pt(child(item, 'start')), pt(mid), pt(child(item, 'end'))),
          closed: false,
        }
      }
      const c = pt(child(item, 'start'))
      const s = pt(child(item, 'end'))
      const sweep = (num(child(item, 'angle'), 1) * Math.PI) / 180
      const t0 = Math.atan2(s.y - c.y, s.x - c.x)
      return { points: arcAround(c, Math.hypot(s.x - c.x, s.y - c.y), t0, t0 + sweep), closed: false }
    }
    default:
      return null
  }
}

function bezier([p0, p1, p2, p3]: [Pt, Pt, Pt, Pt], n = 16): Pt[] {
  const out: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const u = 1 - t
    out.push({
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    })
  }
  return out
}

function textOf(item: SList): { text: string; size: number; hidden: boolean; mirrored: boolean } {
  // gr_text "…" / fp_text reference "…" / property "Reference" "…"
  const kind = head(item)
  const text = (kind === 'fp_text' ? str(item, 2) : kind === 'property' ? str(item, 2) : str(item, 1)) ?? ''
  const effects = child(item, 'effects')
  const font = effects ? child(effects, 'font') : null
  const justify = effects ? child(effects, 'justify') : null
  return {
    text,
    size: num(font ? child(font, 'size') : null, 1, 1),
    hidden: flag(item, 'hide') || flag(effects, 'hide'),
    mirrored: !!justify?.includes('mirror'),
  }
}

/** Parses a `.kicad_pcb` file. Throws when it isn't one. */
export function parsePcb(source: string): Pcb {
  const root = parseSExpr(source)
  if (head(root) !== 'kicad_pcb') throw new Error('Not a KiCad board: the file must start with (kicad_pcb')

  const pcb: Pcb = {
    bounds: emptyBounds(),
    outline: null,
    strokes: [],
    pads: [],
    vias: [],
    texts: [],
    zones: [],
    footprints: [],
    copperLayers: 0,
    nets: children(root, 'net').filter((n) => str(n, 2)).length,
    tracks: 0,
  }
  const layers = child(root, 'layers')
  pcb.copperLayers = layers ? layers.filter((l) => isList(l) && /\.Cu$/.test(str(l, 1) ?? '')).length : 0
  const netNames = new Map(children(root, 'net').map((n) => [str(n, 1) ?? '', str(n, 2) ?? '']))

  const addGraphic = (item: SList, place: (p: Pt) => Pt) => {
    const layer = str(child(item, 'layer'), 1) ?? ''
    const group = groupOf(layer)
    if (!group) return
    const kind = head(item) ?? ''
    if (/_text$/.test(kind)) {
      const t = textOf(item)
      if (t.hidden || !t.text) return
      const a = at(child(item, 'at'))
      const p = place(a)
      pcb.texts.push({
        group,
        x: p.x,
        y: p.y,
        angle: a.angle,
        size: t.size,
        text: t.text,
        mirrored: t.mirrored,
      })
      return
    }
    const g = graphic(item)
    if (!g) return
    pcb.strokes.push({
      group,
      layer,
      width: strokeWidth(item),
      points: g.points.map(place),
      closed: g.closed,
      fill: filled(item),
    })
  }

  for (const item of root) {
    if (!isList(item)) continue
    const kind = head(item)
    if (kind === 'segment' || kind === 'arc') {
      const layer = str(child(item, 'layer'), 1) ?? ''
      const group = groupOf(layer)
      if (!group) continue
      const points =
        kind === 'arc'
          ? arcThrough(pt(child(item, 'start')), pt(child(item, 'mid')), pt(child(item, 'end')))
          : [pt(child(item, 'start')), pt(child(item, 'end'))]
      pcb.strokes.push({
        group,
        layer,
        width: num(child(item, 'width'), 1, 0.25),
        points,
        closed: false,
        fill: false,
      })
      pcb.tracks++
    } else if (kind === 'via') {
      const p = pt(child(item, 'at'))
      pcb.vias.push({
        ...p,
        size: num(child(item, 'size'), 1, 0.8),
        drill: num(child(item, 'drill'), 1, 0.4),
      })
    } else if (kind === 'zone') {
      const names = [str(child(item, 'layer'), 1), ...(child(item, 'layers')?.slice(1) ?? [])]
      const fills = children(item, 'filled_polygon')
      for (const name of names) {
        if (typeof name !== 'string') continue
        const group = groupOf(name)
        if (!group) continue
        const own = fills.filter((f) => (str(child(f, 'layer'), 1) ?? name) === name)
        if (own.length > 0) {
          for (const f of own) pcb.zones.push({ group, points: ptsOf(child(f, 'pts')), filled: true })
        } else {
          const outline = child(item, 'polygon')
          if (outline) pcb.zones.push({ group, points: ptsOf(child(outline, 'pts')), filled: false })
        }
      }
    } else if (kind?.startsWith('gr_')) {
      addGraphic(item, (p) => p)
    } else if (kind === 'footprint' || kind === 'module') {
      const origin = at(child(item, 'at'))
      const place = (p: Pt) => {
        const r = rotate(p, origin.angle)
        return { x: origin.x + r.x, y: origin.y + r.y }
      }
      const props = new Map<string, string>()
      for (const p of children(item, 'property')) props.set(str(p, 1) ?? '', str(p, 2) ?? '')
      for (const t of children(item, 'fp_text'))
        props.set(
          str(t, 1) === 'reference' ? 'Reference' : str(t, 1) === 'value' ? 'Value' : '',
          str(t, 2) ?? '',
        )
      const layer = str(child(item, 'layer'), 1) ?? 'F.Cu'
      pcb.footprints.push({
        ref: props.get('Reference') ?? '',
        value: props.get('Value') ?? '',
        x: origin.x,
        y: origin.y,
        back: layer === 'B.Cu',
      })
      for (const sub of item) {
        if (!isList(sub)) continue
        const subKind = head(sub) ?? ''
        if (subKind.startsWith('fp_')) addGraphic(sub, place)
        else if (subKind === 'property' && str(sub, 1) === 'Reference') {
          const t = textOf(sub)
          const l = str(child(sub, 'layer'), 1) ?? ''
          const group = groupOf(l)
          if (!group || t.hidden || !t.text) continue
          const a = at(child(sub, 'at'))
          // KiCad 8 stores footprint property positions relative to the footprint, like fp_text.
          const p = place(a)
          pcb.texts.push({
            group,
            x: p.x,
            y: p.y,
            angle: a.angle,
            size: t.size,
            text: t.text,
            mirrored: t.mirrored,
          })
        } else if (subKind === 'pad') {
          const a = at(child(sub, 'at'))
          const p = place(a)
          const size = child(sub, 'size')
          const layersOf =
            child(sub, 'layers')
              ?.slice(1)
              .filter((x): x is string => typeof x === 'string') ?? []
          const groups = new Set<PcbGroup>()
          for (const l of layersOf) {
            if (l === '*.Cu') {
              groups.add('front')
              groups.add('back')
            } else {
              const g = groupOf(l)
              if (g === 'front' || g === 'back' || g === 'inner') groups.add(g)
            }
          }
          const drill = child(sub, 'drill')
          const net = child(sub, 'net')
          pcb.pads.push({
            x: p.x,
            y: p.y,
            w: num(size, 1, 1),
            h: num(size, 2, num(size, 1, 1)),
            // KiCad 6+ writes the pad angle including the footprint's; KiCad 5 did too.
            angle: a.angle,
            shape: (str(sub, 3) as PcbPad['shape']) ?? 'rect',
            groups: [...groups],
            drill: drill ? num(drill, str(drill, 1) === 'oval' ? 2 : 1, 0) || null : null,
            number: str(sub, 1) ?? '',
            net: net ? (str(net, 2) ?? netNames.get(str(net, 1) ?? '') ?? null) : null,
          })
        }
      }
    }
  }

  const b = pcb.bounds
  const edge = emptyBounds()
  for (const s of pcb.strokes) {
    for (const p of s.points) {
      grow(b, p.x, p.y, s.width / 2)
      if (s.group === 'edge') grow(edge, p.x, p.y)
    }
  }
  for (const p of pcb.pads) grow(b, p.x, p.y, Math.max(p.w, p.h) / 2)
  for (const v of pcb.vias) grow(b, v.x, v.y, v.size / 2)
  for (const z of pcb.zones) for (const p of z.points) grow(b, p.x, p.y)
  for (const t of pcb.texts) grow(b, t.x, t.y, t.size)
  if (!isEmpty(edge)) pcb.outline = { width: edge.maxX - edge.minX, height: edge.maxY - edge.minY }
  return pcb
}

// ── Schematic ──────────────────────────────────────────────────────────────

export interface SchShape {
  role: 'wire' | 'bus' | 'body' | 'pin' | 'note'
  points: Pt[]
  closed: boolean
  fill: boolean
}
export interface SchText {
  role: 'ref' | 'value' | 'label' | 'global' | 'note'
  x: number
  y: number
  angle: number
  size: number
  anchor: 'start' | 'middle' | 'end'
  text: string
}
export interface Schematic {
  bounds: Bounds
  shapes: SchShape[]
  texts: SchText[]
  junctions: Pt[]
  noConnects: Pt[]
  symbols: { ref: string; value: string; lib: string }[]
  title: string | null
}

/** Library sub-symbols are named `<name>_<unit>_<style>`; unit 0 and style 0 are shared by all. */
function subSymbolApplies(name: string, unit: number): boolean {
  const m = /_(\d+)_(\d+)$/.exec(name)
  if (!m) return true
  const u = Number(m[1])
  const style = Number(m[2])
  return (u === 0 || u === unit) && (style === 0 || style === 1)
}

function anchorOf(item: SList): SchText['anchor'] {
  const effects = child(item, 'effects')
  const justify = effects ? child(effects, 'justify') : null
  if (justify?.includes('left')) return 'start'
  if (justify?.includes('right')) return 'end'
  return 'middle'
}

/** Parses a `.kicad_sch` file. Throws when it isn't one. */
export function parseSchematic(source: string): Schematic {
  const root = parseSExpr(source)
  if (head(root) !== 'kicad_sch')
    throw new Error('Not a KiCad schematic: the file must start with (kicad_sch')

  const sch: Schematic = {
    bounds: emptyBounds(),
    shapes: [],
    texts: [],
    junctions: [],
    noConnects: [],
    symbols: [],
    title: str(child(child(root, 'title_block') ?? [], 'title'), 1),
  }
  const library = new Map<string, SList>()
  for (const s of children(child(root, 'lib_symbols') ?? [], 'symbol')) library.set(str(s, 1) ?? '', s)

  for (const item of root) {
    if (!isList(item)) continue
    const kind = head(item)
    if (kind === 'wire' || kind === 'bus' || kind === 'polyline') {
      sch.shapes.push({
        role: kind === 'polyline' ? 'note' : kind,
        points: ptsOf(child(item, 'pts')),
        closed: false,
        fill: false,
      })
    } else if (kind === 'junction') {
      sch.junctions.push(pt(child(item, 'at')))
    } else if (kind === 'no_connect') {
      sch.noConnects.push(pt(child(item, 'at')))
    } else if (
      kind === 'label' ||
      kind === 'global_label' ||
      kind === 'hierarchical_label' ||
      kind === 'text'
    ) {
      const a = at(child(item, 'at'))
      const t = textOf(item)
      if (!t.text) continue
      sch.texts.push({
        role: kind === 'label' ? 'label' : kind === 'text' ? 'note' : 'global',
        x: a.x,
        y: a.y,
        angle: a.angle,
        size: t.size,
        anchor: kind === 'text' ? 'start' : anchorOf(item) === 'middle' ? 'start' : anchorOf(item),
        text: t.text,
      })
    } else if (kind === 'symbol') {
      placeSymbol(sch, item, library)
    }
  }

  const b = sch.bounds
  for (const s of sch.shapes) for (const p of s.points) grow(b, p.x, p.y)
  for (const t of sch.texts) grow(b, t.x, t.y, t.size * 2)
  for (const j of sch.junctions) grow(b, j.x, j.y, 0.5)
  return sch
}

function placeSymbol(sch: Schematic, item: SList, library: Map<string, SList>) {
  const lib = str(child(item, 'lib_id'), 1) ?? ''
  const def = library.get(str(child(item, 'lib_name'), 1) ?? '') ?? library.get(lib)
  const a = at(child(item, 'at'))
  const mirror = str(child(item, 'mirror'), 1)
  const unit = num(child(item, 'unit'), 1, 1)
  // Library graphics are Y up; flip, rotate, mirror, then move to the symbol's position.
  const place = (p: Pt): Pt => {
    let q = rotate({ x: p.x, y: -p.y }, a.angle)
    if (mirror === 'x') q = { x: q.x, y: -q.y }
    else if (mirror === 'y') q = { x: -q.x, y: q.y }
    return { x: a.x + q.x, y: a.y + q.y }
  }

  const props = new Map<string, string>()
  for (const p of children(item, 'property')) {
    const name = str(p, 1) ?? ''
    props.set(name, str(p, 2) ?? '')
    if (name !== 'Reference' && name !== 'Value') continue
    const t = textOf(p)
    if (t.hidden || !t.text) continue
    const pa = at(child(p, 'at'))
    sch.texts.push({
      role: name === 'Reference' ? 'ref' : 'value',
      x: pa.x,
      y: pa.y,
      // A field's angle is stored in the symbol's frame: it turns with the symbol.
      angle: (pa.angle + a.angle) % 180,
      size: t.size,
      anchor: anchorOf(p),
      text: t.text,
    })
  }
  sch.symbols.push({ ref: props.get('Reference') ?? '', value: props.get('Value') ?? '', lib })
  if (!def) return

  for (const sub of [def, ...children(def, 'symbol')]) {
    if (sub !== def && !subSymbolApplies(str(sub, 1) ?? '', unit)) continue
    for (const g of sub) {
      if (!isList(g)) continue
      const gk = head(g)
      if (gk === 'pin') {
        const pa = at(child(g, 'at'))
        const len = num(child(g, 'length'), 1, 2.54)
        const r = (pa.angle * Math.PI) / 180
        const end = { x: pa.x + len * Math.cos(r), y: pa.y + len * Math.sin(r) }
        sch.shapes.push({ role: 'pin', points: [place(pa), place(end)], closed: false, fill: false })
        continue
      }
      let shape: { points: Pt[]; closed: boolean } | null = null
      if (gk === 'rectangle') {
        const s = pt(child(g, 'start'))
        const e = pt(child(g, 'end'))
        shape = { points: [s, { x: e.x, y: s.y }, e, { x: s.x, y: e.y }], closed: true }
      } else if (gk === 'polyline') {
        const pts = ptsOf(child(g, 'pts'))
        shape = { points: pts, closed: false }
      } else if (gk === 'circle') {
        const c = pt(child(g, 'center'))
        shape = { points: arcAround(c, num(child(g, 'radius'), 1, 1), 0, 2 * Math.PI, 32), closed: true }
      } else if (gk === 'arc') {
        shape = {
          points: arcThrough(pt(child(g, 'start')), pt(child(g, 'mid')), pt(child(g, 'end'))),
          closed: false,
        }
      }
      if (shape && shape.points.length > 1) {
        sch.shapes.push({
          role: 'body',
          points: shape.points.map(place),
          closed: shape.closed,
          fill: filled(g),
        })
      }
    }
  }
}
