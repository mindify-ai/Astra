import { demoSeed, MockClient } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import { niceTicks } from '../src/preview/CircuitView'
import { previewKind, previewLabel } from '../src/preview/formats'
import { arcThrough } from '../src/preview/geom2d'
import { parseGerber } from '../src/preview/gerber'
import { parsePcb, parseSchematic } from '../src/preview/kicad'
import { meshStats, parseObj, parseStl } from '../src/preview/mesh'
import { createDrop } from '../src/preview/physics'
import { sampleFiles } from '../src/preview/samples'
import { parseSExpr } from '../src/preview/sexpr'
import { engineering, parseNetlist, simulate, spiceNumber, waveAt } from '../src/preview/spice'

const samples = sampleFiles()
const sample = (path: string) => {
  const text = samples[path]
  if (typeof text !== 'string') throw new Error(`no text sample ${path}`)
  return text
}
const signal = (r: ReturnType<typeof simulate>, name: string) => {
  const s = r.signals.find((x) => x.name === name)
  if (!s) throw new Error(`no signal ${name}`)
  return s.values
}

describe('preview formats', () => {
  it('recognises CAD and EDA files by extension', () => {
    expect(previewKind('hardware/part.STL')).toBe('mesh')
    expect(previewKind('a/b/knob.obj')).toBe('mesh')
    expect(previewKind('board.kicad_pcb')).toBe('pcb')
    expect(previewKind('board.kicad_sch')).toBe('schematic')
    expect(previewKind('out/board-F_Cu.gtl')).toBe('gerber')
    expect(previewKind('filter.cir')).toBe('spice')
    expect(previewKind('src/main.ts')).toBeNull()
    expect(previewKind('Makefile')).toBeNull()
    expect(previewLabel('part.stl')).toBe('CAD · STL')
    expect(previewLabel('board.kicad_pcb')).toBe('EDA · KICAD PCB')
  })
})

describe('S-expressions', () => {
  it('parses lists, atoms and quoted strings with escapes', () => {
    expect(parseSExpr('(a 1.5 "two words" (b "q\\"uote") c)')).toEqual([
      'a',
      '1.5',
      'two words',
      ['b', 'q"uote'],
      'c',
    ])
  })
  it('rejects unbalanced input', () => {
    expect(() => parseSExpr('(a (b)')).toThrow(/Unbalanced/)
    expect(() => parseSExpr('(a))')).toThrow(/Unbalanced/)
  })
})

describe('CAD meshes', () => {
  it('measures the sample bracket: a closed solid of the designed volume', () => {
    const mesh = parseStl(sample('hardware/cad/mounting-bracket.stl'))
    const stats = meshStats(mesh)
    expect(mesh.name).toBe('mounting_bracket')
    expect(stats.closed).toBe(true)
    expect(stats.size.map((v) => Math.round(v))).toEqual([40, 30, 25])
    // The L profile (base 40×4, upright 4×21, gusset 12×12/2) extruded 30 mm.
    expect(stats.volume).toBeCloseTo((160 + 84 + 72) * 30, 1)
    // The centre of mass sits low and toward the upright, inside the bounding box.
    expect(stats.centroid[0]).toBeLessThan(20)
    expect(stats.centroid[2]).toBeLessThan(12.5)
    expect(stats.centroid[1]).toBeCloseTo(15, 3)
  })

  it('reads an OBJ with polygons and reports a unit cube', () => {
    const cube = [
      'v 0 0 0',
      'v 1 0 0',
      'v 1 1 0',
      'v 0 1 0',
      'v 0 0 1',
      'v 1 0 1',
      'v 1 1 1',
      'v 0 1 1',
      'f 1 4 3 2',
      'f 5 6 7 8',
      'f 1 2 6 5',
      'f 2 3 7 6',
      'f 3 4 8 7',
      'f 4 1 5 8',
    ].join('\n')
    const mesh = parseObj(cube)
    const stats = meshStats(mesh)
    expect(mesh.triangles).toBe(12)
    expect(stats.closed).toBe(true)
    expect(stats.volume).toBeCloseTo(1, 6)
    expect(stats.area).toBeCloseTo(6, 6)
    expect(stats.centroid).toEqual([0.5, 0.5, 0.5])
  })

  it('reads the sample knob as a watertight solid', () => {
    const stats = meshStats(parseObj(sample('hardware/cad/knob.obj')))
    expect(stats.closed).toBe(true)
    expect(stats.size[1]).toBeCloseTo(14, 3)
    expect(stats.volume).toBeGreaterThan(3000)
  })

  it('explains that binary STL is not supported', () => {
    expect(() => parseStl('\u0000\u0001binary')).toThrow(/ASCII STL/)
  })
})

