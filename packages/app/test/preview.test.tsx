import { demoSeed, MockClient, memoryFiles } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import { niceTicks } from '../src/preview/CircuitView'
import { layoutDesign } from '../src/preview/design'
import { parseDxf } from '../src/preview/dxf'
import { parseEdif } from '../src/preview/edif'
import { opensAsPreview, previewKind, previewLabel } from '../src/preview/formats'
import { arcThrough } from '../src/preview/geom2d'
import { parseGerber } from '../src/preview/gerber'
import { parsePcb, parseSchematic } from '../src/preview/kicad'
import { isBinaryStl, meshStats, parseMesh, parseObj, parseStl, parseStlBytes } from '../src/preview/mesh'
import { createDrop } from '../src/preview/physics'
import { binaryStl, sampleBinaryFiles, sampleFiles } from '../src/preview/samples'
import { parseSExpr } from '../src/preview/sexpr'
import { engineering, parseNetlist, simulate, spiceNumber, waveAt } from '../src/preview/spice'
import { kicadNetlist, parseXml, summariseXml } from '../src/preview/xml'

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
    expect(previewKind('panel.DXF')).toBe('drawing')
    expect(previewKind('top.edf')).toBe('edif')
    expect(previewKind('top.edif')).toBe('edif')
    expect(previewKind('pom.xml')).toBe('xml')
  })

  it('opens hardware files drawn, and XML drawn only when it is a netlist', () => {
    expect(opensAsPreview('part.stl', 'solid x')).toBe(true)
    expect(opensAsPreview('panel.dxf', '')).toBe(true)
    expect(opensAsPreview('blinky.xml', '<?xml version="1.0"?>\n<export version="E"><nets/></export>')).toBe(
      true,
    )
    expect(opensAsPreview('pom.xml', '<project><modelVersion>4.0.0</modelVersion></project>')).toBe(false)
    expect(opensAsPreview('main.ts', '')).toBe(false)
  })
})

describe('DXF drawings', () => {
  const dxf = parseDxf(sample('hardware/cad/front-panel.dxf'))

  it('reads units, layers and the drawing extent', () => {
    expect(dxf.units).toBe('mm')
    expect(dxf.layers.map((l) => l.name)).toEqual(['OUTLINE', 'HOLES', 'CUTOUTS', 'ENGRAVE', 'NOTES'])
    // The 80 × 50 panel, plus the note under it.
    expect(dxf.bounds.minX).toBeCloseTo(0, 6)
    expect(dxf.bounds.maxX).toBeCloseTo(80, 6)
    expect(dxf.bounds.minY).toBeCloseTo(-50, 6)
    expect(dxf.bounds.maxY).toBeCloseTo(6, 6)
    expect(dxf.entities).toMatchObject({
      LWPOLYLINE: 7,
      INSERT: 4,
      CIRCLE: 1,
      ARC: 1,
      ELLIPSE: 1,
      TEXT: 3,
      MTEXT: 1,
    })
    expect(dxf.skipped).toEqual({})
  })

  it('rounds polyline corners from their bulge', () => {
    const outline = dxf.paths.find((p) => p.layer === 'OUTLINE')
    expect(outline?.closed).toBe(true)
    // Every point of a rounded rectangle is within its box, and none sits on the sharp corner.
    const pts = outline?.points ?? []
    expect(pts.length).toBeGreaterThan(20)
    expect(pts.every((p) => p.x >= -1e-9 && p.x <= 80 + 1e-9 && p.y <= 1e-9 && p.y >= -50 - 1e-9)).toBe(true)
    expect(pts.some((p) => Math.hypot(p.x - 80, p.y) < 1)).toBe(false)
    // Corner points lie on the 4 mm fillet about (76, 4) (Y is flipped for the screen).
    const corner = pts.filter((p) => p.x > 76 && p.y > -4)
    expect(corner.length).toBeGreaterThan(3)
    expect(corner.every((p) => Math.abs(Math.hypot(p.x - 76, p.y + 4) - 4) < 1e-6)).toBe(true)
  })

  it('expands block references in place, on the layer of the INSERT', () => {
    const holes = dxf.paths.filter((p) => p.layer === 'HOLES')
    // Four inserts of a block holding a circle and two lines.
    expect(holes).toHaveLength(12)
    const circles = holes.filter((p) => p.closed)
    const centres = circles.map((c) => {
      const n = c.points.length
      return [
        Math.round(c.points.reduce((a, p) => a + p.x, 0) / n),
        Math.round(c.points.reduce((a, p) => a + p.y, 0) / n),
      ]
    })
    expect(centres).toEqual([
      [5, -5],
      [75, -5],
      [75, -45],
      [5, -45],
    ])
  })

  it('applies the rotation and scale of an INSERT', () => {
    const text = [
      '0',
      'SECTION',
      '2',
      'BLOCKS',
      '0',
      'BLOCK',
      '2',
      'TICK',
      '10',
      '0',
      '20',
      '0',
      '0',
      'LINE',
      '8',
      '0',
      '10',
      '0',
      '20',
      '0',
      '11',
      '1',
      '21',
      '0',
      '0',
      'ENDBLK',
      '0',
      'ENDSEC',
      '0',
      'SECTION',
      '2',
      'ENTITIES',
      '0',
      'INSERT',
      '8',
      'A',
      '2',
      'TICK',
      '10',
      '10',
      '20',
      '5',
      '41',
      '2',
      '42',
      '2',
      '50',
      '90',
      '0',
      'HATCH',
      '8',
      'A',
      '0',
      'ENDSEC',
      '0',
      'EOF',
    ].join('\n')
    const d = parseDxf(text)
    const [a, b] = d.paths[0]?.points ?? []
    expect(a?.x).toBeCloseTo(10)
    expect(a?.y).toBeCloseTo(-5)
    // One unit along X, doubled, turned 90° counter-clockwise: two units up.
    expect(b?.x).toBeCloseTo(10)
    expect(b?.y).toBeCloseTo(-7)
    expect(d.skipped).toEqual({ HATCH: 1 })
    expect(d.units).toBe('')
  })

  it('reads text, stripping MTEXT formatting', () => {
    expect(dxf.texts.map((t) => t.text)).toEqual([
      'ASTRA BLINKY',
      'POWER',
      'LEVEL',
      '1.5 mm aluminium break all edges',
    ])
    expect(dxf.texts[0]).toMatchObject({ layer: 'ENGRAVE', x: 14, y: -42.5, size: 2.5 })
  })

  it('rejects binary DXF and other text', () => {
    expect(() => parseDxf('AutoCAD Binary DXF\r\n')).toThrow(/ASCII DXF/)
    expect(() => parseDxf('hello\nworld\n')).toThrow(/Not a DXF/)
    expect(() => parseDxf('0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nEOF\n')).toThrow(/no ENTITIES/)
  })
})

