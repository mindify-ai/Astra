import { demoSeed, MockClient } from '@astra/client'
import { exampleCase, type SimCase } from '@astra/thermal'
import { solverFromDisk } from '@astra/thermal/testing'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import { sampleBinaryFiles, sampleFiles } from '../src/preview/samples'
import {
  buildCase,
  type CadModel,
  defaultOptions,
  type ImportOptions,
  isCadFile,
  readCad,
  takeCad,
} from '../src/shared/cadImport'

vi.mock('@astra/thermal', async (original) => {
  const { solverFromDisk } = await import('@astra/thermal/testing')
  return { ...(await original<typeof import('@astra/thermal')>()), loadSolver: solverFromDisk }
})

/** An ASCII STL box from (x0,y0,z0) to (x1,y1,z1), twelve triangles. */
function boxStl(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): string {
  const v = (i: number) =>
    [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0].join(' ') as `${number} ${number} ${number}`
  const quads = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ]
  let out = 'solid box\n'
  for (const [a, b, c, d] of quads as [number, number, number, number][]) {
    for (const tri of [
      [a, b, c],
      [a, c, d],
    ]) {
      out += ' facet normal 0 0 0\n  outer loop\n'
      for (const k of tri) out += `   vertex ${v(k)}\n`
      out += '  endloop\n endfacet\n'
    }
  }
  return `${out}endsolid box\n`
}

/** A DXF of loose LINE entities, the way many exporters write an outline. */
function linesDxf(points: [number, number][], units = 4, closed = true): string {
  const rows = ['0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', String(units), '0', 'ENDSEC']
  rows.push('0', 'SECTION', '2', 'ENTITIES')
  for (let k = 0; k < points.length - (closed ? 0 : 1); k++) {
    const [ax, ay] = points[k]!
    const [bx, by] = points[(k + 1) % points.length]!
    rows.push(
      '0',
      'LINE',
      '8',
      'PROFILE',
      '10',
      String(ax),
      '20',
      String(ay),
      '11',
      String(bx),
      '21',
      String(by),
    )
  }
  rows.push('0', 'ENDSEC', '0', 'EOF')
  return `${rows.join('\n')}\n`
}

const count = (simCase: SimCase, ch: string) => simCase.cells!.join('').split(ch).length - 1
const options = (model: CadModel, patch: Partial<ImportOptions> = {}) => ({
  ...defaultOptions(model),
  ...patch,
})

