import {
  type CellKind,
  exampleCase,
  type Fields,
  type LightenReport,
  loadSolver,
  type Metrics,
  type SimCase,
  type Solver,
} from '@astra/thermal'
import { colors } from '@astra/tokens'
import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { readStored, writeStored } from '../preferences'

/** Which field the canvas shows. */
export type FieldView = 'temperature' | 'speed'

export type LightenState = 'idle' | 'running' | 'done'

/** Where the last case is kept on this device, so a drawing survives leaving the screen. */
const STORE_KEY = 'astra.thermal.case'
/** Solver time a frame may use, in milliseconds; the steps per frame adapt to it. */
const FRAME_BUDGET_MS = 9
/** Frames between temperature solves and metric updates while the flow runs. */
const HEAT_EVERY = 12

type Rgb = [number, number, number]

function rgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1, 7), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/**
 * Canvas colours from the design tokens, for the theme and variant the document is in: the live CSS variable
 * when there is one, else the token's value for the theme.
 */
function palette() {
  const root = typeof document !== 'undefined' ? document.documentElement : null
  const theme = root?.dataset.theme === 'light' ? 'light' : 'dark'
  const style = root ? getComputedStyle(root) : null
  const pick = (name: keyof typeof colors) => {
    const live = style?.getPropertyValue(`--${name}`).trim() ?? ''
    return rgb(/^#[0-9a-f]{6}/i.test(live) ? live : colors[name][theme])
  }
  return {
    ground: pick('surface-sunken'),
    ink: pick('ink'),
    muted: pick('ink-muted'),
    warm: pick('warning'),
    hot: pick('danger'),
    solid: pick('line-strong'),
    fixed: pick('ink-muted'),
  }
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

const css = (c: Rgb) => `rgb(${c[0] | 0} ${c[1] | 0} ${c[2] | 0})`

/** The top of the temperature scale: the limit when there is one, so "red" always means "at the limit". */
export function scaleTop(simCase: SimCase, metrics: Metrics | null): number {
  const hottest = metrics?.maxTemperature ?? simCase.inlet.temperature
  return Math.max(simCase.lighten?.maxTemperature ?? hottest, hottest, simCase.inlet.temperature + 1e-6)
}

interface Drawing {
  field: HTMLCanvasElement
  image: ImageData
  speedTop: number
}

/** Draws the fields onto `canvas`: the field as colour, the part on top, and a mark on the hottest cell. */
function draw(
  canvas: HTMLCanvasElement,
  drawing: Drawing,
  fields: Fields,
  nx: number,
  ny: number,
  view: FieldView,
  low: number,
  top: number,
  hotSpot: [number, number] | null,
) {
  const ctx = canvas.getContext('2d')
  const off = drawing.field.getContext('2d')
  if (!ctx || !off) return
  const p = palette()
  const { cells, speed, temperature } = fields
  const data = drawing.image.data

  if (view === 'speed') {
    let fastest = 0
    for (let c = 0; c < speed.length; c++) fastest = Math.max(fastest, speed[c]!)
    // Ease the top of the scale down so the picture does not flicker with every vortex.
    drawing.speedTop = Math.max(fastest, drawing.speedTop * 0.98, 1e-9)
  }
  for (let c = 0; c < cells.length; c++) {
    let colour: Rgb
    if (view === 'temperature') {
      const t = Math.min(1, Math.max(0, (temperature[c]! - low) / (top - low)))
      colour = t < 0.5 ? mix(p.ground, p.warm, t * 2) : mix(p.warm, p.hot, t * 2 - 1)
    } else {
      colour = mix(p.ground, p.ink, Math.min(1, speed[c]! / drawing.speedTop))
    }
    data[4 * c] = colour[0]
    data[4 * c + 1] = colour[1]
    data[4 * c + 2] = colour[2]
    data[4 * c + 3] = 255
  }
  off.putImageData(drawing.image, 0, 0)

  // Size the canvas to whole device pixels per cell so edges stay sharp.
  const ratio = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const cell = Math.max(2, Math.round((canvas.clientWidth * ratio) / nx)) || 4
  if (canvas.width !== nx * cell || canvas.height !== ny * cell) {
    canvas.width = nx * cell
    canvas.height = ny * cell
  }
  ctx.imageSmoothingEnabled = true
  ctx.drawImage(drawing.field, 0, 0, canvas.width, canvas.height)

  const edge = Math.max(1, Math.round(cell / 5))
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const kind = cells[j * nx + i]!
      if (kind === 0) continue
      const [x, y] = [i * cell, j * cell]
      if (view === 'speed') {
        ctx.fillStyle = css(kind === 3 ? p.warm : kind === 2 ? p.fixed : p.solid)
        ctx.fillRect(x, y, cell, cell)
        continue
      }
      // Temperature view: the part keeps its temperature colour and gets an outline where it meets the fluid.
      ctx.fillStyle = css(kind === 1 ? p.ink : p.muted)
      if (i > 0 && cells[j * nx + i - 1] === 0) ctx.fillRect(x, y, edge, cell)
      if (i + 1 < nx && cells[j * nx + i + 1] === 0) ctx.fillRect(x + cell - edge, y, edge, cell)
      if (j > 0 && cells[(j - 1) * nx + i] === 0) ctx.fillRect(x, y, cell, edge)
      if (j + 1 < ny && cells[(j + 1) * nx + i] === 0) ctx.fillRect(x, y + cell - edge, cell, edge)
    }
  }
  if (view === 'temperature' && hotSpot) {
    const [x, y] = [hotSpot[0] * cell, hotSpot[1] * cell]
    ctx.strokeStyle = css(p.ink)
    ctx.lineWidth = edge
    ctx.strokeRect(x - cell, y - cell, cell * 3, cell * 3)
  }
}

