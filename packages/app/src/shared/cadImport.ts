/**
 * Turns a CAD file into a thermal case: the part's outline becomes the solid cells of a 2D duct the Thermal
 * design screen (and the agents' thermal tool) can run.
 *
 * The solver is two-dimensional, so a 3D part is cut: an STL or OBJ mesh is sliced by a plane across the depth
 * axis, and the section through the part is what the flow sees. A DXF drawing is already a profile: its closed
 * outlines (and chains of lines that close) are filled. The outline is then rasterised onto square cells,
 * centred in (or standing on the floor of) a duct long enough for the flow to arrive and leave.
 *
 * Pure: bytes or text in, plain data out, readable errors. No React, no DOM.
 */
import type { SimCase } from '@astra/thermal'
import { type Dxf, parseDxf } from '../preview/dxf'
import { extensionOf } from '../preview/formats'
import type { Pt } from '../preview/geom2d'
import { type Mesh, parseMesh } from '../preview/mesh'

export type Axis = 'x' | 'y' | 'z'
export type LengthUnit = 'mm' | 'cm' | 'm' | 'in' | 'ft'
export type Placement = 'centre' | 'floor'
export type HeatSource = 'base' | 'whole'
export type Turn = 0 | 90 | 180 | 270

/** Metres per unit. */
export const UNIT_METRES: Record<LengthUnit, number> = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  in: 0.0254,
  ft: 0.3048,
}

/** The file extensions the importer reads. */
export const CAD_EXTENSIONS = ['stl', 'obj', 'dxf'] as const

/** Whether the importer reads this file. */
export function isCadFile(path: string): boolean {
  return (CAD_EXTENSIONS as readonly string[]).includes(extensionOf(path))
}

/** A straight piece of outline, in the plane of the case (metres are applied later). */
interface Segment {
  a: Pt
  b: Pt
}

/** A CAD file read and ready to cut. */
export type CadModel =
  | {
      kind: 'mesh'
      name: string
      mesh: Mesh
      /** Extent along x, y and z, in the file's units. */
      min: [number, number, number]
      max: [number, number, number]
      units: LengthUnit
      /** Where the units came from, for the person to check. */
      unitsNote: string
    }
  | {
      kind: 'drawing'
      name: string
      /** Closed outlines, Y down, in the file's units, with their layer. */
      loops: { layer: string; points: Pt[] }[]
      /** Layers that hold at least one closed outline, in order of first use. */
      layers: string[]
      /** Open lines that did not join into a closed outline. */
      open: number
      units: LengthUnit
      unitsNote: string
    }

export interface ImportOptions {
  /** Mesh only: the axis the case extends along, out of the picture. The cut is a plane across it. */
  depthAxis: Axis
  /** Mesh only: where along the depth axis to cut, 0 to 1. */
  at: number
  /** The file's length unit. */
  units: LengthUnit
  /** Drawing only: the layer to use, or null for every layer. */
  layer: string | null
  /** Quarter turns of the outline, clockwise, before it goes in the duct (the flow runs left to right). */
  turn: Turn
  /** Cells across the part's longer side. */
  resolution: number
  /** In the middle of the duct, or standing on its floor. */
  placement: Placement
  /** Which cells give off the heat: the bottom of the part, or all of it. */
  heat: HeatSource
}

export interface ImportResult {
  simCase: SimCase
  /** Width and height of the part in the duct, metres. */
  partSize: [number, number]
  /** Cells of part. */
  partCells: number
  warnings: string[]
}

/** Builds and checks are limited the same way the solver is (`crates/astra-thermal/src/case.rs`). */
const MAX_CELLS = 32_768
const MAX_SHORT_SIDE = 128
const MIN_SIDE = 8
export const MIN_RESOLUTION = 8
export const MAX_RESOLUTION = 120

const AXES: Axis[] = ['x', 'y', 'z']
const axisIndex = (a: Axis) => AXES.indexOf(a)

const baseName = (path: string) => {
  const file = path.split(/[\\/]/).pop() ?? path
  const dot = file.lastIndexOf('.')
  return dot > 0 ? file.slice(0, dot) : file
}

const DXF_UNITS: Record<string, LengthUnit> = { mm: 'mm', cm: 'cm', m: 'm', in: 'in', ft: 'ft' }

/**
 * Reads a CAD file: STL (ASCII or binary) or OBJ as a mesh, ASCII DXF as a drawing. Throws a readable error for
 * anything else, or a file with nothing in it to simulate.
 */
