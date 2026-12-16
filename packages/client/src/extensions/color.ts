/**
 * Colours from extension files. Only hex colours are accepted (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, as VS
 * Code reads them): they are written into a style sheet, so anything else is refused rather than escaped.
 */

export interface Rgba {
  r: number
  g: number
  b: number
  /** 0–1. */
  a: number
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** A colour as `#RRGGBB` or `#RRGGBBAA`, or null when the value is not a hex colour. */
export function normalizeHex(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (!HEX.test(v)) return null
  let h = v.slice(1)
  if (h.length <= 4) h = [...h].map((c) => c + c).join('')
  h = h.toUpperCase()
  return h.length === 8 && h.endsWith('FF') ? `#${h.slice(0, 6)}` : `#${h}`
}

export function parseHex(hex: string): Rgba {
  const h = hex.slice(1)
  return {
    r: Number.parseInt(h.slice(0, 2), 16),
    g: Number.parseInt(h.slice(2, 4), 16),
    b: Number.parseInt(h.slice(4, 6), 16),
    a: h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : 1,
  }
}

const byte = (n: number) =>
  Math.round(Math.min(255, Math.max(0, n)))
    .toString(16)
    .padStart(2, '0')
    .toUpperCase()

export function toHex({ r, g, b, a }: Rgba): string {
  const base = `#${byte(r)}${byte(g)}${byte(b)}`
  return a >= 1 ? base : `${base}${byte(a * 255)}`
}

/** `top` laid over an opaque `bottom`: the opaque colour a person sees. */
export function composite(top: string, bottom: string): string {
  const t = parseHex(top)
  const b = parseHex(bottom)
  return toHex({
    r: t.r * t.a + b.r * (1 - t.a),
    g: t.g * t.a + b.g * (1 - t.a),
    b: t.b * t.a + b.b * (1 - t.a),
    a: 1,
  })
}

/** `amount` (0–1) of `b` mixed into `a`, both opaque. */
export function mix(a: string, b: string, amount: number): string {
  const x = parseHex(a)
  const y = parseHex(b)
  return toHex({
    r: x.r + (y.r - x.r) * amount,
    g: x.g + (y.g - x.g) * amount,
    b: x.b + (y.b - x.b) * amount,
    a: 1,
  })
}

const channel = (c: number) => {
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

export function luminance(hex: string): number {
  const { r, g, b } = parseHex(hex)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG contrast ratio between two opaque colours, 1–21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

export const isOpaque = (hex: string) => hex.length === 7
