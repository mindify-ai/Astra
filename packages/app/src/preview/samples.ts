/**
 * Sample CAD and EDA files for the web demo's editor, so the previews have something to show without a
 * desktop checkout: a bracket (STL), a knob (OBJ), a small LED-blinker board (KiCad PCB, schematic and a
 * Gerber copper layer) and three SPICE netlists.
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
    'hardware/README.md':
      '# Hardware\n\nSample CAD and EDA files. Open one and switch the editor to **PREVIEW** to see it drawn, run a drop test on a part, or simulate a circuit.\n',
    'hardware/cad/mounting-bracket.stl': bracketStl(),
    'hardware/cad/knob.obj': knobObj(),
    'hardware/pcb/blinky.kicad_pcb': pcb,
    'hardware/pcb/blinky.kicad_sch': sch,
    'hardware/pcb/gerber/blinky-F_Cu.gtl': gerber,
    'hardware/sim/rc-filter.cir': rcFilter,
    'hardware/sim/rlc-step.cir': rlc,
    'hardware/sim/diode-clipper.cir': clipper,
    'documents/README.md':
      '# Documents\n\nSample office files. Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) can be edited in place: click a paragraph, a cell or a line of a slide. PDFs can be searched and their pages reordered. The older formats (.doc, .xls, .ppt), books and mail open read-only.\n',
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