export function readCad(path: string, source: Uint8Array | string): CadModel {
  const ext = extensionOf(path)
  if (ext === 'stl' || ext === 'obj') {
    const mesh = parseMesh(path, source)
    const p = mesh.positions
    const min: [number, number, number] = [Infinity, Infinity, Infinity]
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < p.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = p[i + k] as number
        if (v < min[k]!) min[k] = v
        if (v > max[k]!) max[k] = v
      }
    }
    return {
      kind: 'mesh',
      name: mesh.name || baseName(path),
      mesh,
      min,
      max,
      units: 'mm',
      unitsNote:
        ext === 'stl'
          ? 'STL files carry no unit; millimetres is the usual one.'
          : 'OBJ files carry no unit; millimetres assumed.',
    }
  }
  if (ext === 'dxf') {
    const text = typeof source === 'string' ? source : new TextDecoder().decode(source)
    const dxf = parseDxf(text)
    const { loops, open } = closedOutlines(dxf)
    if (loops.length === 0) {
      throw new Error(
        open > 0
          ? 'The drawing has no closed outline to fill: its lines do not join up into a closed shape.'
          : 'The drawing has no outlines to fill.',
      )
    }
    const layers: string[] = []
    for (const l of loops) if (!layers.includes(l.layer)) layers.push(l.layer)
    const declared = DXF_UNITS[dxf.units]
    return {
      kind: 'drawing',
      name: baseName(path),
      loops,
      layers,
      open,
      units: declared ?? 'mm',
      unitsNote: declared
        ? `The drawing declares ${dxf.units}.`
        : dxf.units
          ? `The drawing declares ${dxf.units}, which the importer does not use; millimetres assumed.`
          : 'The drawing declares no unit; millimetres assumed.',
    }
  }
  throw new Error(`A .${ext || '?'} file can't be imported. Use STL, OBJ or ASCII DXF.`)
}

/**
 * The drawing's closed outlines: paths it marks closed, and open paths whose ends meet, joined into loops.
 * Ends count as meeting within a ten-thousandth of the drawing's size.
 */
function closedOutlines(dxf: Dxf): { loops: { layer: string; points: Pt[] }[]; open: number } {
  const b = dxf.bounds
  const tol = Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-9) * 1e-4
  const near = (p: Pt, q: Pt) => Math.abs(p.x - q.x) <= tol && Math.abs(p.y - q.y) <= tol
  const loops: { layer: string; points: Pt[] }[] = []
  const pending: { layer: string; points: Pt[] }[] = []
  for (const path of dxf.paths) {
    if (path.points.length < 2) continue
    if (path.closed) {
      if (path.points.length >= 3) loops.push({ layer: path.layer, points: path.points })
      continue
    }
    const first = path.points[0] as Pt
    const last = path.points[path.points.length - 1] as Pt
    if (path.points.length >= 3 && near(first, last)) loops.push({ layer: path.layer, points: path.points })
    else pending.push({ layer: path.layer, points: [...path.points] })
  }
  // Join open paths on the same layer end to end until nothing more joins.
  let open = 0
  while (pending.length > 0) {
    const chain = pending.pop() as { layer: string; points: Pt[] }
    let grown = true
    while (grown && !near(chain.points[0] as Pt, chain.points[chain.points.length - 1] as Pt)) {
      grown = false
      const head = chain.points[0] as Pt
      const tail = chain.points[chain.points.length - 1] as Pt
      for (let k = 0; k < pending.length; k++) {
        const other = pending[k] as { layer: string; points: Pt[] }
        if (other.layer !== chain.layer) continue
        const s = other.points[0] as Pt
        const e = other.points[other.points.length - 1] as Pt
        let add: Pt[] | null = null
        if (near(tail, s)) chain.points.push(...other.points.slice(1))
        else if (near(tail, e)) chain.points.push(...other.points.slice(0, -1).reverse())
        else if (near(head, e)) add = other.points.slice(0, -1)
        else if (near(head, s)) add = other.points.slice(1).reverse()
        else continue
        if (add) chain.points.unshift(...add)
        pending.splice(k, 1)
        grown = true
        break
      }
    }
    const closes =
      chain.points.length >= 4 && near(chain.points[0] as Pt, chain.points[chain.points.length - 1] as Pt)
    if (closes) loops.push({ layer: chain.layer, points: chain.points.slice(0, -1) })
    else open++
  }
  return { loops, open }
}

