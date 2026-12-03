import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/thermal-conformance.json'
import { createSolver, exampleCase, type SimCase, solverUrl } from '../src'

// The module is read from disk here; in the app it is fetched (loadSolver).
const wasm = readFileSync(solverUrl)

/** Same tolerance as crates/astra-thermal/tests/conformance.rs. */
function close(got: number, want: number, what: string) {
  expect(Math.abs(got - want), what).toBeLessThanOrEqual(1e-9 * Math.max(Math.abs(want), 1))
}

describe('the WebAssembly solver', () => {
  // The fixture is produced by the native solver. Matching it here is what makes an agent's result and
  // the screen's result the same result. If this fails after a solver change, run `pnpm thermal:wasm`.
  it('reproduces the native solver on every conformance run', async () => {
    for (const run of fixture.runs) {
      const solver = await createSolver(wasm)
      solver.load(run.case as SimCase)
      solver.step(run.steps)
      solver.solveHeat()
      const m = solver.metrics()
      const want = run.expect
      close(m.maxTemperature, want.maxTemperature, `${run.case.name} maxTemperature`)
      close(m.heaterTemperature, want.heaterTemperature, `${run.case.name} heaterTemperature`)
      close(m.outletTemperature, want.outletTemperature, `${run.case.name} outletTemperature`)
      close(m.pressureDrop, want.pressureDrop, `${run.case.name} pressureDrop`)
      close(m.energyBalance, want.energyBalance, `${run.case.name} energyBalance`)
      close(m.mass, want.mass, `${run.case.name} mass`)
      expect(m.hotSpot).toEqual(want.hotSpot)
    }
  }, 60_000)

  it('lightens to the same shape as the native solver, however the work is sliced', async () => {
    const solver = await createSolver(wasm)
    solver.load(fixture.lighten.case as SimCase)
    solver.lightenStart()
    expect(solver.lightenReport()).toBeNull()
    let ticks = 0
    while (!solver.lightenTick(400)) ticks++
    expect(ticks).toBeGreaterThan(10)
    const report = solver.lightenReport()!
    const want = fixture.lighten.expect
    expect(report.iterations).toBe(want.iterations)
    close(report.massSaved, want.massSaved, 'massSaved')
    close(report.after.maxTemperature, want.maxTemperature, 'maxTemperature')
    close(report.after.pressureDrop, want.pressureDrop, 'pressureDrop')
    expect(solver.case().cells).toEqual(want.cells)
    expect(report.history).toHaveLength(report.iterations + 1)
  }, 120_000)
})

describe('the solver interface', () => {
  it('exposes the fields of the starter case', async () => {
    const solver = await createSolver(wasm)
    solver.load(exampleCase)
    expect([solver.nx, solver.ny]).toEqual([exampleCase.grid.nx, exampleCase.grid.ny])
    solver.step(200)
    solver.solveHeat()
    const { cells, speed, temperature } = solver.fields()
    const n = solver.nx * solver.ny
    expect([cells.length, speed.length, temperature.length]).toEqual([n, n, n])
    expect(Array.from(new Set(cells)).sort()).toEqual([0, 1, 2, 3])
    expect(Math.max(...speed)).toBeGreaterThan(0.1)
    expect(Math.max(...temperature)).toBeGreaterThan(exampleCase.inlet.temperature)
    // Solid cells do not move.
    expect(speed.every((s, c) => cells[c] === 0 || s === 0)).toBe(true)
  })

  it('paints cells, keeps the flow when a setting changes, and refuses to block the duct', async () => {
    const solver = await createSolver(wasm)
    solver.load(exampleCase)
    solver.step(300)
    const moving = Math.max(...solver.fields().speed)

    expect(solver.paint(10, 10, 'solid')).toBe(true)
    expect(solver.fields().cells[10 * solver.nx + 10]).toBe(1)
    expect(solver.case().cells?.[10]?.[10]).toBe('#')
    expect(solver.paint(-1, 0, 'solid')).toBe(false)
    for (let j = 0; j < solver.ny - 1; j++) expect(solver.paint(20, j, 'fixed')).toBe(true)
    expect(solver.paint(20, solver.ny - 1, 'fixed')).toBe(false)

    // Same grid: the flow carries on. A new grid starts from rest.
    solver.load({ ...exampleCase, solid: 'copper' })
    expect(Math.max(...solver.fields().speed)).toBeCloseTo(moving, 5)
    solver.load({ ...exampleCase, cells: undefined, grid: { nx: 32, ny: 16, cellSize: 0.001 } })
    expect(Math.max(...solver.fields().speed)).toBe(0)
  })

  it('reports why a case or a lightening run is refused', async () => {
    const solver = await createSolver(wasm)
    expect(() => solver.metrics()).toThrow('no case is loaded')
    expect(() => solver.load({ ...exampleCase, fluid: 'mercury' })).toThrow('unknown fluid')
    solver.load({ ...exampleCase, lighten: undefined })
    expect(() => solver.lightenStart()).toThrow('lighten')
    expect(solver.lightenTick(100)).toBe(true)
  })
})
