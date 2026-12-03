/**
 * The fluid and heat solver for the Thermal design screen: `crates/astra-thermal` compiled to WebAssembly.
 *
 * It is the same code the agents' thermal simulation tool runs natively, so both give the same numbers
 * (`fixtures/thermal-conformance.json` checks it on both sides). The module in `src/generated` is built by
 * `pnpm thermal:wasm`; the types below mirror the Rust ones in `crates/astra-thermal/src/{case,sim,lighten}.rs`.
 */
import heatsink from '../../../fixtures/thermal/heatsink.thermal.json'

/** What a cell is made of. `solid` may be removed by lightening; `fixed` and `heater` stay. */
export type CellKind = 'fluid' | 'solid' | 'fixed' | 'heater'

/** Cell kinds in the order of their numeric codes in the solver. */
export const CELL_KINDS: readonly CellKind[] = ['fluid', 'solid', 'fixed', 'heater']

export interface Fluid {
  name: string
  /** kg/m³ */
  density: number
  /** Kinematic viscosity, m²/s. */
  viscosity: number
  /** W/(m·K) */
  conductivity: number
  /** J/(kg·K) */
  specificHeat: number
}

export interface Solid {
  name: string
  /** kg/m³ */
  density: number
  /** W/(m·K) */
  conductivity: number
}

export const FLUID_PRESETS = ['air', 'water'] as const
export const SOLID_PRESETS = ['aluminium', 'copper', 'steel'] as const

/** A case file (`*.thermal.json`). SI units; temperatures in °C; power in watts per metre of depth. */
export interface SimCase {
  version: 1
  name?: string
  grid: { nx: number; ny: number; cellSize: number }
  fluid: string | Fluid
  solid: string | Solid
  inlet: { velocity: number; temperature: number }
  heat: { power: number }
  shapes?: { kind: CellKind; x: number; y: number; w: number; h: number }[]
  /** `ny` rows of `nx` characters, top row first: `.` fluid, `#` solid, `B` fixed, `H` heater. */
  cells?: string[]
  lighten?: { maxTemperature: number; removePerStep?: number; maxIterations?: number }
}

export interface Metrics {
  flow: { reynolds: number; steps: number; steady: boolean; resolved: boolean }
  /** Pa */
  pressureDrop: number
  /** W per metre of depth */
  pumpingPower: number
  /** °C */
  maxTemperature: number
  /** Column and row of the hottest cell, from the top-left corner. */
  hotSpot: [number, number]
  heaterTemperature: number
  outletTemperature: number
  /** K·m/W */
  thermalResistance: number
  /** Heat leaving with the flow over heat put in; 1 is a perfect balance. */
  energyBalance: number
  solidCells: number
  removableCells: number
  /** kg per metre of depth */
  mass: number
  warnings: string[]
}

export interface LightenStep {
  iteration: number
  solidCells: number
  mass: number
  maxTemperature: number
  pressureDrop: number
}

export interface LightenReport {
  before: Metrics
  after: Metrics
  /** Share of the mass removed, 0 to 1. */
  massSaved: number
  iterations: number
  stopped: string
  history: LightenStep[]
}

/** The starter case: a finned aluminium heat sink on a heated base, in a duct of air. */
export const exampleCase = heatsink as SimCase

/** Where the WebAssembly module is served from (resolved by the bundler). */
export const solverUrl = new URL('./generated/astra_thermal.wasm', import.meta.url)

/** Must match `ABI` in `crates/astra-thermal-wasm/src/lib.rs`. */
const ABI = 1

interface Exports {
  memory: WebAssembly.Memory
  abi(): number
  input(len: number): number
  output_ptr(): number
  output_len(): number
  load(): number
  nx(): number
  ny(): number
  step(n: number): void
  solve_heat(): void
  paint(i: number, j: number, kind: number): number
  refresh(): void
  cells_ptr(): number
  speed_ptr(): number
  temperature_ptr(): number
  metrics(): number
  case_json(): number
  lighten_start(): number
  lighten_tick(steps: number): number
  lighten_report(): number
  lighten_stop(): void
}