describe('importing CAD for thermal design', () => {
  it('knows which files it reads', () => {
    expect(isCadFile('parts/bracket.STL')).toBe(true)
    expect(isCadFile('knob.obj')).toBe(true)
    expect(isCadFile('panel.dxf')).toBe(true)
    expect(isCadFile('board.kicad_pcb')).toBe(false)
  })

  it('cuts a box into a solid rectangle of the right size, in a duct around it', () => {
    // 40 × 10 × 8 mm, Z up: seen from the side, the flow runs along its 40 mm length.
    const model = readCad('block.stl', boxStl(0, 0, 0, 40, 10, 8))
    const opts = options(model)
    expect(opts.depthAxis).toBe('y')
    const { simCase, partSize, warnings } = buildCase(model, { ...opts, resolution: 40 }, exampleCase)
    expect(partSize[0]).toBeCloseTo(0.04, 9)
    expect(partSize[1]).toBeCloseTo(0.008, 9)
    expect(simCase.grid.cellSize).toBeCloseTo(0.001, 9)
    // 40 × 8 cells of part, its bottom row the heater.
    expect(count(simCase, '#') + count(simCase, 'H')).toBe(320)
    expect(count(simCase, 'H')).toBe(40)
    expect(warnings).toEqual([])
    // The conditions come from the case on the screen.
    expect(simCase.inlet).toEqual(exampleCase.inlet)
    expect(simCase.fluid).toEqual(exampleCase.fluid)
    // Fluid on every side, so the duct is open, and more room behind than in front.
    const rows = simCase.cells!
    expect(rows[0]).toMatch(/^\.+$/)
    expect(rows[rows.length - 1]).toMatch(/^\.+$/)
    const part = rows.find((r) => r.includes('#'))!
    expect(part.indexOf('#')).toBeLessThan(part.length - 1 - part.lastIndexOf('#'))
  })

  it('stands the part on the floor, turns it, and heats all of it when asked', () => {
    const model = readCad('block.stl', boxStl(0, 0, 0, 40, 10, 8))
    const { simCase } = buildCase(
      model,
      options(model, { placement: 'floor', turn: 90, heat: 'whole', resolution: 40 }),
      exampleCase,
    )
    const rows = simCase.cells!
    // Turned a quarter, the part is 8 wide and 40 tall, and stands on the bottom wall.
    expect(rows[rows.length - 1]!.split('H').length - 1).toBe(8)
    expect(rows.filter((r) => r.includes('H')).length).toBe(40)
    expect(count(simCase, '#')).toBe(0)
  })

  it('reads the units it is told', () => {
    const model = readCad('block.stl', boxStl(0, 0, 0, 4, 1, 0.8))
    const { partSize } = buildCase(model, options(model, { units: 'cm' }), exampleCase)
    expect(partSize[0]).toBeCloseTo(0.04, 9)
  })

  it('refuses a cut that misses the part, and a file it cannot read', () => {
    const model = readCad('block.stl', boxStl(0, 0, 0, 40, 10, 8))
    // A cut across X at 0 % lies on the end face; nudged inside, it still finds the part.
    expect(() => buildCase(model, options(model, { depthAxis: 'x', at: 0 }), exampleCase)).not.toThrow()
    expect(() => readCad('part.step', 'ISO-10303-21;')).toThrow(/Use STL, OBJ or ASCII DXF/)
    const open = linesDxf(
      [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
      4,
      false,
    )
    expect(() => readCad('open.dxf', open)).toThrow(/lines do not join up into a closed shape/)
  })

  it('joins loose DXF lines into a closed outline and fills it', () => {
    // An L-shaped bracket profile, 30 × 20 mm, drawn as six separate lines.
    const model = readCad(
      'bracket.dxf',
      linesDxf([
        [0, 0],
        [30, 0],
        [30, 5],
        [5, 5],
        [5, 20],
        [0, 20],
      ]),
    )
    expect(model.kind).toBe('drawing')
    expect(model.units).toBe('mm')
    const { simCase, partSize } = buildCase(model, options(model, { resolution: 60 }), exampleCase)
    expect(partSize[0]).toBeCloseTo(0.03, 9)
    expect(partSize[1]).toBeCloseTo(0.02, 9)
    // The L's area is 30·5 + 5·15 = 225 mm² at 0.5 mm cells: 900 cells.
    expect(count(simCase, '#') + count(simCase, 'H')).toBe(900)
  })

  it.each([
    ['hardware/cad/mounting-bracket.stl', sampleFiles()['hardware/cad/mounting-bracket.stl']!],
    ['hardware/cad/knob.obj', sampleFiles()['hardware/cad/knob.obj']!],
    ['hardware/cad/front-panel.dxf', sampleFiles()['hardware/cad/front-panel.dxf']!],
    ['hardware/cad/rocket.stl', sampleBinaryFiles()['hardware/cad/rocket.stl']!],
  ])('turns the sample %s into a case the solver runs', async (path, source) => {
    const model = readCad(path, source as string | Uint8Array)
    const { simCase } = buildCase(model, defaultOptions(model), exampleCase)
    const solver = await solverFromDisk()
    solver.load(simCase)
    solver.step(200)
    solver.solveHeat()
    const m = solver.metrics()
    expect(m.solidCells).toBeGreaterThan(0)
    expect(m.maxTemperature).toBeGreaterThan(exampleCase.inlet.temperature)
  })
})

describe('the import panel', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  })
  afterEach(() => {
    window.localStorage.removeItem('astra.thermal.case')
    takeCad()
    vi.restoreAllMocks()
  })

  it('opens a picked STL and puts it in the duct', async () => {
    const user = userEvent.setup()
    render(
      <AstraApp
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        history={{ memory: '/thermal' }}
      />,
    )
    await screen.findByText('Hottest point', {}, { timeout: 10_000 })
    const file = new File([boxStl(0, 0, 0, 40, 10, 8)], 'block.stl')
    await user.upload(screen.getByLabelText('CAD file'), file)
    expect(await screen.findByText(/^Mesh · 12 triangles · 40 × 10 × 8 mm$/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /put in the duct/i }))
    expect(await screen.findByRole('heading', { name: 'box' })).toBeTruthy()
    expect(screen.getByText('In the duct')).toBeTruthy()
    const saved = JSON.parse(window.localStorage.getItem('astra.thermal.case') ?? '{}') as SimCase
    expect(saved.cells?.join('')).toContain('H')
  }, 30_000)

  it('takes a part from the editor preview to the Thermal design screen', async () => {
    const user = userEvent.setup()
    render(
      <AstraApp
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
      />,
    )
    const tree = await screen.findByRole('tree', { name: 'Files' })
    for (const name of ['hardware', 'cad', 'front-panel.dxf']) {
      await user.click(await within(tree).findByText(name))
    }
    const preview = await screen.findByRole('region', { name: 'Preview: CAD · DXF' })
    await user.click(within(preview).getByRole('button', { name: /simulate cooling/i }))
    expect(await screen.findByRole('heading', { name: 'front-panel' }, { timeout: 10_000 })).toBeTruthy()
    expect(await screen.findByText('In the duct', {}, { timeout: 10_000 })).toBeTruthy()
  }, 30_000)
})
