import { genomicsSampleBinaryFiles, genomicsSampleFiles } from './genomicsSamples'
import { convergenceNotebook } from './notebook/samples'
import { proseSampleBinaryFiles, proseSampleFiles } from './prose/samples'

/**
 * Sample CAD and EDA files for the web demo's editor, so the previews have something to show without a
 * desktop checkout: a bracket (STL), a rocket (binary STL, in `sampleBinaryFiles`), a knob (OBJ), a front panel (DXF), a small LED-blinker board (KiCad PCB,
 * schematic, a Gerber copper layer and its XML netlist export), an EDIF netlist and three SPICE netlists. The
 * genomics samples (a VCF, its BGZF form and a MAF) come from `genomicsSamples.ts`, and the writing samples (a
 * LaTeX paper and Markdown notes) from `prose/samples.ts`.
 */

type V3 = [number, number, number]

function facet(out: string[], a: V3, b: V3, c: V3) {
  const u: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  const v: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
  const n: V3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
  const len = Math.hypot(...n) || 1
  const f = (p: V3) => p.map((x) => x.toFixed(4)).join(' ')
  out.push(
    `  facet normal ${f([n[0] / len, n[1] / len, n[2] / len])}`,
    '    outer loop',
    `      vertex ${f(a)}`,
    `      vertex ${f(b)}`,
    `      vertex ${f(c)}`,
    '    endloop',
    '  endfacet',
  )
}

/** A closed prism: a counter-clockwise polygon in XY, extruded along Z from z0 to z1. */
function prism(out: string[], poly: [number, number][], z0: number, z1: number) {
  const n = poly.length
  for (let i = 1; i + 1 < n; i++) {
    const [a, b, c] = [poly[0], poly[i], poly[i + 1]] as [
      [number, number],
      [number, number],
      [number, number],
    ]
    facet(out, [a[0], a[1], z1], [b[0], b[1], z1], [c[0], c[1], z1])
    facet(out, [a[0], a[1], z0], [c[0], c[1], z0], [b[0], b[1], z0])
  }
  for (let i = 0; i < n; i++) {
    const [a, b] = [poly[i], poly[(i + 1) % n]] as [[number, number], [number, number]]
    facet(out, [a[0], a[1], z0], [b[0], b[1], z0], [b[0], b[1], z1])
    facet(out, [a[0], a[1], z0], [b[0], b[1], z1], [a[0], a[1], z1])
  }
}

/** An L-shaped mounting bracket with a gusset, 40 × 30 × 25 mm, as one closed solid. */
function bracketStl(): string {
  const out = ['solid mounting_bracket']
  // Profile in XZ (the L), extruded along Y; written as a prism in XY then swapped to stand it up.
  const t = 4
  const profile: [number, number][] = [
    [0, 0],
    [40, 0],
    [40, t],
    [t + 12, t],
    [t, t + 12],
    [t, 25],
    [0, 25],
  ]
  const tmp: string[] = []
  prism(tmp, profile, 0, 30)
  // Swap Y and Z (and flip the winding to keep normals outward).
  for (const line of tmp) {
    const m = /^(\s*)(vertex|facet normal) (\S+) (\S+) (\S+)$/.exec(line)
    out.push(m ? `${m[1]}${m[2]} ${m[3]} ${m[5]} ${m[4]}` : line)
  }
  // Reverse each facet's vertex order after the swap.
  for (let i = 1; i < out.length; i += 7) {
    const a = out[i + 2] as string
    out[i + 2] = out[i + 4] as string
    out[i + 4] = a
  }
  out.push('endsolid mounting_bracket')
  return `${out.join('\n')}\n`
}

/** A knurled control knob, 24 mm across, as an OBJ (Y up). */
function knobObj(): string {
  const lines = ['# Knurled knob, 24 mm diameter, 14 mm tall', 'o knob']
  const sides = 36
  const ring = (r: (i: number) => number, y: number) => {
    for (let i = 0; i < sides; i++) {
      const a = (2 * Math.PI * i) / sides
      lines.push(`v ${(r(i) * Math.cos(a)).toFixed(4)} ${y.toFixed(4)} ${(r(i) * Math.sin(a)).toFixed(4)}`)
    }
  }
  const knurl = (i: number) => (i % 2 === 0 ? 12 : 11)
  ring(knurl, 0)
  ring(knurl, 10)
  ring((i) => knurl(i) - 2.5, 14)
  lines.push('v 0 0 0', 'v 0 14 0')
  const bottom = 3 * sides + 1
  const top = 3 * sides + 2
  const v = (ringIndex: number, i: number) => ringIndex * sides + (i % sides) + 1
  for (let i = 0; i < sides; i++) {
    lines.push(`f ${v(0, i)} ${v(1, i)} ${v(1, i + 1)} ${v(0, i + 1)}`)
    lines.push(`f ${v(1, i)} ${v(2, i)} ${v(2, i + 1)} ${v(1, i + 1)}`)
    lines.push(`f ${bottom} ${v(0, i)} ${v(0, i + 1)}`)
    lines.push(`f ${top} ${v(2, i + 1)} ${v(2, i)}`)
  }
  return `${lines.join('\n')}\n`
}

