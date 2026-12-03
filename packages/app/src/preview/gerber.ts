/**
 * A Gerber (RS-274X) reader for previews: format and units, standard apertures (circle, rectangle, obround,
 * polygon), linear and circular interpolation, flashes, regions and polarity. Aperture macros are counted but
 * drawn as their nearest standard shape is unknown, so they're skipped. Output is millimetres, Y down.
 */
import { arcAround, type Bounds, emptyBounds, grow, type Pt } from './geom2d'

export type Aperture =
  | { shape: 'circle'; d: number }
  | { shape: 'rect'; w: number; h: number }
  | { shape: 'obround'; w: number; h: number }
  | { shape: 'polygon'; d: number; sides: number; rotation: number }

export type GerberItem =
  | { kind: 'stroke'; points: Pt[]; aperture: Aperture; clear: boolean }
  | { kind: 'flash'; x: number; y: number; aperture: Aperture; clear: boolean }
  | { kind: 'region'; points: Pt[]; clear: boolean }

export interface Gerber {
  units: 'mm' | 'in'
  items: GerberItem[]
  bounds: Bounds
  /** Things the preview couldn't draw (aperture macros, unknown commands), for the status line. */
  skipped: string[]
}

interface Format {
  xInt: number
  xDec: number
  yInt: number
  yDec: number
  trailing: boolean
}