/** Sensible first settings for a model: the cut through the middle, the part across the flow. */
export function defaultOptions(model: CadModel): ImportOptions {
  let depthAxis: Axis = 'z'
  if (model.kind === 'mesh') {
    // Look at the part from the side, along its up axis: Z up for STL (CAD), Y up for OBJ (graphics).
    const up = model.mesh.zUp ? 2 : 1
    const size = [0, 1, 2].map((k) => model.max[k]! - model.min[k]!)
    // Of the two level axes, the deeper one goes out of the picture, so the flow runs along the part's length.
    const level = [0, 1, 2].filter((k) => k !== up)
    const deeper = size[level[0]!]! >= size[level[1]!]! ? level[1]! : level[0]!
    depthAxis = AXES[deeper]!
  }
  return {
    depthAxis,
    at: 0.5,
    units: model.units,
    layer: null,
    turn: 0,
    resolution: 48,
    placement: 'centre',
    heat: 'base',
  }
}

/** The two in-plane axes for a cut across `depth`: across the picture, then up it. */
function planeAxes(mesh: Mesh, depth: number): [number, number] {
  const up = mesh.zUp ? 2 : 1
  if (depth !== up) return [[0, 1, 2].find((k) => k !== depth && k !== up)!, up]
  const rest = [0, 1, 2].filter((k) => k !== depth)
  return [rest[0]!, rest[1]!]
}

/** The section of a mesh by the plane across `depth` at fraction `at`: segments with Y down. */
function sliceMesh(model: Extract<CadModel, { kind: 'mesh' }>, depthAxis: Axis, at: number): Segment[] {
  const p = model.mesh.positions
  const d = axisIndex(depthAxis)
  const [h, v] = planeAxes(model.mesh, d)
  const lo = model.min[d]!
  const hi = model.max[d]!
  // Nudge the plane off the exact fraction so it never runs through a vertex or along a face.
  const span = hi - lo
  const plane = lo + span * Math.min(1, Math.max(0, at)) + span * 1.234567e-7 * (at >= 1 ? -1 : 1)
  const out: Segment[] = []
  const point = (i: number, j: number): Pt => {
    const di = p[i + d]! - plane
    const dj = p[j + d]! - plane
    const t = di / (di - dj)
    return {
      x: p[i + h]! + (p[j + h]! - p[i + h]!) * t,
      // Y down in the picture: up in the model is up on screen.
      y: -(p[i + v]! + (p[j + v]! - p[i + v]!) * t),
    }
  }
  for (let i = 0; i < p.length; i += 9) {
    const idx = [i, i + 3, i + 6]
    const above = idx.map((k) => p[k + d]! >= plane)
    const ups = above.filter(Boolean).length
    if (ups === 0 || ups === 3) continue
    // The lone vertex on its side of the plane, and the two edges that cross.
    const lone = above.findIndex((x) => (ups === 1 ? x : !x))
    const a = idx[lone]!
    const b = idx[(lone + 1) % 3]!
    const c = idx[(lone + 2) % 3]!
    out.push({ a: point(a, b), b: point(a, c) })
  }
  return out
}

function drawingSegments(model: Extract<CadModel, { kind: 'drawing' }>, layer: string | null): Segment[] {
  const out: Segment[] = []
  for (const loop of model.loops) {
    if (layer !== null && loop.layer !== layer) continue
    const pts = loop.points
    for (let k = 0; k < pts.length; k++) out.push({ a: pts[k]!, b: pts[(k + 1) % pts.length]! })
  }
  return out
}

/** Quarter turns clockwise on screen (Y down). */
function turnPoint(q: Pt, turn: Turn): Pt {
  switch (turn) {
    case 90:
      return { x: -q.y, y: q.x }
    case 180:
      return { x: -q.x, y: -q.y }
    case 270:
      return { x: q.y, y: -q.x }
    default:
      return q
  }
}

/** Where a horizontal line at `y` crosses the outline, sorted left to right. Half-open so vertices count once. */
function crossings(segments: Segment[], y: number): number[] {
  const xs: number[] = []
  for (const { a, b } of segments) {
    if (a.y <= y === b.y <= y) continue
    xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
  }
  return xs.sort((m, n) => m - n)
}

interface Layout {
  nx: number
  ny: number
  cell: number
  /** Column and row of the part's top-left cell, and its size in cells. */
  x0: number
  y0: number
  w: number
  h: number
}