/** Writes triangles as a binary STL: an 80-byte header, a count, then 50 bytes a triangle. */
export function binaryStl(header: string, triangles: [V3, V3, V3][]): Uint8Array {
  const bytes = new Uint8Array(84 + triangles.length * 50)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < Math.min(header.length, 80); i++) bytes[i] = header.charCodeAt(i) & 0x7f
  view.setUint32(80, triangles.length, true)
  triangles.forEach(([a, b, c], t) => {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const len = Math.hypot(n[0] as number, n[1] as number, n[2] as number) || 1
    const at = 84 + t * 50
    ;[...n.map((x) => x / len), ...a, ...b, ...c].forEach((x, k) => {
      view.setFloat32(at + k * 4, x, true)
    })
  })
  return bytes
}

/** A model rocket, 90 mm tall: a turned body with an ogive nose and three fins. Binary STL, as CAD exports it. */
function rocketStl(): Uint8Array {
  const tris: [V3, V3, V3][] = []
  const sides = 48
  // The body's profile, as [radius, height] from the nozzle up to the tip.
  const profile: [number, number][] = [
    [6, 0],
    [10, 8],
    [10, 60],
  ]
  for (let k = 1; k <= 8; k++) {
    const t = k / 8
    // The tip is exactly on the axis, so the nose closes on a single point.
    profile.push([
      k === 8 ? 0 : 10 * Math.cos((t * Math.PI) / 2) ** 0.8,
      60 + 30 * Math.sin((t * Math.PI) / 2),
    ])
  }
  const at = ([r, z]: [number, number], i: number): V3 => {
    const a = (2 * Math.PI * (i % sides)) / sides
    return [r * Math.cos(a), r * Math.sin(a), z]
  }
  for (let i = 0; i < sides; i++) {
    const base = profile[0] as [number, number]
    tris.push([[0, 0, 0], at(base, i + 1), at(base, i)])
    for (let k = 0; k + 1 < profile.length; k++) {
      const lo = profile[k] as [number, number]
      const hi = profile[k + 1] as [number, number]
      tris.push([at(lo, i), at(lo, i + 1), at(hi, i + 1)])
      // The last ring is the tip, a single point: one triangle closes each side there.
      if (k + 2 < profile.length) tris.push([at(lo, i), at(hi, i + 1), at(hi, i)])
    }
  }
  // Fins: a flat quadrilateral in the plane through the axis, given thickness along the tangent.
  const fin: [number, number][] = [
    [9.6, 4],
    [22, 0],
    [22, 7],
    [9.6, 28],
  ]
  for (let f = 0; f < 3; f++) {
    const a = (2 * Math.PI * f) / 3
    const corner = ([r, z]: [number, number], side: number): V3 => [
      r * Math.cos(a) - side * 0.6 * Math.sin(a),
      r * Math.sin(a) + side * 0.6 * Math.cos(a),
      z,
    ]
    const front = fin.map((p) => corner(p, 1))
    const back = fin.map((p) => corner(p, -1))
    const faces: [V3, V3, V3][] = []
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4
      faces.push(
        [front[i] as V3, front[j] as V3, back[j] as V3],
        [front[i] as V3, back[j] as V3, back[i] as V3],
      )
    }
    faces.push(
      [front[0] as V3, front[1] as V3, front[2] as V3],
      [front[0] as V3, front[2] as V3, front[3] as V3],
    )
    faces.push([back[0] as V3, back[1] as V3, back[2] as V3], [back[0] as V3, back[2] as V3, back[3] as V3])
    // Turn every face outwards: away from the middle of the fin.
    const mid = [...front, ...back].reduce<V3>(
      (m, p) => [m[0] + p[0] / 8, m[1] + p[1] / 8, m[2] + p[2] / 8],
      [0, 0, 0],
    )
    for (const [p, q, r] of faces) {
      const u = [q[0] - p[0], q[1] - p[1], q[2] - p[2]] as const
      const v = [r[0] - p[0], r[1] - p[1], r[2] - p[2]] as const
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]] as const
      const out = n[0] * (p[0] - mid[0]) + n[1] * (p[1] - mid[1]) + n[2] * (p[2] - mid[2])
      tris.push(out >= 0 ? [p, q, r] : [p, r, q])
    }
  }
  return binaryStl('Model rocket, 90 mm (binary STL written for the Astra demo)', tris)
}

