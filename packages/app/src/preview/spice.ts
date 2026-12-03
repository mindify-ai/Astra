/**
 * A small SPICE-compatible circuit simulator: parses a netlist (R, C, L, V, I, D and `.model`, `.tran`, `.op`,
 * `.ic`) and solves it with modified nodal analysis. Transient analysis integrates with the trapezoidal rule,
 * and diodes converge by Newton–Raphson with junction-voltage limiting, as SPICE does. Dense matrices: it is
 * meant for the tens-of-nodes circuits people keep beside their firmware, not for full-chip netlists.
 */

export type Waveform =
  | { type: 'dc'; value: number }
  | { type: 'pulse'; v1: number; v2: number; td: number; tr: number; tf: number; pw: number; per: number }
  | { type: 'sin'; vo: number; va: number; freq: number; td: number; theta: number }
  | { type: 'pwl'; points: [number, number][] }

export type Element =
  | { kind: 'R'; name: string; a: string; b: string; value: number }
  | { kind: 'C'; name: string; a: string; b: string; value: number; ic: number | null }
  | { kind: 'L'; name: string; a: string; b: string; value: number; ic: number | null }
  | { kind: 'V' | 'I'; name: string; a: string; b: string; wave: Waveform }
  | { kind: 'D'; name: string; a: string; b: string; model: DiodeModel }

export interface DiodeModel {
  is: number
  n: number
}

export interface Netlist {
  title: string
  elements: Element[]
  /** Every node except ground, in order of first use. */
  nodes: string[]
  tran: { step: number; stop: number; start: number; maxStep: number | null } | null
  op: boolean
  ic: Map<string, number>
  warnings: string[]
}

const SUFFIX: Record<string, number> = {
  t: 1e12,
  g: 1e9,
  meg: 1e6,
  k: 1e3,
  m: 1e-3,
  mil: 25.4e-6,
  u: 1e-6,
  µ: 1e-6,
  n: 1e-9,
  p: 1e-12,
  f: 1e-15,
}

/** A SPICE number: `4.7k`, `10meg`, `100n`, `1e-3`, `2.2uF` (trailing units are ignored). */
export function spiceNumber(token: string): number {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|mil|[tgkmuµnpf])?/i.exec(token.trim())
  if (!m) throw new Error(`Not a number: ${token}`)
  const base = Number.parseFloat(m[1] as string)
  const suffix = m[2]?.toLowerCase()
  return suffix ? base * (SUFFIX[suffix] ?? 1) : base
}

const isGround = (n: string) => n === '0' || n.toLowerCase() === 'gnd'
const normNode = (n: string) => (isGround(n) ? '0' : n)

function parseWave(tokens: string[]): Waveform {
  const text = tokens.join(' ')
  const fn = /(pulse|sin|pwl)\s*\(([^)]*)\)/i.exec(text)
  if (fn) {
    const args = (fn[2] as string)
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(spiceNumber)
    const at = (i: number, d = 0) => args[i] ?? d
    switch ((fn[1] as string).toLowerCase()) {
      case 'pulse':
        return {
          type: 'pulse',
          v1: at(0),
          v2: at(1),
          td: at(2),
          tr: at(3, 1e-9),
          tf: at(4, 1e-9),
          pw: at(5, Number.POSITIVE_INFINITY),
          per: at(6, Number.POSITIVE_INFINITY),
        }
      case 'sin':
        return { type: 'sin', vo: at(0), va: at(1), freq: at(2, 1), td: at(3), theta: at(4) }
      default: {
        const points: [number, number][] = []
        for (let i = 0; i + 1 < args.length; i += 2) points.push([args[i] as number, args[i + 1] as number])
        return { type: 'pwl', points }
      }
    }
  }
  const rest = tokens.filter((t) => !/^(ac|dc)$/i.test(t))
  const dcAt = tokens.findIndex((t) => /^dc$/i.test(t))
  const value = dcAt >= 0 ? tokens[dcAt + 1] : rest[0]
  return { type: 'dc', value: value ? spiceNumber(value) : 0 }
}

