import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  type DiffFile,
  isSimulationOutput,
  MAX_CHART_POINTS,
  parseSimulation,
  simulationAgentType,
  splitSimulations,
} from '../src'

// The series `crates/astra-biosim` writes for fixtures/sim/sir.sim.json (its tests check the same file).
const sir = readFileSync(new URL('../../../fixtures/sim/sir.sim.csv', import.meta.url), 'utf8')

const added = (path: string, text: string): DiffFile => ({
  path,
  lines: text
    .trimEnd()
    .split('\n')
    .map((t) => ({ kind: 'add' as const, text: t })),
})

describe('simulation output in a result', () => {
  it('reads the engine’s CSV from a new file’s diff', () => {
    const sim = parseSimulation(added('models/sir.sim.csv', sir))
    expect(sim?.species.map((s) => s.name)).toEqual(['S', 'I', 'R'])
    expect(sim?.rows).toBe(121)
    expect(sim?.time[0]).toBe(0)
    expect(sim?.time.at(-1)).toBe(60)
    expect(sim?.species[0]?.values[0]).toBe(990)
    // People are conserved in every row.
    for (let i = 0; i < 121; i++) {
      const total = sim?.species.reduce((n, s) => n + (s.values[i] ?? 0), 0) ?? 0
      expect(Math.abs(total - 1000)).toBeLessThan(0.01)
    }
  })

  it('only charts files named *.sim.csv', () => {
    expect(isSimulationOutput('a/B.SIM.CSV')).toBe(true)
    expect(isSimulationOutput('data.csv')).toBe(false)
    expect(parseSimulation(added('data.csv', 'time,A\n0,1\n1,2'))).toBeNull()
  })

  it('takes the new run from a changed file and leaves the old rows out', () => {
    const file: DiffFile = {
      path: 'x.sim.csv',
      lines: [
        { kind: 'ctx', text: 'time,A' },
        { kind: 'ctx', text: '0,10' },
        { kind: 'del', text: '1,5' },
        { kind: 'add', text: '1,7' },
        { kind: 'add', text: '' },
      ],
    }
    expect(parseSimulation(file)).toEqual({
      path: 'x.sim.csv',
      time: [0, 1],
      species: [{ name: 'A', values: [10, 7] }],
      rows: 2,
    })
  })

  it('shows a diff instead of a chart when the table is not whole', () => {
    const csv = (text: string) => parseSimulation(added('x.sim.csv', text))
    expect(csv('5,1\n6,2')).toBeNull() // the header is outside the diff
    expect(csv('time,A\n0,1')).toBeNull() // one row
    expect(csv('time,A\n0,1\n1,oops')).toBeNull()
    expect(csv('time,A\n0,1\n1')).toBeNull()
    expect(csv('time,A\n0,1\n1,')).toBeNull()
    expect(csv('time\n0\n1')).toBeNull()
    expect(csv('step,A\n0,1\n1,2')).toBeNull()
  })

  it('thins a long series evenly and keeps its last row', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `${i},${i * 2}`)
    const sim = parseSimulation(added('long.sim.csv', ['time,A', ...rows].join('\n')))
    expect(sim?.rows).toBe(5000)
    expect(sim?.time.length).toBeLessThanOrEqual(MAX_CHART_POINTS)
    expect(sim?.time.at(-1)).toBe(4999)
    expect(sim?.species[0]?.values.at(-1)).toBe(9998)
  })

  it('splits a result into runs to chart and files to diff', () => {
    const code = added('src/model.ts', 'export {}')
    const broken = added('broken.sim.csv', 'not a table')
    const { simulations, files } = splitSimulations([code, added('sir.sim.csv', sir), broken])
    expect(simulations.map((s) => s.path)).toEqual(['sir.sim.csv'])
    expect(files).toEqual([code, broken])
  })

  it('offers an agent type that explains the model format and both ways to run it', () => {
    expect(simulationAgentType.role).toBe('builder')
    for (const word of ['.sim.json', '.sim.csv', 'astrad simulate', 'simulate tool', 'regulators', 'ssa']) {
      expect(simulationAgentType.instructions).toContain(word)
    }
  })
})