const pcb = `(kicad_pcb (version 20221018) (generator pcbnew)
  (general (thickness 1.6))
  (paper "A4")
  (title_block (title "Blinky"))
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "VCC")
  (net 3 "LED_A")
  (net 4 "OUT")

  (gr_rect (start 100 80) (end 140 110) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))
  (gr_circle (center 103.5 83.5) (end 105 83.5) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))
  (gr_circle (center 136.5 83.5) (end 138 83.5) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))
  (gr_text "BLINKY v1" (at 120 107) (layer "F.SilkS") (effects (font (size 1.5 1.5) (thickness 0.2))))

  (footprint "Connector:PinHeader_1x02" (layer "F.Cu") (at 106 95 90)
    (property "Reference" "J1" (at 0 -3 90) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "PWR" (at 0 5 90) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
    (fp_rect (start -1.27 -1.27) (end 1.27 3.81) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))
    (pad "1" thru_hole rect (at 0 0 90) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask") (net 2 "VCC"))
    (pad "2" thru_hole oval (at 0 2.54 90) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask") (net 1 "GND"))
  )
  (footprint "Resistor_SMD:R_0805" (layer "F.Cu") (at 116 90)
    (property "Reference" "R1" (at 0 -1.65) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "4.7k" (at 0 1.65) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
    (fp_line (start -0.23 -0.74) (end 0.23 -0.74) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (fp_line (start -0.23 0.74) (end 0.23 0.74) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (pad "1" smd roundrect (at -0.95 0) (size 1 1.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 2 "VCC"))
    (pad "2" smd roundrect (at 0.95 0) (size 1 1.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 4 "OUT"))
  )
  (footprint "Capacitor_SMD:C_0805" (layer "F.Cu") (at 122 98 90)
    (property "Reference" "C1" (at 0 -1.7 90) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "100u" (at 0 1.7 90) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
    (fp_line (start -0.26 -0.74) (end 0.26 -0.74) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (fp_line (start -0.26 0.74) (end 0.26 0.74) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (pad "1" smd roundrect (at -0.95 0 90) (size 1 1.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 4 "OUT"))
    (pad "2" smd roundrect (at 0.95 0 90) (size 1 1.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 1 "GND"))
  )
  (footprint "Resistor_SMD:R_0805" (layer "F.Cu") (at 128 90)
    (property "Reference" "R2" (at 0 -1.65) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "330" (at 0 1.65) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
    (fp_line (start -0.23 -0.74) (end 0.23 -0.74) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (fp_line (start -0.23 0.74) (end 0.23 0.74) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (pad "1" smd roundrect (at -0.95 0) (size 1 1.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 4 "OUT"))
    (pad "2" smd roundrect (at 0.95 0) (size 1 1.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 3 "LED_A"))
  )
  (footprint "LED_THT:LED_D5.0mm" (layer "F.Cu") (at 133 97 90)
    (property "Reference" "D1" (at 1.27 -3.96 90) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "RED" (at 1.27 3.96 90) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
    (fp_arc (start -1.29 -1.54) (mid 1.27 -2.62) (end 3.83 -1.54) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (fp_arc (start 3.83 1.54) (mid 1.27 2.62) (end -1.29 1.54) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (pad "1" thru_hole rect (at 0 0 90) (size 1.8 1.8) (drill 0.9) (layers "*.Cu" "*.Mask") (net 1 "GND"))
    (pad "2" thru_hole circle (at 2.54 0 90) (size 1.8 1.8) (drill 0.9) (layers "*.Cu" "*.Mask") (net 3 "LED_A"))
  )

  (segment (start 106 95) (end 112 90) (width 0.4) (layer "F.Cu") (net 2))
  (segment (start 112 90) (end 115.05 90) (width 0.4) (layer "F.Cu") (net 2))
  (segment (start 116.95 90) (end 127.05 90) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 122 97.05) (end 122 90) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 128.95 90) (end 133 90) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 133 90) (end 133 94.46) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 122 98.95) (end 122 103) (width 0.4) (layer "F.Cu") (net 1))
  (via (at 122 103) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 106 97.54) (end 110 103) (width 0.4) (layer "B.Cu") (net 1))
  (segment (start 110 103) (end 133 103) (width 0.4) (layer "B.Cu") (net 1))
  (segment (start 133 103) (end 133 97) (width 0.4) (layer "B.Cu") (net 1))
  (zone (net 1) (net_name "GND") (layer "B.Cu") (hatch edge 0.5)
    (connect_pads (clearance 0.5)) (min_thickness 0.25)
    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
    (polygon (pts (xy 101 81) (xy 139 81) (xy 139 109) (xy 101 109)))
  )
)
`