/** The source's value at time t (seconds). */
export function waveAt(w: Waveform, t: number): number {
  switch (w.type) {
    case 'dc':
      return w.value
    case 'pulse': {
      if (t < w.td) return w.v1
      let local = t - w.td
      if (Number.isFinite(w.per) && w.per > 0) local %= w.per
      if (local < w.tr) return w.v1 + ((w.v2 - w.v1) * local) / w.tr
      if (local < w.tr + w.pw) return w.v2
      if (local < w.tr + w.pw + w.tf) return w.v2 + ((w.v1 - w.v2) * (local - w.tr - w.pw)) / w.tf
      return w.v1
    }
    case 'sin': {
      if (t < w.td) return w.vo
      const local = t - w.td
      return w.vo + w.va * Math.exp(-local * w.theta) * Math.sin(2 * Math.PI * w.freq * local)
    }
    case 'pwl': {
      const p = w.points
      if (p.length === 0) return 0
      if (t <= (p[0] as [number, number])[0]) return (p[0] as [number, number])[1]
      for (let i = 1; i < p.length; i++) {
        const [t1, v1] = p[i] as [number, number]
        const [t0, v0] = p[i - 1] as [number, number]
        if (t <= t1) return t1 === t0 ? v1 : v0 + ((v1 - v0) * (t - t0)) / (t1 - t0)
      }
      return (p[p.length - 1] as [number, number])[1]
    }
  }
}

/** Parses a SPICE netlist. The first line is the title, as in SPICE. */
export function parseNetlist(source: string): Netlist {
  const raw = source.split(/\r?\n/)
  const lines: string[] = []
  for (const [i, line] of raw.entries()) {
    const text = line.replace(/[;$].*$/, '').trimEnd()
    if (i === 0) continue
    if (/^\s*\+/.test(text) && lines.length > 0) lines[lines.length - 1] += ` ${text.replace(/^\s*\+/, '')}`
    else lines.push(text)
  }
  const net: Netlist = {
    title: (raw[0] ?? '').trim(),
    elements: [],
    nodes: [],
    tran: null,
    op: false,
    ic: new Map(),
    warnings: [],
  }
  const models = new Map<string, DiodeModel>()
  const pendingDiodes: { name: string; a: string; b: string; model: string }[] = []
  const seen = new Set<string>()
  const use = (n: string) => {
    const node = normNode(n)
    if (node !== '0' && !seen.has(node)) {
      seen.add(node)
      net.nodes.push(node)
    }
    return node
  }

  for (const line of lines) {
    const text = line.trim()
    if (!text || text.startsWith('*')) continue
    const tokens = text.split(/\s+/)
    const first = (tokens[0] as string).toLowerCase()
    if (first.startsWith('.')) {
      const args = tokens.slice(1)
      if (first === '.tran') {
        if (args.length < 2) throw new Error('.tran needs a step and a stop time')
        const nums = args.filter((a) => !/^uic$/i.test(a)).map(spiceNumber)
        net.tran = {
          step: nums[0] as number,
          stop: nums[1] as number,
          start: nums[2] ?? 0,
          maxStep: nums[3] ?? null,
        }
      } else if (first === '.op') net.op = true
      else if (first === '.model') {
        const name = (args[0] ?? '').toLowerCase()
        const body = args.slice(1).join(' ')
        if (/^d\b|^d\s*\(/i.test(body)) {
          const param = (key: string, d: number) => {
            const m = new RegExp(`\\b${key}\\s*=\\s*([^\\s,)]+)`, 'i').exec(body)
            return m ? spiceNumber(m[1] as string) : d
          }
          models.set(name, { is: param('is', 1e-14), n: param('n', 1) })
        } else net.warnings.push(`.model ${args[0]}: only diode (D) models are simulated`)
      } else if (first === '.ic') {
        for (const m of args.join(' ').matchAll(/v\(\s*([^)\s]+)\s*\)\s*=\s*([^\s]+)/gi)) {
          net.ic.set(normNode(m[1] as string), spiceNumber(m[2] as string))
        }
      } else if (first === '.end' || first === '.ends') {
        if (first === '.end') break
      } else if (
        !['.print', '.plot', '.probe', '.options', '.option', '.control', '.endc', '.title'].includes(first)
      ) {
        net.warnings.push(`${tokens[0]} is not simulated`)
      }
      continue
    }
    const name = tokens[0] as string
    const kind = name[0]?.toUpperCase()
    if (tokens.length < 3) throw new Error(`${name}: needs two nodes`)
    const a = tokens[1] as string
    const b = tokens[2] as string
    const ic = () => {
      const m = /\bic\s*=\s*(\S+)/i.exec(tokens.slice(3).join(' '))
      return m ? spiceNumber(m[1] as string) : null
    }
    switch (kind) {
      case 'R':
      case 'C':
      case 'L': {
        const v = tokens[3]
        if (!v) throw new Error(`${name}: needs a value`)
        const value = spiceNumber(v)
        if (!(value > 0)) throw new Error(`${name}: value must be positive`)
        if (kind === 'R') net.elements.push({ kind, name, a: use(a), b: use(b), value })
        else net.elements.push({ kind, name, a: use(a), b: use(b), value, ic: ic() })
        break
      }
      case 'V':
      case 'I':
        net.elements.push({ kind, name, a: use(a), b: use(b), wave: parseWave(tokens.slice(3)) })
        break
      case 'D':
        pendingDiodes.push({ name, a: use(a), b: use(b), model: (tokens[3] ?? '').toLowerCase() })
        break
      default:
        net.warnings.push(`${name}: ${kind ?? '?'} elements are not simulated`)
    }
  }
  for (const d of pendingDiodes) {
    const model = models.get(d.model)
    if (!model && d.model) net.warnings.push(`${d.name}: no .model ${d.model}; using a default diode`)
    net.elements.push({ kind: 'D', name: d.name, a: d.a, b: d.b, model: model ?? { is: 1e-14, n: 1 } })
  }
  if (net.elements.length === 0) throw new Error('No circuit elements found')
  return net
}