describe('drop test physics', () => {
  it('drops the bracket under gravity until it rests on the floor', () => {
    const mesh = parseStl(sample('hardware/cad/mounting-bracket.stl'))
    const stats = meshStats(mesh)
    const sim = createDrop(mesh, stats, {
      heightMm: 100,
      tiltDeg: 20,
      density: 1.24,
      restitution: 0.3,
      friction: 0.5,
    })
    // 9480 mm³ of PLA.
    expect(sim.massG).toBeCloseTo(9.48 * 1.24, 2)
    const start = sim.state()
    expect(start.heightMm).toBeGreaterThan(100)
    expect(start.settled).toBe(false)

    // Free fall first: after 0.1 s the part has dropped about g·t²/2 = 49 mm.
    let state = start
    for (let i = 0; i < 6; i++) state = sim.step(1 / 60)
    expect(start.heightMm - state.heightMm).toBeGreaterThan(40)
    expect(start.heightMm - state.heightMm).toBeLessThan(60)
    expect(state.speed).toBeGreaterThan(0.8)

    for (let i = 0; i < 60 * 15 && !state.settled; i++) state = sim.step(1 / 60)
    expect(state.settled).toBe(true)
    expect(state.impacts).toBeGreaterThan(0)
    // Falling 100 mm reaches √(2gh) ≈ 1.4 m/s.
    expect(state.peakImpact).toBeGreaterThan(1)
    expect(state.peakImpact).toBeLessThan(2)
    // At rest the centre of mass is above the floor and within the part's own size of it.
    expect(state.heightMm).toBeGreaterThan(1)
    expect(state.heightMm).toBeLessThan(30)
    expect(state.speed).toBeLessThan(0.05)
  })
})

describe('KiCad board', () => {
  const pcb = parsePcb(sample('hardware/pcb/blinky.kicad_pcb'))

  it('reads the outline, footprints, pads, tracks and vias', () => {
    expect(pcb.outline).toEqual({ width: 40, height: 30 })
    expect(pcb.copperLayers).toBe(2)
    expect(pcb.nets).toBe(4)
    expect(pcb.footprints.map((f) => f.ref)).toEqual(['J1', 'R1', 'C1', 'R2', 'D1'])
    expect(pcb.pads).toHaveLength(10)
    expect(pcb.tracks).toBe(10)
    expect(pcb.vias).toEqual([{ x: 122, y: 103, size: 0.8, drill: 0.4 }])
    expect(pcb.zones).toHaveLength(1)
    expect(pcb.zones[0]?.group).toBe('back')
  })

  it('places pads through the footprint rotation', () => {
    // J1 is at (106, 95) rotated 90°: its second pin, 2.54 mm down the header, lands up-screen… on KiCad's
    // Y-down sheet a 90° turn carries +Y to +X.
    const j1 = pcb.pads.filter((p) => p.net === 'VCC' || p.net === 'GND').slice(0, 2)
    expect(j1[0]).toMatchObject({ x: 106, y: 95, number: '1', net: 'VCC' })
    expect(j1[1]?.x).toBeCloseTo(108.54, 6)
    expect(j1[1]?.y).toBeCloseTo(95, 6)
    // Through-hole pads sit on both copper sides; SMD pads on one.
    expect(j1[0]?.groups.sort()).toEqual(['back', 'front'])
    expect(pcb.pads.find((p) => p.number === '1' && p.net === 'VCC' && p.drill === null)?.groups).toEqual([
      'front',
    ])
  })

  it('leaves fabrication layers out and keeps silkscreen text', () => {
    expect(pcb.texts.map((t) => t.text)).toEqual(expect.arrayContaining(['BLINKY v1', 'R1', 'D1']))
    expect(pcb.texts.some((t) => t.text === '4.7k')).toBe(false)
  })

  it('rejects files that are not boards', () => {
    expect(() => parsePcb('(kicad_sch)')).toThrow(/Not a KiCad board/)
  })
})