/** Sizes the duct around a part `width` × `height` (metres) at `resolution` cells across its longer side. */
function layout(width: number, height: number, resolution: number, placement: Placement): Layout {
  let res = Math.min(MAX_RESOLUTION, Math.max(MIN_RESOLUTION, Math.round(resolution)))
  for (;;) {
    const cell = Math.max(width, height) / res
    const w = Math.max(1, Math.ceil(width / cell - 1e-9))
    const h = Math.max(1, Math.ceil(height / cell - 1e-9))
    const size = Math.max(w, h)
    // Room for the flow to arrive, and to leave through the wake and the outlet's sponge.
    const upstream = Math.max(6, Math.ceil(0.75 * size))
    const downstream = Math.max(12, Math.ceil(2 * size))
    const above = placement === 'floor' ? Math.max(4, Math.ceil(0.75 * h)) : Math.max(3, Math.ceil(0.5 * h))
    const below = placement === 'floor' ? 0 : above
    const nx = Math.max(MIN_SIDE, upstream + w + downstream)
    const ny = Math.max(MIN_SIDE, above + h + below)
    const fits = nx * ny <= MAX_CELLS && Math.min(nx, ny) <= MAX_SHORT_SIDE
    if (fits || res <= MIN_RESOLUTION) {
      if (!fits) {
        throw new Error(
          'The part is too long and thin for the duct the solver can hold. Turn it so its length runs with the flow, or cut it elsewhere.',
        )
      }
      // Rows to spare (a very flat part) go evenly above and below, or all above when it stands on the floor.
      const spare = ny - (above + h + below)
      const y0 = placement === 'floor' ? ny - h : above + Math.floor(spare / 2)
      return { nx, ny, cell, x0: upstream, y0, w, h }
    }
    res = Math.max(MIN_RESOLUTION, Math.floor(res * Math.min(0.95, Math.sqrt(MAX_CELLS / (nx * ny)))))
  }
}

/**
 * Cuts or fills the model's outline into a case: solid cells in a duct, with the heat source the options name.
 * Fluid, material, inlet, heat and the lightening limit come from `base` (the case on the screen), so importing a
 * part keeps the conditions already set up. Throws a readable error when there is nothing to simulate.
 */
export function buildCase(model: CadModel, options: ImportOptions, base: SimCase): ImportResult {
  const warnings: string[] = []
  const metres = UNIT_METRES[options.units]
  let segments: Segment[]
  if (model.kind === 'mesh') {
    segments = sliceMesh(model, options.depthAxis, options.at)
    if (segments.length === 0) {
      throw new Error('The cut misses the part. Move it to where the part is.')
    }
  } else {
    segments = drawingSegments(model, options.layer)
    if (segments.length === 0) throw new Error('That layer has no closed outlines.')
    if (model.open > 0) {
      warnings.push(
        `${model.open} open ${model.open === 1 ? 'line was' : 'lines were'} left out: only closed outlines are filled.`,
      )
    }
  }
  segments = segments.map(({ a, b }) => ({
    a: turnPoint({ x: a.x * metres, y: a.y * metres }, options.turn),
    b: turnPoint({ x: b.x * metres, y: b.y * metres }, options.turn),
  }))
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const { a, b } of segments) {
    minX = Math.min(minX, a.x, b.x)
    maxX = Math.max(maxX, a.x, b.x)
    minY = Math.min(minY, a.y, b.y)
    maxY = Math.max(maxY, a.y, b.y)
  }
  const width = maxX - minX
  const height = maxY - minY
  if (!(width > 0 && height > 0)) throw new Error('The outline has no area: the part is flat in this cut.')

  const g = layout(width, height, options.resolution, options.placement)
  // The part is centred in its box of cells; a cell is solid when its centre is inside the outline (even-odd).
  const ox = minX - (g.w * g.cell - width) / 2
  const oy = minY - (g.h * g.cell - height) / 2
  const solid = new Uint8Array(g.nx * g.ny)
  let unpaired = false
  let partCells = 0
  for (let r = 0; r < g.h; r++) {
    const xs = crossings(segments, oy + (r + 0.5) * g.cell)
    if (xs.length % 2 === 1) {
      unpaired = true
      xs.pop()
    }
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil((xs[k]! - ox) / g.cell - 0.5))
      const to = Math.min(g.w - 1, Math.floor((xs[k + 1]! - ox) / g.cell - 0.5))
      for (let c = from; c <= to; c++) {
        const at = (g.y0 + r) * g.nx + g.x0 + c
        if (!solid[at]) partCells++
        solid[at] = 1
      }
    }
  }
  if (unpaired) {
    warnings.push(
      model.kind === 'mesh'
        ? 'The mesh is not closed where it is cut, so parts of the section may be missing or filled wrongly.'
        : 'Some outlines cross themselves, so parts of the profile may be filled wrongly.',
    )
  }
  if (partCells < 2) {
    throw new Error(
      'The part is thinner than a cell here. Raise the cells across the part, or cut it elsewhere.',
    )
  }

  // The heat source: the part's lowest rows (a component sitting on its base), or the whole part.
  const kinds: string[] = Array.from(solid, (s) => (s ? '#' : '.'))
  if (options.heat === 'whole') {
    for (let k = 0; k < kinds.length; k++) if (solid[k]) kinds[k] = 'H'
  } else {
    let lowest = -1
    for (let j = g.y0 + g.h - 1; j >= g.y0 && lowest < 0; j--) {
      for (let i = g.x0; i < g.x0 + g.w; i++) if (solid[j * g.nx + i]) lowest = j
    }
    const rows = Math.max(1, Math.round(g.h / 12))
    for (let j = Math.max(g.y0, lowest - rows + 1); j <= lowest; j++) {
      for (let i = g.x0; i < g.x0 + g.w; i++) if (solid[j * g.nx + i]) kinds[j * g.nx + i] = 'H'
    }
  }

  const cells: string[] = []
  for (let j = 0; j < g.ny; j++) cells.push(kinds.slice(j * g.nx, (j + 1) * g.nx).join(''))

  // Features thinner than a cell drop out; say so when that loses a noticeable share of the outline's area.
  const area = outlineArea(segments, minY, maxY)
  const drawn = partCells * g.cell * g.cell
  if (area > 0 && Math.abs(drawn - area) / area > 0.15) {
    warnings.push(
      `At ${formatMm(g.cell)} a cell, the cells cover ${Math.round((drawn / area) * 100)} % of the part's area. Raise the cells across the part for thin walls and fins.`,
    )
  }

  const simCase: SimCase = {
    version: 1,
    name: model.name,
    grid: { nx: g.nx, ny: g.ny, cellSize: Number(g.cell.toPrecision(6)) },
    fluid: base.fluid,
    solid: base.solid,
    inlet: { ...base.inlet },
    heat: { ...base.heat },
    cells,
    ...(base.lighten ? { lighten: { ...base.lighten } } : {}),
  }
  return { simCase, partSize: [width, height], partCells, warnings }
}