// ── Solver ─────────────────────────────────────────────────────────────────

const VT = 0.025852 // thermal voltage at 300 K
const GMIN = 1e-12

/** Solves A x = b in place by Gaussian elimination with partial pivoting. */
export function solveLinear(A: Float64Array[], b: Float64Array): Float64Array {
  const n = b.length
  for (let col = 0; col < n; col++) {
    let pivot = col
    let best = Math.abs((A[col] as Float64Array)[col] as number)
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs((A[r] as Float64Array)[col] as number)
      if (v > best) {
        best = v
        pivot = r
      }
    }
    if (best < 1e-18)
      throw new Error(
        'The circuit has no unique solution: check for a loop of voltage sources or a node with no path to ground',
      )
    if (pivot !== col) {
      ;[A[col], A[pivot]] = [A[pivot] as Float64Array, A[col] as Float64Array]
      ;[b[col], b[pivot]] = [b[pivot] as number, b[col] as number]
    }
    const pr = A[col] as Float64Array
    const pv = pr[col] as number
    for (let r = col + 1; r < n; r++) {
      const row = A[r] as Float64Array
      const f = (row[col] as number) / pv
      if (f === 0) continue
      for (let c = col; c < n; c++) row[c] = (row[c] as number) - f * (pr[c] as number)
      b[r] = (b[r] as number) - f * (b[col] as number)
    }
  }
  const x = new Float64Array(n)
  for (let r = n - 1; r >= 0; r--) {
    const row = A[r] as Float64Array
    let s = b[r] as number
    for (let c = r + 1; c < n; c++) s -= (row[c] as number) * (x[c] as number)
    x[r] = s / (row[r] as number)
  }
  return x
}

export interface Signal {
  name: string
  unit: 'V' | 'A'
  values: Float64Array
}

export interface SimResult {
  /** Operating point: every node voltage and voltage-source/inductor current at t = 0. */
  op: { name: string; unit: 'V' | 'A'; value: number }[]
  /** Transient waveforms, when the netlist has a `.tran`. */
  time: Float64Array | null
  signals: Signal[]
  steps: number
  warnings: string[]
}

interface Mna {
  size: number
  index: Map<string, number>
  branch: Map<string, number>
}