describe('EDIF netlists', () => {
  const design = parseEdif(sample('hardware/netlist/counter.edf'))

  it('reads the top cell the design names: ports, instances and nets', () => {
    expect(design.name).toBe('counter2')
    expect(design.libraries).toEqual(['prims', 'work'])
    expect(design.cells).toBe(4)
    // The bus port is one pin per bit.
    expect(design.ports).toEqual([
      { name: 'clk', direction: 'input' },
      { name: 'rst', direction: 'input' },
      { name: 'q[0]', direction: 'output' },
      { name: 'q[1]', direction: 'output' },
    ])
    // Renamed instances show their original names; pins come from the cells they instantiate.
    expect(design.instances.map((i) => `${i.name}:${i.cell}`)).toEqual([
      'u_inv:INV',
      'u_xor:XOR2',
      'ff[0]:FDC',
      'ff[1]:FDC',
    ])
    expect(design.instances[2]?.pins.map((p) => `${p.name}/${p.direction}`)).toEqual([
      'D/input',
      'C/input',
      'CLR/input',
      'Q/output',
    ])
    expect(design.nets.map((n) => n.name)).toEqual(['clk', 'rst', 'd0', 'd1', 'q[0]', 'q[1]'])
    expect(design.nets[4]?.pins).toEqual([
      { instance: 'ff[0]', pin: 'Q' },
      { instance: 'u_inv', pin: 'I' },
      { instance: 'u_xor', pin: 'I0' },
      { instance: null, pin: 'q[0]' },
    ])
  })

  it('is case-insensitive and finds the top cell without a design', () => {
    const d = parseEdif(
      '(EDIF t (Library L (Cell leaf (View v (Interface (Port a (Direction INPUT))))) (Cell top (View v (Interface) (Contents (Instance u1 (ViewRef v (CellRef leaf))) (Net n (Joined (PortRef a (InstanceRef u1)) (PortRef z (InstanceRef u1)))))))))',
    )
    expect(d.name).toBe('top')
    expect(d.instances[0]?.cell).toBe('leaf')
    // A pin the cell doesn't declare is learnt from the net that uses it.
    expect(d.instances[0]?.pins.map((p) => p.name)).toEqual(['a', 'z'])
  })

  it('rejects other S-expressions', () => {
    expect(() => parseEdif('(kicad_pcb)')).toThrow(/Not an EDIF/)
    expect(() => parseEdif('(edif x (library l (cell c (view v (interface)))))')).toThrow(
      /no cell with contents/,
    )
  })

  it('lays the design out by signal flow, breaking the feedback loop', () => {
    const layout = layoutDesign(design)
    const x = (name: string) => layout.nodes.find((n) => n.name === name)?.x ?? Number.NaN
    // Inputs on the left, outputs on the right, logic between.
    // The loop ff[0] → u_inv → ff[0] is cut where it closes, so the register comes first.
    expect(x('clk')).toBeLessThan(x('ff[0]'))
    expect(x('ff[0]')).toBeLessThan(x('u_inv'))
    expect(x('ff[0]')).toBeLessThan(x('u_xor'))
    expect(x('u_xor')).toBeLessThan(x('ff[1]'))
    expect(x('ff[1]')).toBeLessThan(x('q[1]'))
    expect(x('q[0]')).toBe(x('q[1]'))
    // No two nodes overlap.
    for (const a of layout.nodes) {
      for (const b of layout.nodes) {
        if (a === b) continue
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
        expect(apart, `${a.name} overlaps ${b.name}`).toBe(true)
      }
    }
    // Every net draws a wire from its driver to each other pin.
    expect(layout.nets.map((n) => n.wires.length)).toEqual([2, 2, 1, 1, 3, 2])
    // Wires end on pins: the clk net ends at both flip-flops' C pins.
    const cPins = layout.nodes
      .filter((n) => n.cell === 'FDC')
      .map((n) => n.pins.find((p) => p.name === 'C')?.at)
    const ends = layout.nets[0]?.wires.map((w) => w[w.length - 1])
    expect(ends).toEqual(cPins)
  })
})