/** Area inside the outline by even-odd, integrated over fine horizontal strips. */
function outlineArea(segments: Segment[], minY: number, maxY: number): number {
  const strips = 400
  const dy = (maxY - minY) / strips
  let area = 0
  for (let s = 0; s < strips; s++) {
    const xs = crossings(segments, minY + (s + 0.5) * dy)
    for (let k = 0; k + 1 < xs.length; k += 2) area += (xs[k + 1]! - xs[k]!) * dy
  }
  return area
}

/** `0.42 mm`, `12.5 mm`, `240 mm` */
export function formatMm(metres: number): string {
  const mm = metres * 1000
  return `${Number(mm.toPrecision(mm >= 100 ? 3 : mm >= 1 ? 3 : 2))} mm`
}

/** A one-line description of what was read: `Mesh · 1,204 triangles · 80 × 40 × 25 mm`. */
export function describeModel(model: CadModel): string {
  const m = UNIT_METRES[model.units]
  if (model.kind === 'mesh') {
    const size = [0, 1, 2].map((k) => formatMm((model.max[k]! - model.min[k]!) * m).replace(' mm', ''))
    return `Mesh · ${model.mesh.triangles.toLocaleString('en')} triangles · ${size.join(' × ')} mm`
  }
  const loops = model.loops.length
  return `Drawing · ${loops} closed ${loops === 1 ? 'outline' : 'outlines'} · ${model.layers.length} ${model.layers.length === 1 ? 'layer' : 'layers'}`
}

// ── Hand-off from the editor ───────────────────────────────────────────────

/** A CAD file sent from the editor to the Thermal design screen, waiting to be picked up. */
export interface CadHandoff {
  path: string
  source: Uint8Array | string
}

let waiting: CadHandoff | null = null

/** Leave a file for the Thermal design screen to import when it opens. */
export function offerCad(file: CadHandoff): void {
  waiting = file
}

/** The file left for import, once; null when there is none. */
export function takeCad(): CadHandoff | null {
  const file = waiting
  waiting = null
  return file
}

/** The file left for import, without taking it. */
export function peekCad(): CadHandoff | null {
  return waiting
}