describe('KiCad schematic', () => {
  const sch = parseSchematic(sample('hardware/pcb/blinky.kicad_sch'))

  it('reads components, wires, junctions and labels', () => {
    expect(sch.title).toBe('Blinky')
    expect(sch.symbols.filter((s) => !s.ref.startsWith('#')).map((s) => `${s.ref}=${s.value}`)).toEqual([
      'R1=4.7k',
      'C1=100u',
      'R2=330',
      'D1=RED',
    ])
    expect(sch.shapes.filter((s) => s.role === 'wire')).toHaveLength(6)
    expect(sch.junctions).toEqual([{ x: 76.2, y: 50.8 }])
    expect(sch.texts.filter((t) => t.role === 'label').map((t) => t.text)).toEqual(['OUT'])
    // Power-symbol references (#PWR01) are hidden; their values (GND) show.
    expect(sch.texts.some((t) => t.text.startsWith('#PWR'))).toBe(false)
    expect(sch.texts.filter((t) => t.text === 'GND')).toHaveLength(2)
  })

  it('transforms library pins onto the wires they connect to', () => {
    // R1 sits at (63.5, 50.8) turned 90°, so its pins end where the wires start: x = 59.69 and 67.31.
    const pinEnds = sch.shapes.filter((s) => s.role === 'pin').flatMap((s) => s.points)
    const near = (x: number, y: number) =>
      pinEnds.some((p) => Math.abs(p.x - x) < 1e-6 && Math.abs(p.y - y) < 1e-6)
    expect(near(59.69, 50.8)).toBe(true)
    expect(near(67.31, 50.8)).toBe(true)
    // C1 hangs below the OUT node.
    expect(near(76.2, 57.15)).toBe(true)
    expect(near(76.2, 64.77)).toBe(true)
  })
})

describe('Gerber', () => {
  it('reads format, apertures, traces, flashes, arcs and regions', () => {
    const g = parseGerber(sample('hardware/pcb/gerber/blinky-F_Cu.gtl'))
    expect(g.units).toBe('mm')
    const flashes = g.items.filter((i) => i.kind === 'flash')
    const strokes = g.items.filter((i) => i.kind === 'stroke')
    const regions = g.items.filter((i) => i.kind === 'region')
    expect(flashes).toHaveLength(9)
    expect(regions).toHaveLength(1)
    // 4.6 format: X106000000 is 106 mm; Gerber's Y up becomes the view's Y down.
    expect(flashes[0]).toMatchObject({ x: 106, y: 95, aperture: { shape: 'rect', w: 1.7, h: 1.7 } })
    // The first trace is one polyline through three points.
    expect(strokes[0]?.kind === 'stroke' && strokes[0].points).toEqual([
      { x: 106, y: 95 },
      { x: 112, y: 90 },
      { x: 115.05, y: 90 },
    ])
    // The full-circle arc around the mounting hole stays 1.5 mm from its centre.
    const ring = strokes.find((s) => s.kind === 'stroke' && s.points.length > 20)
    expect(
      ring?.kind === 'stroke' &&
        ring.points.every((p) => Math.abs(Math.hypot(p.x - 103.5, p.y - 83.5) - 1.5) < 1e-6),
    ).toBe(true)
    expect(g.skipped).toEqual([])
  })

  it('converts inches and omitted coordinates', () => {
    const g = parseGerber('%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.01*%\nD10*\nX10000Y0D02*\nY10000D01*\nM02*\n')
    const s = g.items[0]
    expect(s?.kind === 'stroke' && s.points).toEqual([
      { x: 25.4, y: -0 },
      { x: 25.4, y: -25.4 },
    ])
  })

  it('rejects text that is not Gerber', () => {
    expect(() => parseGerber('hello world')).toThrow(/Not a Gerber/)
  })
})

describe('geometry', () => {
  it('sweeps an arc through its midpoint', () => {
    const pts = arcThrough({ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 })
    expect(pts.every((p) => Math.abs(Math.hypot(p.x, p.y) - 1) < 1e-9)).toBe(true)
    expect(pts.every((p) => p.y > -1e-9)).toBe(true)
  })
})