const sch = `(kicad_sch (version 20230121) (generator eeschema)
  (paper "A5")
  (title_block (title "Blinky"))
  (lib_symbols
    (symbol "Device:R" (pin_numbers hide) (in_bom yes) (on_board yes)
      (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27))))
      (symbol "R_0_1"
        (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none)))
      )
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      )
    )
    (symbol "Device:C" (pin_numbers hide) (in_bom yes) (on_board yes)
      (symbol "C_0_1"
        (polyline (pts (xy -2.032 -0.762) (xy 2.032 -0.762)) (stroke (width 0.508) (type default)) (fill (type none)))
        (polyline (pts (xy -2.032 0.762) (xy 2.032 0.762)) (stroke (width 0.508) (type default)) (fill (type none)))
      )
      (symbol "C_1_1"
        (pin passive line (at 0 3.81 270) (length 3.048) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -3.81 90) (length 3.048) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      )
    )
    (symbol "Device:LED" (pin_numbers hide) (in_bom yes) (on_board yes)
      (symbol "LED_0_1"
        (polyline (pts (xy -1.27 -1.27) (xy -1.27 1.27)) (stroke (width 0.254) (type default)) (fill (type none)))
        (polyline (pts (xy 1.27 -1.27) (xy 1.27 1.27) (xy -1.27 0) (xy 1.27 -1.27)) (stroke (width 0.254) (type default)) (fill (type none)))
        (polyline (pts (xy -3.048 -0.762) (xy -4.572 -2.286) (xy -3.81 -2.286) (xy -4.572 -2.286) (xy -4.572 -1.524)) (stroke (width 0) (type default)) (fill (type none)))
      )
      (symbol "LED_1_1"
        (pin passive line (at -3.81 0 0) (length 2.54) (name "K" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 3.81 0 180) (length 2.54) (name "A" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      )
    )
    (symbol "power:GND" (power) (pin_names (offset 0)) (in_bom yes) (on_board yes)
      (symbol "GND_0_1"
        (polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none)))
      )
      (symbol "GND_1_1"
        (pin power_in line (at 0 0 270) (length 0) hide (name "GND" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
      )
    )
  )

  (junction (at 76.2 50.8) (diameter 0) (color 0 0 0 0))

  (wire (pts (xy 50.8 50.8) (xy 59.69 50.8)))
  (wire (pts (xy 67.31 50.8) (xy 88.9 50.8)))
  (wire (pts (xy 76.2 50.8) (xy 76.2 57.15)))
  (wire (pts (xy 76.2 64.77) (xy 76.2 71.12)))
  (wire (pts (xy 96.52 50.8) (xy 102.87 50.8)))
  (wire (pts (xy 110.49 50.8) (xy 116.84 50.8) (xy 116.84 71.12)))

  (global_label "VCC" (shape input) (at 50.8 50.8 180) (effects (font (size 1.27 1.27)) (justify right)))
  (label "OUT" (at 78.74 50.8 0) (effects (font (size 1.27 1.27)) (justify left bottom)))
  (text "RC filter feeding an LED: see hardware/sim/rc-filter.cir" (at 50.8 81.28 0) (effects (font (size 1.27 1.27)) (justify left bottom)))

  (symbol (lib_id "Device:R") (at 63.5 50.8 90) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "R1" (at 63.5 45.72 90) (effects (font (size 1.27 1.27))))
    (property "Value" "4.7k" (at 63.5 47.752 90) (effects (font (size 1.27 1.27))))
  )
  (symbol (lib_id "Device:C") (at 76.2 60.96 0) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "C1" (at 79.756 59.69 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Value" "100u" (at 79.756 62.23 0) (effects (font (size 1.27 1.27)) (justify left)))
  )
  (symbol (lib_id "Device:R") (at 92.71 50.8 90) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "R2" (at 92.71 45.72 90) (effects (font (size 1.27 1.27))))
    (property "Value" "330" (at 92.71 47.752 90) (effects (font (size 1.27 1.27))))
  )
  (symbol (lib_id "Device:LED") (at 106.68 50.8 180) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "D1" (at 106.68 44.45 0) (effects (font (size 1.27 1.27))))
    (property "Value" "RED" (at 106.68 46.99 0) (effects (font (size 1.27 1.27))))
  )
  (symbol (lib_id "power:GND") (at 76.2 71.12 0) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "#PWR01" (at 76.2 77.47 0) (effects (font (size 1.27 1.27)) hide))
    (property "Value" "GND" (at 76.2 75.184 0) (effects (font (size 1.27 1.27))))
  )
  (symbol (lib_id "power:GND") (at 116.84 71.12 0) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "#PWR02" (at 116.84 77.47 0) (effects (font (size 1.27 1.27)) hide))
    (property "Value" "GND" (at 116.84 75.184 0) (effects (font (size 1.27 1.27))))
  )
)
`