export function parseGerber(source: string): Gerber {
  let fmt: Format = { xInt: 2, xDec: 4, yInt: 2, yDec: 4, trailing: false }
  let scale = 1 // to millimetres
  let units: 'mm' | 'in' = 'mm'
  const apertures = new Map<number, Aperture | null>()
  const items: GerberItem[] = []
  const skipped = new Set<string>()
  let current: Aperture | null = null
  let interp: 'G01' | 'G02' | 'G03' = 'G01'
  let x = 0
  let y = 0
  let clear = false
  let region: Pt[][] | null = null
  let path: Pt[] | null = null
  let seen = false

  const coord = (digits: string, int: number, dec: number): number => {
    const neg = digits.startsWith('-')
    let d = digits.replace(/^[+-]/, '')
    if (d.includes('.')) return (neg ? -1 : 1) * Number.parseFloat(d) * scale
    if (fmt.trailing) d = d.padEnd(int + dec, '0')
    return ((neg ? -1 : 1) * Number.parseInt(d || '0', 10) * scale) / 10 ** dec
  }
  const flushPath = () => {
    if (path && path.length > 1 && current && !region)
      items.push({ kind: 'stroke', points: path, aperture: current, clear })
    path = null
  }

  // Extended commands live between % signs; data blocks end with *.
  const blocks: { ext: boolean; text: string }[] = []
  const re = /%([^%]*)%|([^%*]*)\*/g
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (m[1] !== undefined) {
      for (const part of m[1].split('*')) if (part.trim()) blocks.push({ ext: true, text: part.trim() })
    } else if (m[2]?.trim()) blocks.push({ ext: false, text: m[2].trim() })
  }

  for (const { ext, text } of blocks) {
    if (ext) {
      seen = true
      if (text.startsWith('FS')) {
        const f = /FS([LT])?[AI]X(\d)(\d)Y(\d)(\d)/.exec(text)
        if (f)
          fmt = {
            trailing: f[1] === 'T',
            xInt: +(f[2] ?? 2),
            xDec: +(f[3] ?? 4),
            yInt: +(f[4] ?? 2),
            yDec: +(f[5] ?? 4),
          }
      } else if (text.startsWith('MO')) {
        units = text === 'MOIN' ? 'in' : 'mm'
        scale = units === 'in' ? 25.4 : 1
      } else if (text.startsWith('AD')) {
        const a = /ADD(\d+)([A-Za-z_][\w.$]*),?(.*)/.exec(text)
        if (!a) continue
        const params = (a[3] ?? '').split('X').map((v) => Number.parseFloat(v) * scale)
        const [p0 = 0, p1 = p0, p2 = 0] = params
        let ap: Aperture | null = null
        if (a[2] === 'C') ap = { shape: 'circle', d: p0 }
        else if (a[2] === 'R') ap = { shape: 'rect', w: p0, h: p1 }
        else if (a[2] === 'O') ap = { shape: 'obround', w: p0, h: p1 }
        else if (a[2] === 'P')
          ap = { shape: 'polygon', d: p0, sides: Math.round(p1 / scale) || 3, rotation: p2 / scale }
        else skipped.add(`aperture macro ${a[2]}`)
        apertures.set(Number(a[1]), ap)
      } else if (text === 'LPD') clear = false
      else if (text === 'LPC') clear = true
      continue
    }

    let rest = text
    // G-codes, possibly several, possibly before a coordinate (G01X…Y…D01).
    for (let g = /^G0*(\d+)/.exec(rest); g; g = /^G0*(\d+)/.exec(rest)) {
      seen = true
      const code = Number(g[1])
      rest = rest.slice(g[0].length)
      if (code === 1) interp = 'G01'
      else if (code === 2) interp = 'G02'
      else if (code === 3) interp = 'G03'
      else if (code === 36) {
        flushPath()
        region = []
      } else if (code === 37) {
        if (region)
          for (const contour of region)
            if (contour.length > 2) items.push({ kind: 'region', points: contour, clear })
        region = null
      } else if (code === 4)
        rest = '' // comment
      // G54 (select aperture) falls through to the D-code below; G70/G71 set units in old files.
      else if (code === 70) {
        units = 'in'
        scale = 25.4
      } else if (code === 71) {
        units = 'mm'
        scale = 1
      }
    }
    if (!rest) continue
    if (/^M0?2$/.test(rest)) break
    const sel = /^D0*(\d+)$/.exec(rest)
    if (sel && Number(sel[1]) >= 10) {
      flushPath()
      current = apertures.get(Number(sel[1])) ?? null
      continue
    }
    const c =
      /^(?:X([+-]?[\d.]+))?(?:Y([+-]?[\d.]+))?(?:I([+-]?[\d.]+))?(?:J([+-]?[\d.]+))?(?:D0*([123]))?$/.exec(
        rest,
      )
    if (!c) {
      skipped.add(rest.slice(0, 12))
      continue
    }
    seen = true
    const nx = c[1] !== undefined ? coord(c[1], fmt.xInt, fmt.xDec) : x
    const ny = c[2] !== undefined ? coord(c[2], fmt.yInt, fmt.yDec) : y
    const i = c[3] !== undefined ? coord(c[3], fmt.xInt, fmt.xDec) : 0
    const j = c[4] !== undefined ? coord(c[4], fmt.yInt, fmt.yDec) : 0
    const op = c[5] ?? '1'
    if (op === '2') {
      flushPath()
      if (region) region.push([{ x: nx, y: ny }])
    } else if (op === '3') {
      flushPath()
      if (current) items.push({ kind: 'flash', x: nx, y: ny, aperture: current, clear })
    } else {
      const segment: Pt[] =
        interp === 'G01'
          ? [{ x: nx, y: ny }]
          : arcSegment({ x, y }, { x: nx, y: ny }, { x: x + i, y: y + j }, interp === 'G02').slice(1)
      if (region) {
        if (region.length === 0) region.push([{ x, y }])
        region[region.length - 1]?.push(...segment)
      } else {
        if (!path) path = [{ x, y }]
        path.push(...segment)
      }
    }
    x = nx
    y = ny
  }
  flushPath()
  if (!seen) throw new Error('Not a Gerber file: no RS-274X commands found')

  // Gerber is Y up; the views draw Y down.
  const flip = (p: Pt) => ({ x: p.x, y: -p.y })
  const bounds = emptyBounds()
  for (const it of items) {
    if (it.kind === 'flash') {
      it.y = -it.y
      grow(bounds, it.x, it.y, apertureRadius(it.aperture))
    } else {
      it.points = it.points.map(flip)
      const pad = it.kind === 'stroke' ? apertureRadius(it.aperture) : 0
      for (const p of it.points) grow(bounds, p.x, p.y, pad)
    }
  }
  return { units, items, bounds, skipped: [...skipped] }
}

export function apertureRadius(a: Aperture): number {
  return a.shape === 'circle' || a.shape === 'polygon' ? a.d / 2 : Math.max(a.w, a.h) / 2
}

/** Points along a multi-quadrant arc from a to b around c (Y up: G02 is clockwise). */
function arcSegment(a: Pt, b: Pt, c: Pt, clockwise: boolean): Pt[] {
  const r = Math.hypot(a.x - c.x, a.y - c.y)
  const t0 = Math.atan2(a.y - c.y, a.x - c.x)
  let t1 = Math.atan2(b.y - c.y, b.x - c.x)
  if (clockwise) {
    while (t1 >= t0) t1 -= 2 * Math.PI
  } else {
    while (t1 <= t0) t1 += 2 * Math.PI
  }
  const pts = arcAround(c, r, t0, t1)
  pts[pts.length - 1] = b
  return pts
}