describe('SPICE numbers and sources', () => {
  it('reads engineering suffixes', () => {
    expect(spiceNumber('4.7k')).toBeCloseTo(4700)
    expect(spiceNumber('10MEG')).toBeCloseTo(1e7)
    expect(spiceNumber('1m')).toBeCloseTo(1e-3)
    expect(spiceNumber('100n')).toBeCloseTo(1e-7)
    expect(spiceNumber('2.2uF')).toBeCloseTo(2.2e-6)
    expect(spiceNumber('1e-3')).toBeCloseTo(1e-3)
    expect(() => spiceNumber('abc')).toThrow()
  })
  it('evaluates pulse and sine sources', () => {
    const pulse = parseNetlist('t\nV1 a 0 PULSE(0 5 1 1 1 2 10)\nR1 a 0 1k\n').elements[0]
    if (pulse?.kind !== 'V') throw new Error('expected a source')
    expect(waveAt(pulse.wave, 0.5)).toBe(0)
    expect(waveAt(pulse.wave, 1.5)).toBeCloseTo(2.5)
    expect(waveAt(pulse.wave, 3)).toBe(5)
    expect(waveAt(pulse.wave, 4.5)).toBeCloseTo(2.5)
    expect(waveAt(pulse.wave, 13)).toBe(5)
    expect(waveAt({ type: 'sin', vo: 1, va: 2, freq: 1, td: 0, theta: 0 }, 0.25)).toBeCloseTo(3)
  })
  it('formats values for people', () => {
    expect(engineering(4700, 'V')).toBe('4.70 kV')
    expect(engineering(0.0123, 'A')).toBe('12.3 mA')
    expect(engineering(1e-6, 's')).toBe('1.00 µs')
    expect(engineering(0, 'V')).toBe('0 V')
    expect(niceTicks(0, 5)).toEqual([0, 1, 2, 3, 4, 5])
  })
})

describe('circuit simulation', () => {
  it('solves a resistor divider operating point', () => {
    const r = simulate(parseNetlist('divider\nV1 in 0 DC 10\nR1 in out 1k\nR2 out gnd 3k\n.op\n'))
    const op = Object.fromEntries(r.op.map((o) => [o.name, o.value]))
    expect(op['V(in)']).toBeCloseTo(10, 6)
    expect(op['V(out)']).toBeCloseTo(7.5, 6)
    // SPICE convention: a source delivering power has negative current.
    expect(op['I(V1)']).toBeCloseTo(-10 / 4000, 9)
    expect(r.time).toBeNull()
  })

  it('charges an RC to the analytic curve', () => {
    const r = simulate(
      parseNetlist('rc\nV1 in 0 PULSE(0 1 0 1n 1n 1 2)\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m\n'),
    )
    const t = r.time as Float64Array
    const out = signal(r, 'V(out)')
    for (const probe of [0.5e-3, 1e-3, 2e-3, 4e-3]) {
      const i = t.findIndex((x) => x >= probe)
      expect(out[i]).toBeCloseTo(1 - Math.exp(-(t[i] as number) / 1e-3), 3)
    }
  })

  it('rings a series RLC at its damped natural frequency', () => {
    const r = simulate(parseNetlist(sample('hardware/sim/rlc-step.cir')))
    const t = r.time as Float64Array
    const out = signal(r, 'V(out)')
    // Underdamped (R = 10 Ω against 2√(L/C) ≈ 63 Ω): it overshoots, then settles at the 1 V step.
    const peak = Math.max(...out)
    expect(peak).toBeGreaterThan(1.4)
    expect(peak).toBeLessThan(1.8)
    expect(out[out.length - 1]).toBeCloseTo(1, 2)
    // First overshoot peaks half a damped period after the step: π / √(1/LC − (R/2L)²) ≈ 10.06 µs.
    const at = t[out.indexOf(peak)] as number
    expect(at - 1e-6).toBeGreaterThan(9.5e-6)
    expect(at - 1e-6).toBeLessThan(10.6e-6)
  })

  it('clips with diodes by Newton iteration', () => {
    const r = simulate(parseNetlist(sample('hardware/sim/diode-clipper.cir')))
    const out = signal(r, 'V(out)')
    const vin = signal(r, 'V(in)')
    expect(Math.max(...vin)).toBeCloseTo(5, 1)
    // A 1N4148 pair holds the output to about ±0.7 V.
    expect(Math.max(...out)).toBeGreaterThan(0.5)
    expect(Math.max(...out)).toBeLessThan(0.9)
    expect(Math.min(...out)).toBeLessThan(-0.5)
    expect(Math.min(...out)).toBeGreaterThan(-0.9)
  })

  it('simulates the sample RC filter and LED', () => {
    const net = parseNetlist(sample('hardware/sim/rc-filter.cir'))
    expect(net.nodes).toEqual(['in', 'out', 'led'])
    const r = simulate(net)
    expect(r.warnings).toEqual([])
    const led = signal(r, 'V(led)')
    // The LED never sees more than its forward voltage, and the filter never exceeds the supply.
    expect(Math.max(...led)).toBeLessThan(2.2)
    expect(Math.max(...signal(r, 'V(out)'))).toBeLessThan(5)
    expect(Math.max(...signal(r, 'V(in)'))).toBeCloseTo(5, 3)
  })

  it('reports circuits it cannot solve', () => {
    expect(() => simulate(parseNetlist('loop\nV1 a 0 1\nV2 a 0 2\n'))).toThrow(/no unique solution/)
    expect(() => parseNetlist('empty\n* nothing\n')).toThrow(/No circuit elements/)
    expect(parseNetlist('t\nR1 a 0 1k\nQ1 a b c npn\n.ac dec 10 1 1k\n').warnings).toEqual([
      'Q1: Q elements are not simulated',
      '.ac is not simulated',
    ])
  })
})