const gerber = `G04 Blinky top copper (F.Cu), generated for the Astra demo*
%FSLAX46Y46*%
%MOMM*%
%LPD*%
%ADD10C,0.400000*%
%ADD11C,0.250000*%
%ADD12R,1.700000X1.700000*%
%ADD13O,1.700000X1.700000*%
%ADD14R,1.000000X1.450000*%
%ADD15R,1.800000X1.800000*%
%ADD16C,1.800000*%
%ADD17C,0.800000*%
D12*
X106000000Y-95000000D03*
D13*
X108540000Y-95000000D03*
D14*
X115050000Y-90000000D03*
X116950000Y-90000000D03*
X127050000Y-90000000D03*
X128950000Y-90000000D03*
D15*
X133000000Y-97000000D03*
D16*
X133000000Y-94460000D03*
D17*
X122000000Y-103000000D03*
D10*
X106000000Y-95000000D02*
X112000000Y-90000000D01*
X115050000Y-90000000D01*
D11*
X116950000Y-90000000D02*
X127050000Y-90000000D01*
X128950000Y-90000000D02*
X133000000Y-90000000D01*
X133000000Y-94460000D01*
X122000000Y-97050000D02*
X122000000Y-90000000D01*
D10*
X122000000Y-98950000D02*
X122000000Y-103000000D01*
G04 Mounting-hole keepout ring, as an arc*
G75*
D11*
X105000000Y-83500000D02*
G02*
X105000000Y-83500000I-1500000J0D01*
G01*
G36*
X120500000Y-99000000D02*
X123500000Y-99000000D01*
X123500000Y-97000000D01*
X120500000Y-97000000D01*
X120500000Y-99000000D01*
G37*
M02*
`

const rcFilter = `RC low-pass filter driving an LED through R2
* A 5 V square wave at 2 Hz into a 4.7k / 100u filter (tau = 0.47 s).
V1 in 0 PULSE(0 5 0 1m 1m 250m 500m)
R1 in out 4.7k
C1 out 0 100u
R2 out led 330
D1 led 0 LEDRED
.model LEDRED D(IS=1e-20 N=1.8)
.tran 1m 3
.end
`

const rlc = `Series RLC: a damped ring after a step
V1 in 0 PULSE(0 1 1u 10n 10n 1 2)
R1 in a 10
L1 a out 100u
C1 out 0 100n
.tran 0.1u 300u
.end
`

const clipper = `Diode clipper on a 1 kHz sine
V1 in 0 SIN(0 5 1k)
R1 in out 1k
D1 out 0 D1N4148
D2 0 out D1N4148
.model D1N4148 D(IS=2.52n N=1.752)
.tran 2u 3m
.end
`

const parts = `part,qty,unit price,supplier,in stock
R1 10k 0603,200,0.004,Yageo,TRUE
C1 100n 0603,150,0.012,Murata,TRUE
"U1 555 timer, SOIC-8",25,0.38,Texas Instruments,TRUE
D1 red LED 0805,40,0.06,Kingbright,FALSE
J1 USB-C receptacle,25,0.52,GCT,TRUE
`

const handoff = [
  'From: Rin Tanaka <rin@example.com>',
  'To: Sam Okafor <sam@example.com>',
  'Cc: Mei Lin <mei@example.com>',
  'Subject: Blinky rev B: ready for fab',
  'Date: Mon, 16 Mar 2026 09:30:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="astra-sample"',
  '',
  '--astra-sample',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hi Sam,',
  '',
  'Rev B passes DRC and the drop test. The parts list is in documents/parts.csv.',
  'Can you send the Gerbers to the fab on Thursday?',
  '',
  'Rin',
  '--astra-sample',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hi Sam,</p>',
  '<p>Rev B passes <b>DRC</b> and the drop test. The parts list is in <code>documents/parts.csv</code>.</p>',
  '<ul><li>Board: 40 × 30 mm, two copper layers</li><li>Quantity: 25</li></ul>',
  '<p>Can you send the Gerbers to the fab on <a href="https://example.com/fab">Thursday</a>?</p>',
  '<p>Rin</p>',
  '--astra-sample--',
  '',
].join('\r\n')