function layout(net: Netlist): Mna {
  const index = new Map<string, number>()
  for (const [i, n] of net.nodes.entries()) index.set(n, i)
  const branch = new Map<string, number>()
  let k = net.nodes.length
  for (const e of net.elements) if (e.kind === 'V' || e.kind === 'L') branch.set(e.name, k++)
  return { size: k, index, branch }
}

/** SPICE's junction-voltage limiting, which keeps Newton steps out of exp() overflow. */
function limitJunction(vnew: number, vold: number, nvt: number, is: number): number {
  const vcrit = nvt * Math.log(nvt / (Math.SQRT2 * is))
  if (vnew > vcrit && Math.abs(vnew - vold) > 2 * nvt) {
    if (vold > 0) {
      const arg = 1 + (vnew - vold) / nvt
      return arg > 0 ? vold + nvt * Math.log(arg) : vcrit
    }
    return nvt * Math.log(vnew / nvt)
  }
  return vnew
}

interface StepState {
  /** Previous solution, for companion models (null at the DC operating point). */
  prev: Float64Array | null
  /** Each capacitor's current at the previous step (trapezoidal companion). */
  capCurrent: Map<string, number>
  h: number
  t: number
  /** Backward Euler for the first step after a discontinuity, trapezoidal after. */
  euler: boolean
}

function solveAt(net: Netlist, mna: Mna, st: StepState, guess: Float64Array): Float64Array {
  const { size, index, branch } = mna
  const vOf = (x: Float64Array, n: string) => (n === '0' ? 0 : (x[index.get(n) as number] as number))
  let x: Float64Array = guess.slice()
  const diodeV = new Map<string, number>()
  for (const e of net.elements) if (e.kind === 'D') diodeV.set(e.name, vOf(x, e.a) - vOf(x, e.b))
  const hasDiode = diodeV.size > 0

  for (let iter = 0; iter < 200; iter++) {
    const A = Array.from({ length: size }, () => new Float64Array(size))
    const b = new Float64Array(size)
    const stamp = (r: number | undefined, c: number | undefined, v: number) => {
      if (r === undefined || c === undefined) return
      ;(A[r] as Float64Array)[c] = ((A[r] as Float64Array)[c] as number) + v
    }
    const inject = (r: number | undefined, v: number) => {
      if (r !== undefined) b[r] = (b[r] as number) + v
    }
    const conductance = (a: string, bn: string, g: number) => {
      const i = index.get(a)
      const j = index.get(bn)
      stamp(i, i, g)
      stamp(j, j, g)
      stamp(i, j, -g)
      stamp(j, i, -g)
    }
    /** A current source pushing `cur` from node a, through itself, into node b. */
    const current = (a: string, bn: string, cur: number) => {
      inject(index.get(a), -cur)
      inject(index.get(bn), cur)
    }
    for (let i = 0; i < net.nodes.length; i++) stamp(i, i, GMIN)

    for (const e of net.elements) {
      switch (e.kind) {
        case 'R':
          conductance(e.a, e.b, 1 / e.value)
          break
        case 'C': {
          if (!st.prev) break // open at DC
          const vPrev = vOf(st.prev, e.a) - vOf(st.prev, e.b)
          if (st.euler) {
            const g = e.value / st.h
            conductance(e.a, e.b, g)
            current(e.b, e.a, g * vPrev)
          } else {
            const g = (2 * e.value) / st.h
            conductance(e.a, e.b, g)
            current(e.b, e.a, g * vPrev + (st.capCurrent.get(e.name) ?? 0))
          }
          break
        }
        case 'L': {
          const k = branch.get(e.name) as number
          const i = index.get(e.a)
          const j = index.get(e.b)
          stamp(i, k, 1)
          stamp(j, k, -1)
          stamp(k, i, 1)
          stamp(k, j, -1)
          if (st.prev) {
            const iPrev = st.prev[k] as number
            if (st.euler) {
              stamp(k, k, -e.value / st.h)
              inject(k, (-e.value / st.h) * iPrev)
            } else {
              const vPrev = vOf(st.prev, e.a) - vOf(st.prev, e.b)
              stamp(k, k, (-2 * e.value) / st.h)
              inject(k, ((-2 * e.value) / st.h) * iPrev - vPrev)
            }
          }
          // At DC the row reads v(a) − v(b) = 0: a short.
          break
        }
        case 'V': {
          const k = branch.get(e.name) as number
          const i = index.get(e.a)
          const j = index.get(e.b)
          stamp(i, k, 1)
          stamp(j, k, -1)
          stamp(k, i, 1)
          stamp(k, j, -1)
          inject(k, waveAt(e.wave, st.t))
          break
        }
        case 'I':
          current(e.a, e.b, waveAt(e.wave, st.t))
          break
        case 'D': {
          const nvt = e.model.n * VT
          const vd = Math.min(diodeV.get(e.name) ?? 0, 2)
          const ex = Math.exp(vd / nvt)
          const id = e.model.is * (ex - 1)
          const gd = (e.model.is / nvt) * ex + GMIN
          conductance(e.a, e.b, gd)
          current(e.a, e.b, id - gd * vd)
          break
        }
      }
    }
    // Initial conditions hold nodes at the DC point, as SPICE's .ic does.
    if (!st.prev) {
      for (const [node, v] of net.ic) {
        const i = index.get(node)
        if (i === undefined) continue
        const g = 1e9
        stamp(i, i, g)
        inject(i, g * v)
      }
    }
    const next = solveLinear(A, b)
    if (!hasDiode) return next
    let converged = true
    for (let i = 0; i < size; i++) {
      if (Math.abs((next[i] as number) - (x[i] as number)) > 1e-6 + 1e-4 * Math.abs(next[i] as number)) {
        converged = false
        break
      }
    }
    for (const e of net.elements) {
      if (e.kind !== 'D') continue
      const nvt = e.model.n * VT
      const old = diodeV.get(e.name) ?? 0
      const raw = vOf(next, e.a) - vOf(next, e.b)
      const limited = limitJunction(raw, old, nvt, e.model.is)
      if (Math.abs(limited - old) > 1e-6) converged = false
      diodeV.set(e.name, limited)
    }
    x = next
    if (converged && iter > 0) return x
  }
  throw new Error(`The circuit did not converge at t = ${st.t.toExponential(3)} s`)
}

