/** 2D drawing primitives shared by the PCB, schematic and Gerber views (millimetres, Y down). */
export interface Pt {
  x: number
  y: number
}

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export const emptyBounds = (): Bounds => ({
  minX: Number.POSITIVE_INFINITY,
  minY: Number.POSITIVE_INFINITY,
  maxX: Number.NEGATIVE_INFINITY,
  maxY: Number.NEGATIVE_INFINITY,
})

export function grow(b: Bounds, x: number, y: number, pad = 0): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  b.minX = Math.min(b.minX, x - pad)
  b.minY = Math.min(b.minY, y - pad)
  b.maxX = Math.max(b.maxX, x + pad)
  b.maxY = Math.max(b.maxY, y + pad)
}

export const isEmpty = (b: Bounds) => !(b.maxX >= b.minX && b.maxY >= b.minY)

/** Rotates a point about the origin by `deg` degrees, counter-clockwise on a Y-down screen. */
export function rotate(p: Pt, deg: number): Pt {
  if (!deg) return p
  const r = (deg * Math.PI) / 180
  const c = Math.cos(r)
  const s = Math.sin(r)
  return { x: p.x * c + p.y * s, y: -p.x * s + p.y * c }
}

/** Points along the arc through start, mid and end (a straight line when they are collinear). */
export function arcThrough(a: Pt, m: Pt, b: Pt, segments = 24): Pt[] {
  const d = 2 * (a.x * (m.y - b.y) + m.x * (b.y - a.y) + b.x * (a.y - m.y))
  if (Math.abs(d) < 1e-12) return [a, b]
  const a2 = a.x * a.x + a.y * a.y
  const m2 = m.x * m.x + m.y * m.y
  const b2 = b.x * b.x + b.y * b.y
  const cx = (a2 * (m.y - b.y) + m2 * (b.y - a.y) + b2 * (a.y - m.y)) / d
  const cy = (a2 * (b.x - m.x) + m2 * (a.x - b.x) + b2 * (m.x - a.x)) / d
  const r = Math.hypot(a.x - cx, a.y - cy)
  const t0 = Math.atan2(a.y - cy, a.x - cx)
  const tm = Math.atan2(m.y - cy, m.x - cx)
  let t1 = Math.atan2(b.y - cy, b.x - cx)
  // Sweep from a to b the way that passes through m.
  const norm = (t: number) => ((t % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  const ccw = norm(tm - t0) < norm(t1 - t0)
  if (ccw) t1 = t0 + norm(t1 - t0)
  else t1 = t0 - norm(t0 - t1)
  return arcAround({ x: cx, y: cy }, r, t0, t1, segments)
}

/** Points along a circle's arc from angle t0 to t1 (radians). */
export function arcAround(c: Pt, r: number, t0: number, t1: number, segments = 24): Pt[] {
  const n = Math.max(2, Math.ceil((segments * Math.abs(t1 - t0)) / Math.PI))
  const out: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const t = t0 + ((t1 - t0) * i) / n
    out.push({ x: c.x + r * Math.cos(t), y: c.y + r * Math.sin(t) })
  }
  return out
}

/** An SVG path through the points. */
export function pathOf(points: readonly Pt[], close = false): string {
  if (points.length === 0) return ''
  const fmt = (v: number) => (Math.round(v * 1000) / 1000).toString()
  let d = `M${fmt((points[0] as Pt).x)} ${fmt((points[0] as Pt).y)}`
  for (let i = 1; i < points.length; i++) {
    const p = points[i] as Pt
    d += `L${fmt(p.x)} ${fmt(p.y)}`
  }
  return close ? `${d}Z` : d
}