function storedCase(): SimCase {
  try {
    const text = readStored(STORE_KEY)
    if (text) return JSON.parse(text) as SimCase
  } catch {
    // Fall through to the starter case.
  }
  return exampleCase
}

export interface ThermalSim {
  /** `loading` until the solver has started; `failed` when this device cannot run it. */
  status: 'loading' | 'ready' | 'failed'
  /** Why the solver or the last case could not be used. */
  problem: string | null
  /** A passing remark about the last action ("That would close the duct."). */
  notice: string | null
  /** The case as last loaded or changed. Its geometry is current after {@link ThermalSim.caseText}. */
  simCase: SimCase
  metrics: Metrics | null
  running: boolean
  setRunning: (running: boolean) => void
  view: FieldView
  setView: (view: FieldView) => void
  tool: CellKind
  setTool: (tool: CellKind) => void
  lightening: LightenState
  report: LightenReport | null
  canvasRef: RefObject<HTMLCanvasElement | null>
  /** Change settings of the case; the flow keeps running. Returns false, with `problem` set, if refused. */
  change: (edit: (simCase: SimCase) => SimCase) => boolean
  /** Replace the case with a case file's text. Returns false, with `problem` set, if it is not valid. */
  loadText: (text: string) => boolean
  /** Replace the case (an imported part). Returns false, with `problem` set, if it is not valid. */
  loadCase: (simCase: SimCase) => boolean
  /** The current case, with what has been drawn, as case-file text. */
  caseText: () => string
  /** Back to the starter case. */
  reset: () => void
  startLighten: () => void
  stopLighten: () => void
  /** Pointer handlers for the canvas: press and drag to draw with the current tool. */
  pointer: {
    onPointerDown: (e: PointerEvent<HTMLCanvasElement>) => void
    onPointerMove: (e: PointerEvent<HTMLCanvasElement>) => void
    onPointerUp: (e: PointerEvent<HTMLCanvasElement>) => void
  }
}

/**
 * Runs the fluid and heat solver for the Thermal design screen: loads it, steps it every frame, draws it, and
 * exposes the controls. Everything stays on this device; nothing here touches the workspace.
 */