/** A front panel as an ASCII DXF: outline with rounded corners, cutouts, a hole block placed four times. */
function panelDxf(): string {
  const out: (string | number)[] = []
  const add = (...pairs: (string | number)[]) => out.push(...pairs)
  const k = Math.tan(Math.PI / 8) // the bulge of a quarter-circle corner
  add(0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1015', 9, '$INSUNITS', 70, 4, 0, 'ENDSEC')
  add(0, 'SECTION', 2, 'BLOCKS')
  add(0, 'BLOCK', 8, '0', 2, 'MOUNT_HOLE', 70, 0, 10, 0, 20, 0)
  add(0, 'CIRCLE', 8, '0', 10, 0, 20, 0, 40, 1.6)
  add(0, 'LINE', 8, '0', 10, -2.6, 20, 0, 11, 2.6, 21, 0)
  add(0, 'LINE', 8, '0', 10, 0, 20, -2.6, 11, 0, 21, 2.6)
  add(0, 'ENDBLK', 8, '0')
  add(0, 'ENDSEC')
  add(0, 'SECTION', 2, 'ENTITIES')
  // 80 × 50 mm outline, 4 mm corner radius.
  const outline: [number, number, number][] = [
    [4, 0, 0],
    [76, 0, k],
    [80, 4, 0],
    [80, 46, k],
    [76, 50, 0],
    [4, 50, k],
    [0, 46, 0],
    [0, 4, k],
  ]
  add(0, 'LWPOLYLINE', 8, 'OUTLINE', 90, outline.length, 70, 1)
  for (const [x, y, bulge] of outline) add(10, x, 20, y, 42, bulge)
  for (const [x, y] of [
    [5, 5],
    [75, 5],
    [75, 45],
    [5, 45],
  ] as const) {
    add(0, 'INSERT', 8, 'HOLES', 2, 'MOUNT_HOLE', 10, x, 20, y)
  }
  // Display window, potentiometer shaft, LED lens and a slotted vent.
  add(
    0,
    'LWPOLYLINE',
    8,
    'CUTOUTS',
    90,
    4,
    70,
    1,
    10,
    14,
    20,
    28,
    10,
    46,
    20,
    28,
    10,
    46,
    20,
    40,
    10,
    14,
    20,
    40,
  )
  add(0, 'CIRCLE', 8, 'CUTOUTS', 10, 62, 20, 34, 40, 3.5)
  add(0, 'ARC', 8, 'ENGRAVE', 10, 62, 20, 34, 40, 6.5, 50, -45, 51, 225)
  add(0, 'ELLIPSE', 8, 'CUTOUTS', 10, 22, 20, 14, 11, 3, 21, 0, 40, 0.6, 41, 0, 42, 2 * Math.PI)
  for (const x of [40, 46, 52, 58, 64]) {
    add(0, 'LWPOLYLINE', 8, 'CUTOUTS', 90, 4, 70, 1)
    add(10, x, 20, 10, 42, 1, 10, x + 2, 20, 10, 42, 0, 10, x + 2, 20, 18, 42, 1, 10, x, 20, 18, 42, 0)
  }
  add(0, 'TEXT', 8, 'ENGRAVE', 10, 14, 20, 42.5, 40, 2.5, 1, 'ASTRA BLINKY')
  add(0, 'TEXT', 8, 'ENGRAVE', 10, 17.5, 20, 8, 40, 2, 1, 'POWER')
  add(0, 'TEXT', 8, 'ENGRAVE', 10, 58.5, 20, 23, 40, 2, 1, 'LEVEL')
  add(0, 'MTEXT', 8, 'NOTES', 10, 0, 20, -6, 40, 2, 1, '{\\fArial;1.5 mm aluminium}\\Pbreak all edges')
  add(0, 'ENDSEC', 0, 'EOF')
  return `${out.join('\n')}\n`
}

const edif = `(edif counter2
  (edifVersion 2 0 0)
  (edifLevel 0)
  (keywordMap (keywordLevel 0))
  (status (written (timeStamp 2026 1 1 0 0 0) (program "astra-demo")))
  (library prims
    (edifLevel 0)
    (technology (numberDefinition))
    (cell INV (cellType GENERIC)
      (view netlist (viewType NETLIST)
        (interface (port I (direction INPUT)) (port O (direction OUTPUT)))))
    (cell XOR2 (cellType GENERIC)
      (view netlist (viewType NETLIST)
        (interface (port I0 (direction INPUT)) (port I1 (direction INPUT)) (port O (direction OUTPUT)))))
    (cell FDC (cellType GENERIC)
      (view netlist (viewType NETLIST)
        (interface
          (port D (direction INPUT))
          (port C (direction INPUT))
          (port CLR (direction INPUT))
          (port Q (direction OUTPUT))))))
  (library work
    (edifLevel 0)
    (technology (numberDefinition))
    (cell counter2 (cellType GENERIC)
      (view netlist (viewType NETLIST)
        (interface
          (port clk (direction INPUT))
          (port rst (direction INPUT))
          (port (array (rename q "q[1:0]") 2) (direction OUTPUT)))
        (contents
          (instance u_inv (viewRef netlist (cellRef INV (libraryRef prims))))
          (instance u_xor (viewRef netlist (cellRef XOR2 (libraryRef prims))))
          (instance (rename ff_0 "ff[0]") (viewRef netlist (cellRef FDC (libraryRef prims))))
          (instance (rename ff_1 "ff[1]") (viewRef netlist (cellRef FDC (libraryRef prims))))
          (net clk (joined (portRef clk) (portRef C (instanceRef ff_0)) (portRef C (instanceRef ff_1))))
          (net rst (joined (portRef rst) (portRef CLR (instanceRef ff_0)) (portRef CLR (instanceRef ff_1))))
          (net d0 (joined (portRef O (instanceRef u_inv)) (portRef D (instanceRef ff_0))))
          (net d1 (joined (portRef O (instanceRef u_xor)) (portRef D (instanceRef ff_1))))
          (net (rename q_0 "q[0]") (joined
            (portRef Q (instanceRef ff_0))
            (portRef I (instanceRef u_inv))
            (portRef I0 (instanceRef u_xor))
            (portRef (member q 0))))
          (net (rename q_1 "q[1]") (joined
            (portRef Q (instanceRef ff_1))
            (portRef I1 (instanceRef u_xor))
            (portRef (member q 1))))))))
  (design counter2 (cellRef counter2 (libraryRef work))))
`

const netlistXml = `<?xml version="1.0" encoding="utf-8"?>
<export version="E">
  <design>
    <source>hardware/pcb/blinky.kicad_sch</source>
    <tool>Eeschema</tool>
  </design>
  <components>
    <comp ref="J1"><value>PWR</value><footprint>Connector:PinHeader_1x02</footprint><libsource lib="Connector" part="Conn_01x02"/></comp>
    <comp ref="R1"><value>4.7k</value><footprint>Resistor_SMD:R_0805</footprint><libsource lib="Device" part="R"/></comp>
    <comp ref="C1"><value>100u</value><footprint>Capacitor_SMD:C_0805</footprint><libsource lib="Device" part="C"/></comp>
    <comp ref="R2"><value>330</value><footprint>Resistor_SMD:R_0805</footprint><libsource lib="Device" part="R"/></comp>
    <comp ref="D1"><value>RED</value><footprint>LED_THT:LED_D5.0mm</footprint><libsource lib="Device" part="LED"/></comp>
  </components>
  <libparts>
    <libpart lib="Connector" part="Conn_01x02"><pins><pin num="1" name="Pin_1" type="passive"/><pin num="2" name="Pin_2" type="passive"/></pins></libpart>
    <libpart lib="Device" part="R"><pins><pin num="1" name="" type="passive"/><pin num="2" name="" type="passive"/></pins></libpart>
    <libpart lib="Device" part="C"><pins><pin num="1" name="" type="passive"/><pin num="2" name="" type="passive"/></pins></libpart>
    <libpart lib="Device" part="LED"><pins><pin num="1" name="K" type="passive"/><pin num="2" name="A" type="passive"/></pins></libpart>
  </libparts>
  <libraries>
    <library logical="Connector"/>
    <library logical="Device"/>
  </libraries>
  <nets>
    <net code="1" name="VCC"><node ref="J1" pin="1" pintype="passive"/><node ref="R1" pin="1" pintype="passive"/></net>
    <net code="2" name="OUT"><node ref="R1" pin="2" pintype="passive"/><node ref="C1" pin="1" pintype="passive"/><node ref="R2" pin="1" pintype="passive"/></net>
    <net code="3" name="LED_A"><node ref="R2" pin="2" pintype="passive"/><node ref="D1" pin="2" pintype="passive"/></net>
    <net code="4" name="GND"><node ref="J1" pin="2" pintype="passive"/><node ref="C1" pin="2" pintype="passive"/><node ref="D1" pin="1" pintype="passive"/></net>
  </nets>
</export>
`

/** Ordinary XML (not a netlist): the preview shows its structure. */
const bomXml = `<?xml version="1.0" encoding="UTF-8"?>
<bom project="blinky" revision="A">
  <meta>
    <title>Blinky bill of materials</title>
    <currency>USD</currency>
  </meta>
  <group name="Passives">
    <item ref="R1" quantity="1">
      <value>4.7k</value>
      <footprint>R_0603_1608Metric</footprint>
      <supplier name="Example Parts" sku="RES-0603-4K7" price="0.01"/>
    </item>
    <item ref="R2" quantity="1">
      <value>330</value>
      <footprint>R_0603_1608Metric</footprint>
      <supplier name="Example Parts" sku="RES-0603-330R" price="0.01"/>
    </item>
    <item ref="C1" quantity="1">
      <value>100u</value>
      <footprint>CP_Elec_6.3x5.4</footprint>
      <supplier name="Example Parts" sku="CAP-EL-100U" price="0.12"/>
    </item>
  </group>
  <group name="Indicators and connectors">
    <item ref="D1" quantity="1">
      <value>RED</value>
      <footprint>LED_0603_1608Metric</footprint>
      <supplier name="Example Parts" sku="LED-0603-RED" price="0.04"/>
    </item>
    <item ref="J1" quantity="1">
      <value>PWR</value>
      <footprint>PinHeader_1x02_P2.54mm</footprint>
      <supplier name="Example Parts" sku="HDR-1X02" price="0.06"/>
    </item>
  </group>
</bom>
`

/**
 * Office documents, a book, a PDF and a mail message for the demo. They are real files built into the app
 * and fetched the first time one is opened, so the demo doesn't download them up front.
 */
const documents = import.meta.glob<string>('./docs/samples/*', {
  query: '?url',
  import: 'default',
  eager: true,
})

export type SampleFile = string | (() => Promise<Uint8Array>)

let cache: Record<string, SampleFile> | null = null

/** The sample files, keyed by path (generated once). */
export function sampleFiles(): Record<string, SampleFile> {
  cache ??= {
    ...genomicsSampleFiles(),
    ...proseSampleFiles(),
    'hardware/README.md':
      '# Hardware\n\nSample CAD and EDA files. They open drawn: orbit a part and run a drop test, toggle the layers of a board or a drawing, trace a net through a netlist, or simulate a circuit. **CODE** in the status bar shows the text; other XML opens as code, with its structure under **PREVIEW**.\n',
    'hardware/cad/mounting-bracket.stl': bracketStl(),
    'hardware/cad/knob.obj': knobObj(),
    'hardware/cad/front-panel.dxf': panelDxf(),
    'hardware/pcb/blinky.kicad_pcb': pcb,
    'hardware/pcb/blinky.kicad_sch': sch,
    'hardware/pcb/gerber/blinky-F_Cu.gtl': gerber,
    'hardware/sim/rc-filter.cir': rcFilter,
    'hardware/sim/rlc-step.cir': rlc,
    'hardware/sim/diode-clipper.cir': clipper,
    'hardware/netlist/counter.edf': edif,
    'hardware/netlist/blinky.xml': netlistXml,
    'hardware/pcb/bom.xml': bomXml,
    'documents/README.md':
      '# Documents\n\nSample office files. Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) can be edited in place: click a paragraph, a cell or a line of a slide. PDFs can be searched and their pages reordered. The older formats (.doc, .xls, .ppt), books and mail open read-only.\n',
    'notebooks/convergence.ipynb': convergenceNotebook(),
    'documents/parts.csv': parts,
    'documents/handoff.eml': handoff,
  }
  for (const [path, url] of Object.entries(documents)) {
    const name = path.slice(path.lastIndexOf('/') + 1)
    cache[`documents/${name}`] = async () => {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`The sample ${name} couldn't be loaded (${response.status}).`)
      return new Uint8Array(await response.arrayBuffer())
    }
  }
  return cache
}

let binaryCache: Record<string, Uint8Array> | null = null

/** The sample files that are binary, by path (see `sampleFiles`). */
export function sampleBinaryFiles(): Record<string, Uint8Array> {
  binaryCache ??= {
    'hardware/cad/rocket.stl': rocketStl(),
    ...genomicsSampleBinaryFiles(),
    ...proseSampleBinaryFiles(),
  }
  return binaryCache
}