function capCurrents(net: Netlist, mna: Mna, st: StepState, x: Float64Array, out: Map<string, number>) {
  const vOf = (v: Float64Array, n: string) => (n === '0' ? 0 : (v[mna.index.get(n) as number] as number))
  for (const e of net.elements) {
    if (e.kind !== 'C') continue
    if (!st.prev) {
      out.set(e.name, 0)
      continue
    }
    const dv = vOf(x, e.a) - vOf(x, e.b) - (vOf(st.prev, e.a) - vOf(st.prev, e.b))
    const was = st.capCurrent.get(e.name) ?? 0
    out.set(e.name, st.euler ? (e.value * dv) / st.h : (2 * e.value * dv) / st.h - was)
  }
}

/** Time points where a source changes slope, so the stepper lands on them instead of smearing an edge. */
function breakpoints(net: Netlist, stop: number): number[] {
  const out = new Set<number>()
  for (const e of net.elements) {
    if ((e.kind !== 'V' && e.kind !== 'I') || e.wave.type === 'dc' || e.wave.type === 'sin') continue
    const w = e.wave
    if (w.type === 'pwl') {
      for (const [t] of w.points) if (t > 0 && t < stop) out.add(t)
      continue
    }
    const edges = [0, w.tr, w.tr + w.pw, w.tr + w.pw + w.tf]
    const per = Number.isFinite(w.per) && w.per > 0 ? w.per : stop + 1
    for (let base = w.td; base < stop && out.size < 4000; base += per) {
      for (const d of edges) {
        const t = base + d
        if (t > 0 && t < stop && Number.isFinite(t)) out.add(t)
      }
    }
  }
  return [...out].sort((a, b) => a - b)
}