export function useThermal(): ThermalSim {
  const [status, setStatus] = useState<ThermalSim['status']>('loading')
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [simCase, setSimCase] = useState<SimCase>(storedCase)
  const [metrics, setMetrics] = useState<Metrics | null>(null)
  const [running, setRunningState] = useState(true)
  const [view, setViewState] = useState<FieldView>('temperature')
  const [tool, setTool] = useState<CellKind>('solid')
  const [lightening, setLightening] = useState<LightenState>('idle')
  const [report, setReport] = useState<LightenReport | null>(null)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const solverRef = useRef<Solver | null>(null)
  // What the frame loop reads; refs so that changing them does not restart the loop.
  const live = useRef({ running: true, view: 'temperature' as FieldView, lightening: false, dirty: true })
  const caseRef = useRef(simCase)
  const painting = useRef(false)

  const adopt = useCallback((next: SimCase) => {
    caseRef.current = next
    setSimCase(next)
    writeStored(STORE_KEY, JSON.stringify(next))
  }, [])

  // Start the solver with the stored case, falling back to the starter case if that one no longer loads.
  useEffect(() => {
    let gone = false
    loadSolver().then(
      (solver) => {
        if (gone) return
        try {
          solver.load(caseRef.current)
        } catch {
          solver.load(exampleCase)
          adopt(exampleCase)
        }
        solverRef.current = solver
        setStatus('ready')
      },
      (e: unknown) => {
        if (gone) return
        setProblem(e instanceof Error ? e.message : String(e))
        setStatus('failed')
      },
    )
    return () => {
      gone = true
    }
  }, [adopt])

  // The frame loop: advance the solver within a time budget, then draw.
  useEffect(() => {
    if (status !== 'ready') return
    const solver = solverRef.current!
    let frame = 0
    let steps = 6
    let handle = 0
    let drawing: Drawing | null = null
    let hotSpot: [number, number] | null = null
    let top = scaleTop(caseRef.current, null)

    const tick = () => {
      handle = requestAnimationFrame(tick)
      const state = live.current
      const active = state.running || state.lightening
      if (!active && !state.dirty) return
      frame++

      if (active) {
        const started = performance.now()
        if (state.lightening) {
          if (solver.lightenTick(steps)) {
            state.lightening = false
            setReport(solver.lightenReport())
            setLightening('done')
          }
        } else {
          solver.step(steps)
        }
        const took = performance.now() - started
        steps = Math.min(80, Math.max(2, Math.round((steps * FRAME_BUDGET_MS) / Math.max(took, 0.5))))
      }

      if (state.dirty || frame % HEAT_EVERY === 0) {
        // While lightening, the run solves for temperature itself each time it checks a cut.
        if (!state.lightening) solver.solveHeat()
        const m = solver.metrics()
        hotSpot = m.hotSpot
        top = scaleTop(caseRef.current, m)
        setMetrics(m)
        if (state.lightening || state.dirty) setReport(solver.lightenReport())
      }
      state.dirty = false

      const canvas = canvasRef.current
      if (!canvas) return
      const { nx, ny } = solver
      if (!drawing || drawing.field.width !== nx || drawing.field.height !== ny) {
        const field = document.createElement('canvas')
        field.width = nx
        field.height = ny
        const ctx = field.getContext('2d')
        if (!ctx) return
        drawing = { field, image: ctx.createImageData(nx, ny), speedTop: 0 }
      }
      draw(
        canvas,
        drawing,
        solver.fields(),
        nx,
        ny,
        state.view,
        caseRef.current.inlet.temperature,
        top,
        hotSpot,
      )
    }
    handle = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(handle)
  }, [status])

  const setRunning = useCallback((next: boolean) => {
    live.current.running = next
    setRunningState(next)
  }, [])

  const setView = useCallback((next: FieldView) => {
    live.current.view = next
    live.current.dirty = true
    setViewState(next)
  }, [])

  const load = useCallback(
    (next: SimCase): boolean => {
      const solver = solverRef.current
      if (!solver) return false
      try {
        solver.load(next)
      } catch (e) {
        setProblem(e instanceof Error ? e.message : String(e))
        return false
      }
      // Loading ends any lightening run.
      live.current.lightening = false
      live.current.dirty = true
      setLightening('idle')
      setReport(null)
      setProblem(null)
      setNotice(null)
      adopt(solver.case())
      return true
    },
    [adopt],
  )

  const change = useCallback(
    (edit: (simCase: SimCase) => SimCase): boolean => {
      const solver = solverRef.current
      return solver ? load(edit(solver.case())) : false
    },
    [load],
  )

  const loadText = useCallback(
    (text: string): boolean => {
      let parsed: SimCase
      try {
        parsed = JSON.parse(text) as SimCase
      } catch {
        setProblem('That is not a case file: it is not valid JSON.')
        return false
      }
      return load(parsed)
    },
    [load],
  )

  const caseText = useCallback(() => {
    const solver = solverRef.current
    return JSON.stringify(solver ? solver.case() : caseRef.current, null, 2)
  }, [])

  const reset = useCallback(() => void load(exampleCase), [load])

  const startLighten = useCallback(() => {
    const solver = solverRef.current
    if (!solver) return
    try {
      solver.lightenStart()
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e))
      return
    }
    setProblem(null)
    setNotice(null)
    setReport(null)
    live.current.lightening = true
    setLightening('running')
  }, [])

  const stopLighten = useCallback(() => {
    const solver = solverRef.current
    if (!solver) return
    const last = solver.lightenReport()
    solver.lightenStop()
    live.current.lightening = false
    live.current.dirty = true
    // An empty reason marks a run the person ended themselves.
    setReport(last ? { ...last, stopped: '' } : null)
    setLightening(last && last.iterations > 0 ? 'done' : 'idle')
    adopt(solver.case())
  }, [adopt])

  // A finished run leaves a new shape: keep it.
  useEffect(() => {
    if (lightening === 'done' && solverRef.current) adopt(solverRef.current.case())
  }, [lightening, adopt])

  const paintAt = useCallback(
    (e: PointerEvent<HTMLCanvasElement>) => {
      const solver = solverRef.current
      if (!solver || live.current.lightening) return
      const box = e.currentTarget.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) return
      const i = Math.floor(((e.clientX - box.left) / box.width) * solver.nx)
      const j = Math.floor(((e.clientY - box.top) / box.height) * solver.ny)
      // A two-cell brush: one cell is too fine to draw with on a phone.
      let refused = false
      for (const [di, dj] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const) {
        if (i + di < solver.nx && j + dj < solver.ny && !solver.paint(i + di, j + dj, tool)) refused = true
      }
      setNotice(refused ? 'That would close the duct, so it was left open.' : null)
      live.current.dirty = true
    },
    [tool],
  )

  const pointer: ThermalSim['pointer'] = {
    onPointerDown: (e) => {
      painting.current = true
      e.currentTarget.setPointerCapture?.(e.pointerId)
      paintAt(e)
    },
    onPointerMove: (e) => {
      if (painting.current) paintAt(e)
    },
    onPointerUp: () => {
      if (!painting.current) return
      painting.current = false
      // The drawing changed the part: a finished run's report no longer describes it.
      if (solverRef.current) adopt(solverRef.current.case())
      setReport(null)
      setLightening('idle')
    },
  }

  return {
    status,
    problem,
    notice,
    simCase,
    metrics,
    running,
    setRunning,
    view,
    setView,
    tool,
    setTool,
    lightening,
    report,
    canvasRef,
    change,
    loadText,
    loadCase: load,
    caseText,
    reset,
    startLighten,
    stopLighten,
    pointer,
  }
}