describe('XML', () => {
  it('reads a KiCad netlist export as a design', () => {
    const design = kicadNetlist(parseXml(sample('hardware/netlist/blinky.xml')))
    expect(design?.name).toBe('blinky')
    expect(design?.instances.map((i) => `${i.name}=${i.value} (${i.cell})`)).toEqual([
      'J1=PWR (Conn_01x02)',
      'R1=4.7k (R)',
      'C1=100u (C)',
      'R2=330 (R)',
      'D1=RED (LED)',
    ])
    expect(design?.nets.map((n) => `${n.name}:${n.pins.length}`)).toEqual([
      'VCC:2',
      'OUT:3',
      'LED_A:2',
      'GND:3',
    ])
    expect(design?.cells).toBe(4)
    expect(design?.instances[1]?.pins).toEqual([
      { name: '1', direction: 'inout' },
      { name: '2', direction: 'inout' },
    ])
    // Parts have no pin directions, so each pin faces what it connects to and the diagram reads left to right.
    const layout = layoutDesign(design as NonNullable<typeof design>)
    const sides = (name: string) => layout.nodes.find((n) => n.name === name)?.pins.map((p) => p.side)
    expect(sides('J1')).toEqual(['right', 'right'])
    expect(sides('R1')).toEqual(['left', 'right'])
    expect(sides('D1')).toEqual(['left', 'left'])
    // No wire runs behind a block: every horizontal run clears all of them.
    for (const net of layout.nets) {
      for (const wire of net.wires) {
        for (let i = 1; i < wire.length; i++) {
          const [a, b] = [wire[i - 1], wire[i]] as [{ x: number; y: number }, { x: number; y: number }]
          for (const n of layout.nodes) {
            const inside =
              Math.max(a.x, b.x) > n.x + 1 &&
              Math.min(a.x, b.x) < n.x + n.w - 1 &&
              Math.max(a.y, b.y) > n.y + 1 &&
              Math.min(a.y, b.y) < n.y + n.h - 1
            expect(inside, `${net.name} crosses ${n.name}`).toBe(false)
          }
        }
      }
    }
  })

  it('summarises any other XML and reports malformed XML', () => {
    const doc = parseXml(
      '<project a="1"><deps><dep id="x"/><dep id="y"><v>1</v></dep></deps><name>n</name></project>',
    )
    expect(kicadNetlist(doc)).toBeNull()
    expect(summariseXml(doc)).toEqual({
      root: 'project',
      elements: 6,
      attributes: 3,
      depth: 4,
      tags: [
        { name: 'dep', count: 2 },
        { name: 'deps', count: 1 },
        { name: 'name', count: 1 },
        { name: 'project', count: 1 },
        { name: 'v', count: 1 },
      ],
    })
    expect(() => parseXml('<a><b></a>')).toThrow()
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

  it('refuses text that is not an ASCII STL', () => {
    expect(() => parseStl('\u0000\u0001binary')).toThrow(/not an ASCII STL/)
  })
})

describe('binary STL', () => {
  const rocket = sampleBinaryFiles()['hardware/cad/rocket.stl'] as Uint8Array

  it('reads the triangles, and measures the part like an ASCII one', () => {
    expect(isBinaryStl(rocket)).toBe(true)
    const mesh = parseStlBytes(rocket)
    expect(mesh.triangles).toBe((rocket.byteLength - 84) / 50)
    expect(mesh.zUp).toBe(true)
    expect(mesh.name).toBe('Model rocket, 90 mm (binary STL written for the Astra demo)')
    const stats = meshStats(mesh)
    // Three fins reach 22 mm from the axis; the body is 90 mm tall.
    expect(stats.size[2]).toBeCloseTo(90, 4)
    expect(stats.max[0]).toBeCloseTo(22, 4)
    expect(stats.closed).toBe(true)
    // The 52 mm tube alone holds π·10²·52 ≈ 16 300 mm³; the nose, nozzle and fins add to it.
    expect(stats.volume).toBeGreaterThan(16_300)
    expect(stats.volume).toBeLessThan(26_000)
    // The centre of mass is on the axis.
    expect(stats.centroid[0]).toBeCloseTo(0, 3)
    expect(stats.centroid[1]).toBeCloseTo(0, 3)
  })

  it('gives the same mesh as the ASCII form of the same part', () => {
    const ascii = parseStl(sample('hardware/cad/mounting-bracket.stl'))
    const tris = Array.from({ length: ascii.triangles }, (_, t) =>
      [0, 3, 6].map((k) => Array.from(ascii.positions.slice(t * 9 + k, t * 9 + k + 3))),
    ) as Parameters<typeof binaryStl>[1]
    const binary = parseMesh('bracket.STL', binaryStl('bracket', tris))
    expect(binary.triangles).toBe(ascii.triangles)
    expect(Array.from(binary.positions)).toEqual(Array.from(ascii.positions))
    expect(meshStats(binary).volume).toBeCloseTo(meshStats(ascii).volume, 6)
    // ASCII bytes (a host that reads every STL as bytes) parse as the text does.
    const bytes = new TextEncoder().encode(sample('hardware/cad/mounting-bracket.stl'))
    expect(isBinaryStl(bytes)).toBe(false)
    expect(parseStlBytes(bytes).triangles).toBe(ascii.triangles)
  })

  it('goes by the file size, not the header: a binary header may start with "solid"', () => {
    const tri: Parameters<typeof binaryStl>[1] = [
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
    ]
    const bytes = binaryStl('solid facet exported by some CAD', tri)
    expect(isBinaryStl(bytes)).toBe(true)
    expect(parseStlBytes(bytes).triangles).toBe(1)
  })

  it('reads the triangles that are there when the count is wrong, and reports an empty file', () => {
    const two = binaryStl('part', [
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [
        [0, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    ])
    // The header claims two triangles; the file was cut off inside the second.
    expect(parseStlBytes(two.slice(0, 84 + 50 + 20)).triangles).toBe(1)
    expect(() => parseStlBytes(two.slice(0, 84))).toThrow(/no triangles/)
    expect(() => parseStlBytes(new Uint8Array([1, 2, 3]))).toThrow(/too short/)
    const bad = two.slice()
    new DataView(bad.buffer).setFloat32(84 + 12, Number.NaN, true)
    expect(() => parseStlBytes(bad)).toThrow(/Triangle 1/)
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

  it('draws a DXF drawing and hides a layer', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'cad', 'front-panel.dxf')

    const preview = await screen.findByRole('region', { name: 'Preview: CAD · DXF' })
    expect(within(preview).getByRole('img', { name: 'Drawing' })).toBeTruthy()
    expect(within(preview).getByText('80.0 × 56.0 mm')).toBeTruthy()
    expect(preview.querySelector('[data-layer="HOLES"]')).not.toBeNull()
    const holes = within(preview).getByRole('button', { name: /^HOLES/ })
    expect(holes.getAttribute('aria-pressed')).toBe('true')
    await user.click(holes)
    expect(preview.querySelector('[data-layer="HOLES"]')).toBeNull()
    expect(preview.querySelector('[data-layer="OUTLINE"]')).not.toBeNull()
  })

  it('draws an EDIF netlist as a diagram and traces a net', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'netlist', 'counter.edf')

    const preview = await screen.findByRole('region', { name: 'Preview: EDA · EDIF NETLIST' })
    const diagram = within(preview).getByRole('img', { name: 'Netlist diagram' })
    expect(within(diagram).getByText('ff[0]')).toBeTruthy()
    expect(within(diagram).getAllByText('FDC')).toHaveLength(2)
    const clk = within(preview).getByRole('button', { name: /^clk/ })
    await user.click(clk)
    expect(clk.getAttribute('aria-pressed')).toBe('true')
    await user.click(clk)
    expect(clk.getAttribute('aria-pressed')).toBe('false')
  })

  it('draws a KiCad XML netlist, and opens other XML as code with a structure view', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const files = memoryFiles({
      'blinky.xml': sample('hardware/netlist/blinky.xml'),
      'pom.xml':
        '<project><modelVersion>4.0.0</modelVersion><dependencies><dependency id="a"><scope>test</scope></dependency></dependencies></project>',
    })
    const seed = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) =>
        e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: '/work/gateway' } : e,
      ),
    }
    render(
      <AstraApp
        client={new MockClient({ seed, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
        host={{ files }}
      />,
    )
    void client
    const user = userEvent.setup()

    await open(user, 'blinky.xml')
    const netlist = await screen.findByRole('region', { name: 'Preview: EDA · KICAD NETLIST XML' })
    expect(
      within(within(netlist).getByRole('img', { name: 'Netlist diagram' })).getByText('R · 4.7k'),
    ).toBeTruthy()

    // Ordinary XML is something people edit: it opens as code, with the structure a click away.
    await open(user, 'pom.xml')
    expect(await screen.findByLabelText('Contents of pom.xml')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'PREVIEW' }))
    const structure = await screen.findByRole('region', { name: 'Preview: XML · STRUCTURE' })
    const tree = within(structure).getByRole('list', { name: 'Document structure' })
    expect(within(tree).getByText('modelVersion')).toBeTruthy()
    expect(within(tree).getByText('4.0.0')).toBeTruthy()
    // The first two levels start open; deeper ones open on request.
    expect(within(tree).queryByText('scope')).toBeNull()
    await user.click(within(tree).getByRole('button', { name: /^dependency/ }))
    expect(within(tree).getByText('scope')).toBeTruthy()
  })

  it('draws a binary STL from its bytes, read only', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'cad', 'rocket.stl')

    const preview = await screen.findByRole('region', { name: 'Preview: CAD · STL' })
    expect(await within(preview).findByText('WATERTIGHT')).toBeTruthy()
    const rocket = sampleBinaryFiles()['hardware/cad/rocket.stl'] as Uint8Array
    const triangles = ((rocket.byteLength - 84) / 50).toLocaleString('en-US')
    expect(within(preview).getByText(triangles)).toBeTruthy()
    // There is no text to show or save, so no CODE view and no save state.
    expect(screen.getByText('BINARY · READ ONLY')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'CODE' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'DIFF' })).toBeNull()
    expect(screen.queryByText("can't be opened", { exact: false })).toBeNull()
  })

  it('never saves over a binary file, and still reports a file it cannot read', async () => {
    const rocket = sampleBinaryFiles()['hardware/cad/rocket.stl'] as Uint8Array
    const memory = memoryFiles({ 'models/rocket.stl': rocket, 'models/rocket.bin': rocket })
    const write = vi.fn(memory.write)
    const seed = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) =>
        e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: '/work/gateway' } : e,
      ),
    }
    render(
      <AstraApp
        client={new MockClient({ seed, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
        host={{ files: { ...memory, write } }}
      />,
    )
    const user = userEvent.setup()
    await open(user, 'models', 'rocket.stl')
    await screen.findByRole('region', { name: 'Preview: CAD · STL' })
    await user.keyboard('{Control>}s{/Control}')
    await user.keyboard('{Meta>}s{/Meta}')
    expect(write).not.toHaveBeenCalled()

    // A binary file with no preview keeps the plain message.
    await open(user, 'rocket.bin')
    expect((await screen.findByRole('alert')).textContent).toContain(
      "models/rocket.bin can't be opened: models/rocket.bin is not UTF-8 text.",
    )
  })

  it('keeps ordinary files as code', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'writing', 'refs.bib')
    expect(await screen.findByLabelText('Contents of writing/refs.bib')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'PREVIEW' })).toBeNull()
  })

  it('keeps the source of a Markdown file open, with its page beside it', async () => {
    mount()
    const user = userEvent.setup()
    await open(user, 'hardware', 'README.md')
    expect(await screen.findByLabelText('Contents of hardware/README.md')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'SPLIT' }).getAttribute('aria-pressed')).toBe('true')
    const page = await screen.findByRole('document', { name: 'README.md, rendered' }, { timeout: 15_000 })
    expect(within(page).getByRole('heading', { name: 'Hardware' })).toBeTruthy()
  })
})