describe('previews in the editor', () => {
  function mount() {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    return render(<AstraApp client={client} platform="mac" history={{ memory: '/code' }} />)
  }
  async function open(user: ReturnType<typeof userEvent.setup>, ...path: string[]) {
    const tree = await screen.findByRole('tree', { name: 'Files' })
    for (const name of path) await user.click(await within(tree).findByText(name))
  }

  it('draws a KiCad board by default and switches to its code', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'pcb', 'blinky.kicad_pcb')

    const preview = await screen.findByRole('region', { name: 'Preview: EDA · KICAD PCB' })
    expect(within(preview).getByRole('img', { name: 'Board layout' })).toBeTruthy()
    expect(within(preview).getByText('40.0 mm × 30.0 mm')).toBeTruthy()
    // Layers the board uses are switchable; hiding one removes its drawing.
    expect(preview.querySelector('[data-layer="back"]')).not.toBeNull()
    await user.click(within(preview).getByRole('button', { name: 'BACK' }))
    expect(preview.querySelector('[data-layer="back"]')).toBeNull()
    expect(within(preview).queryByRole('button', { name: 'INNER' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'CODE' }))
    expect(await screen.findByLabelText('Contents of hardware/pcb/blinky.kicad_pcb')).toBeTruthy()
    expect(screen.queryByRole('region', { name: /^Preview/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'PREVIEW' }))
    expect(await screen.findByRole('region', { name: 'Preview: EDA · KICAD PCB' })).toBeTruthy()
  })

  it('simulates a SPICE netlist and tabulates its signals', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'sim', 'rlc-step.cir')

    const preview = await screen.findByRole('region', { name: 'Preview: EDA · SPICE NETLIST' })
    expect(await within(preview).findByText(/^SIMULATED · 3,\d{3} STEPS/)).toBeTruthy()
    expect(within(preview).getByRole('img', { name: 'Node voltages over time' })).toBeTruthy()
    expect(within(preview).getByRole('img', { name: 'Branch currents over time' })).toBeTruthy()
    const row = within(preview).getByRole('row', { name: /^V\(out\)/ })
    expect(within(row).getByText('1.00 V')).toBeTruthy()
    // Signals are toggled from the legend.
    const legend = within(preview).getByRole('button', { name: 'V(a)' })
    expect(legend.getAttribute('aria-pressed')).toBe('true')
    await user.click(legend)
    expect(legend.getAttribute('aria-pressed')).toBe('false')
  })

  it('shows the measurements of a model where WebGL is unavailable', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'cad', 'mounting-bracket.stl')

    const preview = await screen.findByRole('region', { name: 'Preview: CAD · STL' })
    expect(within(preview).getByText('9,480 mm³')).toBeTruthy()
    expect(within(preview).getByText('WATERTIGHT')).toBeTruthy()
    expect(within(preview).getByText(/needs WebGL/)).toBeTruthy()
  })

  it('keeps ordinary files as code', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'README.md')
    expect(await screen.findByLabelText('Contents of hardware/README.md')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'PREVIEW' })).toBeNull()
  })
})