// ── Formatting ─────────────────────────────────────────────────────────────

const number = (digits: number) =>
  new Intl.NumberFormat('en', { minimumFractionDigits: digits, maximumFractionDigits: digits })

/**
 * Where the hottest point stands against the limit. The live flow keeps moving, so the reading wanders
 * a little: within 2 % of the rise above the inlet temperature counts as at the limit.
 */
export function limitState(
  maxTemperature: number,
  limit: number,
  inletTemperature: number,
): 'under' | 'at' | 'over' {
  const band = Math.max(0.02 * (limit - inletTemperature), 0.1)
  if (maxTemperature > limit + band) return 'over'
  return maxTemperature < limit - band ? 'under' : 'at'
}

/** `56.9 °C` */
export const formatTemperature = (t: number) => `${number(1).format(t)} °C`
/** Three significant figures with a unit: `0.715 Pa`, `12.4 Pa`, `1,230 Pa`. */
export function formatQuantity(value: number, unit: string): string {
  const text = new Intl.NumberFormat('en', { maximumSignificantDigits: 3 }).format(value)
  return `${text} ${unit}`
}
/** `46.7 %` */
export const formatShare = (share: number) => `${number(1).format(share * 100)} %`
/** Duct size in millimetres: `32 × 12 mm`. */
export function formatDuct(simCase: SimCase): string {
  const mm = (cells: number) => Number((cells * simCase.grid.cellSize * 1000).toPrecision(3))
  return `${mm(simCase.grid.nx)} × ${mm(simCase.grid.ny)} mm`
}