/** The fields of the running simulation, one entry per cell, top row first. */
export interface Fields {
  /** Index into {@link CELL_KINDS}. */
  cells: Uint8Array
  /** m/s */
  speed: Float32Array
  /** °C */
  temperature: Float32Array
}

/** One running simulation. */
export class Solver {
  private readonly x: Exports
  private readonly encoder = new TextEncoder()
  private readonly decoder = new TextDecoder()

  constructor(exports: WebAssembly.Exports) {
    this.x = exports as unknown as Exports
    if (typeof this.x.abi !== 'function' || this.x.abi() !== ABI) {
      throw new Error('The solver module is out of date. Rebuild it with `pnpm thermal:wasm`.')
    }
  }

  private output(): string {
    const bytes = new Uint8Array(this.x.memory.buffer, this.x.output_ptr(), this.x.output_len())
    return this.decoder.decode(bytes)
  }

  private check(ok: number): void {
    if (!ok) throw new Error(this.output())
  }

  /** Load a case. A case on the same grid keeps the flow that is running. Throws with the reason if invalid. */
  load(simCase: SimCase): void {
    const bytes = this.encoder.encode(JSON.stringify(simCase))
    const at = this.x.input(bytes.length)
    new Uint8Array(this.x.memory.buffer, at, bytes.length).set(bytes)
    this.check(this.x.load())
  }

  get nx(): number {
    return this.x.nx()
  }

  get ny(): number {
    return this.x.ny()
  }

  /** Advance the flow `n` time steps. */
  step(n: number): void {
    this.x.step(n)
  }

  /** Solve for temperature on the current flow. */
  solveHeat(): void {
    this.x.solve_heat()
  }

  /** Set one cell. Returns false when refused: outside the grid, or it would block the duct. */
  paint(i: number, j: number, kind: CellKind): boolean {
    return this.x.paint(i, j, CELL_KINDS.indexOf(kind)) === 1
  }

  /** The current fields. The arrays are views into the solver: read them before calling it again. */
  fields(): Fields {
    this.x.refresh()
    const n = this.nx * this.ny
    const buffer = this.x.memory.buffer
    return {
      cells: new Uint8Array(buffer, this.x.cells_ptr(), n),
      speed: new Float32Array(buffer, this.x.speed_ptr(), n),
      temperature: new Float32Array(buffer, this.x.temperature_ptr(), n),
    }
  }

  metrics(): Metrics {
    this.check(this.x.metrics())
    return JSON.parse(this.output()) as Metrics
  }

  /** The case with its current geometry written as `cells` rows. */
  case(): SimCase {
    this.check(this.x.case_json())
    return JSON.parse(this.output()) as SimCase
  }

  /** Begin lightening. Throws with the reason when the case cannot be lightened. */
  lightenStart(): void {
    this.check(this.x.lighten_start())
  }

  /** Advance lightening by about `steps` flow time steps. Returns true once it has finished. */
  lightenTick(steps: number): boolean {
    return this.x.lighten_tick(steps) === 1
  }

  /** The lightening report so far; null before the starting design has been checked. */
  lightenReport(): LightenReport | null {
    this.x.lighten_report()
    return JSON.parse(this.output()) as LightenReport | null
  }

  /** Stop lightening where it is. The part keeps the shape it has reached. */
  lightenStop(): void {
    this.x.lighten_stop()
  }
}

/** Start a solver from the module's bytes. */
export async function createSolver(wasm: BufferSource): Promise<Solver> {
  const { instance } = await WebAssembly.instantiate(wasm, {})
  return new Solver(instance.exports)
}

/** Fetch the bundled module and start a solver. It is fetched once per page; every call gets its own solver. */
export async function loadSolver(): Promise<Solver> {
  modulePromise ??= fetch(solverUrl)
    .then((res) => {
      if (!res.ok) throw new Error(`The solver could not be loaded (${res.status}).`)
      return res.arrayBuffer()
    })
    .then((bytes) => WebAssembly.compile(bytes))
    .catch((e) => {
      modulePromise = undefined
      throw e
    })
  const instance = await WebAssembly.instantiate(await modulePromise, {})
  return new Solver(instance.exports)
}

let modulePromise: Promise<WebAssembly.Module> | undefined