/** Simulates the netlist: the operating point, then the transient analysis when there is one. */
export function simulate(net: Netlist, { maxPoints = 4000 } = {}): SimResult {
  const mna = layout(net)
  const st: StepState = { prev: null, capCurrent: new Map(), h: 0, t: 0, euler: true }
  const x0 = solveAt(net, mna, st, new Float64Array(mna.size))
  const op: SimResult['op'] = [
    ...net.nodes.map((n) => ({
      name: `V(${n})`,
      unit: 'V' as const,
      value: x0[mna.index.get(n) as number] as number,
    })),
    ...[...mna.branch].map(([name, k]) => ({
      name: `I(${name})`,
      unit: 'A' as const,
      value: x0[k] as number,
    })),
  ]
  const result: SimResult = { op, time: null, signals: [], steps: 0, warnings: [...net.warnings] }
  const tran = net.tran
  if (!tran) return result
  if (!(tran.stop > 0)) throw new Error('.tran stop time must be positive')

  let h = Math.min(tran.step > 0 ? tran.step : tran.stop / 1000, tran.maxStep ?? Number.POSITIVE_INFINITY)
  const most = 200_000
  if (tran.stop / h > most) {
    h = tran.stop / most
    result.warnings.push(`.tran step raised to ${h.toExponential(2)} s to stay under ${most} steps`)
  }
  const stops = breakpoints(net, tran.stop)
  const times: number[] = []
  const rows: Float64Array[] = []
  const keep = (t: number, x: Float64Array) => {
    if (t + 1e-15 >= tran.start) {
      times.push(t)
      rows.push(x)
    }
  }
  keep(0, x0)
  let x = x0
  st.prev = x0
  capCurrents(net, mna, { ...st, prev: null }, x0, st.capCurrent)
  let t = 0
  let next = 0
  let euler = true
  while (t < tran.stop - 1e-15) {
    while (next < stops.length && (stops[next] as number) <= t + 1e-15) next++
    const bp = stops[next]
    let step = Math.min(h, tran.stop - t)
    let atBreak = false
    if (bp !== undefined && t + step > bp - 1e-15) {
      step = bp - t
      atBreak = true
    }
    let solved: Float64Array | null = null
    for (let tries = 0; tries < 12 && !solved; tries++) {
      try {
        solved = solveAt(net, mna, { ...st, h: step, t: t + step, euler }, x)
      } catch (err) {
        if (tries === 11) throw err
        step /= 4
        atBreak = false
      }
    }
    const xs = solved as Float64Array
    const nextCurrents = new Map<string, number>()
    capCurrents(net, mna, { ...st, h: step, euler }, xs, nextCurrents)
    t += step
    st.capCurrent = nextCurrents
    st.prev = xs
    x = xs
    keep(t, xs)
    result.steps++
    // After a source edge, one backward Euler step damps the trapezoidal rule's ringing.
    euler = atBreak
  }

  // Thin to at most maxPoints, keeping the first and last.
  const stride = Math.max(1, Math.ceil(times.length / maxPoints))
  const picks: number[] = []
  for (let i = 0; i < times.length; i += stride) picks.push(i)
  if (picks[picks.length - 1] !== times.length - 1) picks.push(times.length - 1)
  result.time = Float64Array.from(picks, (i) => times[i] as number)
  const column = (k: number) => Float64Array.from(picks, (i) => (rows[i] as Float64Array)[k] as number)
  result.signals = [
    ...net.nodes.map((n) => ({
      name: `V(${n})`,
      unit: 'V' as const,
      values: column(mna.index.get(n) as number),
    })),
    ...[...mna.branch].map(([name, k]) => ({ name: `I(${name})`, unit: 'A' as const, values: column(k) })),
  ]
  return result
}

/** Formats a value with an engineering suffix: 4.70k, 12.0m, 1.00µ. */
export function engineering(value: number, unit = ''): string {
  if (value === 0 || !Number.isFinite(value))
    return `${value === 0 ? '0' : String(value)}${unit ? ` ${unit}` : ''}`
  const steps: [number, string][] = [
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'µ'],
    [1e-9, 'n'],
    [1e-12, 'p'],
    [1e-15, 'f'],
  ]
  const abs = Math.abs(value)
  const [scale, prefix] = steps.find(([s]) => abs >= s * 0.9995) ?? [1e-15, 'f']
  const scaled = value / scale
  const digits = Math.abs(scaled) >= 100 ? 0 : Math.abs(scaled) >= 10 ? 1 : 2
  return `${scaled.toFixed(digits)} ${prefix}${unit}`.trim()
}
