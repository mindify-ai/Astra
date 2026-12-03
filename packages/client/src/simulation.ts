import type { AgentType, DiffFile } from './types'

/**
 * Simulation output in a mission's result. The contract is a file name, not a protocol entity: a run writes its
 * time series to `<name>.sim.csv` (a `time` column, then one column per species), the agent commits it, and
 * every client charts the file from the result's diff. The runner node's engine (`crates/astra-biosim`: the
 * built-in agent's `simulate` tool, or `astrad simulate`) writes this file, and so can any other tool.
 */
export const SIMULATION_OUTPUT_SUFFIX = '.sim.csv'

/** Most points charted per series; a longer file is thinned evenly. */
export const MAX_CHART_POINTS = 2001

export interface SimulationSeries {
  /** The CSV file's path in the repository. */
  path: string
  time: number[]
  /** One entry per column after `time`, in file order. */
  species: { name: string; values: number[] }[]
  /** Rows in the file (the chart may show fewer). */
  rows: number
}

export function isSimulationOutput(path: string): boolean {
  return path.toLowerCase().endsWith(SIMULATION_OUTPUT_SUFFIX)
}

/**
 * The time series in a result's diff of a `*.sim.csv` file, or null when the diff doesn't hold a whole table:
 * no `time,…` header (the file changed only further down), a row that isn't numbers, or fewer than two rows.
 * Removed lines are the previous run and are left out.
 */
export function parseSimulation(file: DiffFile): SimulationSeries | null {
  if (!isSimulationOutput(file.path)) return null
  const lines = file.lines.filter((l) => l.kind !== 'del' && l.text.trim() !== '').map((l) => l.text)
  const header = lines[0]?.split(',').map((c) => c.trim())
  if (!header || header.length < 2 || header[0]?.toLowerCase() !== 'time') return null
  if (header.some((name) => name === '')) return null
  const table: number[][] = []
  for (const line of lines.slice(1)) {
    const cells = line.split(',').map((c) => (c.trim() === '' ? Number.NaN : Number(c)))
    if (cells.length !== header.length || cells.some((v) => !Number.isFinite(v))) return null
    table.push(cells)
  }
  if (table.length < 2) return null
  const stride = Math.ceil(table.length / MAX_CHART_POINTS)
  const kept = table.filter((_, i) => i % stride === 0 || i === table.length - 1)
  return {
    path: file.path,
    time: kept.map((r) => r[0] as number),
    species: header.slice(1).map((name, j) => ({ name, values: kept.map((r) => r[j + 1] as number) })),
    rows: table.length,
  }
}

/** A result's diff split into the simulation runs to chart and the files to show as a diff. */
export function splitSimulations(diff: DiffFile[]): { simulations: SimulationSeries[]; files: DiffFile[] } {
  const simulations: SimulationSeries[] = []
  const files: DiffFile[] = []
  for (const file of diff) {
    const sim = parseSimulation(file)
    if (sim) simulations.push(sim)
    else files.push(file)
  }
  return { simulations, files }
}

/**
 * A ready-made agent type for simulation work: a builder whose instructions teach any agent the model format.
 * The format reference mirrors `GUIDE` in `crates/astra-biosim/src/lib.rs`.
 */
export const simulationAgentType: Pick<AgentType, 'name' | 'role' | 'instructions'> = {
  name: 'Simulation scientist',
  role: 'builder',
  instructions: `Answer the goal with a simulation, and commit the model and its output.

Write the model as <name>.sim.json:
{
  "name": "SIR epidemic", "method": "ode", "duration": 60, "points": 121,
  "species": { "S": 990, "I": 10, "R": 0 },
  "reactions": [
    { "name": "infection", "reactants": { "S": 1, "I": 1 }, "products": { "I": 2 }, "rate": 0.0005 },
    { "name": "recovery", "reactants": { "I": 1 }, "products": { "R": 1 }, "rate": 0.1 }
  ]
}
Reactions use mass-action kinetics. Leave reactants out for production, products out for decay. A reaction may
have "regulators": [{ "species": "X", "effect": "activates" or "represses", "k": 20, "n": 2 }] (a Hill term).
"method" is "ode" (rate equations) or "ssa" (stochastic, whole molecule counts, with a "seed").

Run it with the simulate tool if you have one, otherwise with the command: astrad simulate <name>.sim.json
It writes <name>.sim.csv beside the model: a time column, then one column per species. If neither is
available, or the system needs another engine (molecular dynamics, say), write a CSV of the same shape yourself
and name it <name>.sim.csv, with at most about 2000 rows.

Astra charts every *.sim.csv in the result. Finish with what the run shows: peaks, steady states, and the
assumptions behind the rates.`,
}
