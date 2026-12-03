/**
 * A netlist as the previews draw it, whatever file it came from (EDIF, a KiCad XML export): the top-level
 * ports, the instances with their pins, and the nets joining them. `layoutDesign` arranges it left to right
 * by signal flow, as a block diagram.
 */
import { type Bounds, emptyBounds, grow, type Pt } from './geom2d'

export type Direction = 'input' | 'output' | 'inout'

export interface DesignPin {
  name: string
  direction: Direction
}
export interface DesignInstance {
  name: string
  /** The cell, part or symbol this is an instance of. */
  cell: string
  pins: DesignPin[]
  /** A component value ("10k"), when the format has one. */
  value: string | null
}
export interface DesignNet {
  name: string
  /** `instance` is null for a top-level port. */
  pins: { instance: string | null; pin: string }[]
}
export interface Design {
  name: string
  /** The source format, for the preview's label: "EDIF", "KICAD NETLIST XML". */
  format: string
  ports: DesignPin[]
  instances: DesignInstance[]
  nets: DesignNet[]
  /** How many cell or part definitions the file holds, and its libraries. */
  cells: number
  libraries: string[]
}

// ── Layout ─────────────────────────────────────────────────────────────────

export interface PlacedPin {
  name: string
  side: 'left' | 'right'
  /** Where a wire meets the pin. */
  at: Pt
}
export interface PlacedNode {
  id: string
  kind: 'instance' | 'port'
  name: string
  cell: string
  value: string | null
  direction: Direction | null
  x: number
  y: number
  w: number
  h: number
  pins: PlacedPin[]
}
export interface PlacedNet {
  name: string
  /** One polyline per connection from the net's driver to another pin. */
  wires: Pt[][]
  pins: number
}
export interface DesignLayout {
  nodes: PlacedNode[]
  nets: PlacedNet[]
  bounds: Bounds
}

const PITCH = 16
const HEADER = 34
const PORT_H = 20
const ROW_GAP = 28
const STUB = 10
/** The spacing of the lanes wires turn in, and how many a gap holds before they share. */
const LANE = 6
const MAX_LANES = 12
/** Above this the diagram would be unreadable (and slow); the preview lists the netlist instead. */
export const MAX_DRAWN_INSTANCES = 400

const instanceId = (name: string) => `i:${name}`
const portId = (name: string) => `p:${name}`

/** Which side each pin sits on: inputs left, outputs right, and bidirectional pins shared between them. */
function sides(pins: DesignPin[]): ('left' | 'right')[] {
  const out: ('left' | 'right')[] = pins.map((p) => (p.direction === 'output' ? 'right' : 'left'))
  if (pins.length > 1 && pins.every((p) => p.direction === 'inout')) {
    const half = Math.ceil(pins.length / 2)
    for (let i = half; i < pins.length; i++) out[i] = 'right'
  }
  return out
}

export function layoutDesign(design: Design): DesignLayout {
  const nodes = new Map<string, PlacedNode>()
  const longest = Math.max(
    8,
    ...design.instances.map((i) =>
      Math.max(i.name.length, i.cell.length + (i.value ? i.value.length + 1 : 0)),
    ),
    ...design.instances.map((i) => {
      const side = sides(i.pins)
      const widest = (s: 'left' | 'right') =>
        Math.max(0, ...i.pins.filter((_, k) => side[k] === s).map((p) => p.name.length))
      return widest('left') + widest('right') + 3
    }),
  )
  const boxW = Math.min(260, Math.max(96, longest * 7 + 20))
  const portW = Math.min(200, Math.max(48, Math.max(0, ...design.ports.map((p) => p.name.length)) * 7 + 22))

  for (const p of design.ports) {
    nodes.set(portId(p.name), {
      id: portId(p.name),
      kind: 'port',
      name: p.name,
      cell: '',
      value: null,
      direction: p.direction,
      x: 0,
      y: 0,
      w: portW,
      h: PORT_H,
      // A port's one pin faces into the design: an input drives from its right edge.
      pins: [{ name: p.name, side: p.direction === 'output' ? 'left' : 'right', at: { x: 0, y: 0 } }],
    })
  }
  for (const inst of design.instances) {
    const side = sides(inst.pins)
    const left = side.filter((s) => s === 'left').length
    const right = side.length - left
    nodes.set(instanceId(inst.name), {
      id: instanceId(inst.name),
      kind: 'instance',
      name: inst.name,
      cell: inst.cell,
      value: inst.value,
      direction: null,
      x: 0,
      y: 0,
      w: boxW,
      h: HEADER + Math.max(left, right, 1) * PITCH + 6,
      pins: inst.pins.map((p, k) => ({
        name: p.name,
        side: side[k] as 'left' | 'right',
        at: { x: 0, y: 0 },
      })),
    })
  }

  // Signal flow: an edge from each net's driver to every other node on it.
  const directionOf = new Map<string, Direction>()
  for (const p of design.ports) directionOf.set(`${portId(p.name)}/${p.name}`, p.direction)
  for (const i of design.instances)
    for (const p of i.pins) directionOf.set(`${instanceId(i.name)}/${p.name}`, p.direction)
  const nodeOf = (pin: DesignNet['pins'][number]) =>
    pin.instance === null ? portId(pin.pin) : instanceId(pin.instance)
  const drives = (pin: DesignNet['pins'][number]) => {
    const d = directionOf.get(`${nodeOf(pin)}/${pin.pin}`)
    return pin.instance === null ? d === 'input' : d === 'output'
  }
  const driverOf = (net: DesignNet) => net.pins.find(drives) ?? net.pins[0]
  const next = new Map<string, Set<string>>()
  for (const id of nodes.keys()) next.set(id, new Set())
  for (const net of design.nets) {
    const driver = driverOf(net)
    if (!driver || !nodes.has(nodeOf(driver))) continue
    for (const pin of net.pins) {
      const to = nodeOf(pin)
      if (pin !== driver && to !== nodeOf(driver) && nodes.has(to)) next.get(nodeOf(driver))?.add(to)
    }
  }

  // Longest-path layers, ignoring the edges that close a loop (found depth-first).
  const layer = new Map<string, number>()
  const state = new Map<string, 'open' | 'done'>()
  const order: string[] = []
  const back = new Set<string>()
  const visit = (start: string) => {
    const stack: { id: string; rest: string[] }[] = [{ id: start, rest: [...(next.get(start) ?? [])] }]
    state.set(start, 'open')
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { id: string; rest: string[] }
      const to = top.rest.shift()
      if (to === undefined) {
        state.set(top.id, 'done')
        order.push(top.id)
        stack.pop()
      } else if (state.get(to) === 'open') back.add(`${top.id}>${to}`)
      else if (!state.has(to)) {
        state.set(to, 'open')
        stack.push({ id: to, rest: [...(next.get(to) ?? [])] })
      }
    }
  }
  for (const id of nodes.keys()) if (!state.has(id)) visit(id)
  // Inputs take the first column, so instances start in the second when the design has any.
  const first = design.ports.some((p) => p.direction !== 'output') ? 1 : 0
  for (const n of nodes.values()) layer.set(n.id, n.kind === 'instance' ? first : 0)
  for (const id of order.reverse()) {
    const at = layer.get(id) ?? 0
    layer.set(id, at)
    for (const to of next.get(id) ?? []) {
      if (!back.has(`${id}>${to}`)) layer.set(to, Math.max(layer.get(to) ?? 0, at + 1))
    }
  }
  // Inputs stay in the first column, and outputs get a column of their own at the far right.
  let last = 0
  for (const n of nodes.values()) {
    if (n.kind === 'port' && n.direction !== 'output') layer.set(n.id, 0)
    else if (n.kind === 'instance') last = Math.max(last, layer.get(n.id) ?? 0)
  }
  for (const n of nodes.values()) if (n.kind === 'port' && n.direction === 'output') layer.set(n.id, last + 1)

  // A part with no pin directions (a resistor, a connector) has nothing to say which way it faces, so
  // face each pin towards what it connects to: earlier columns on the left, later ones on the right.
  const undirected = new Set(
    design.instances
      .filter((i) => i.pins.every((p) => p.direction === 'inout'))
      .map((i) => instanceId(i.name)),
  )
  if (undirected.size > 0) {
    const reach = new Map<string, number[]>()
    for (const net of design.nets) {
      for (const pin of net.pins) {
        const id = nodeOf(pin)
        if (!undirected.has(id)) continue
        const others = net.pins.filter((o) => nodeOf(o) !== id).map((o) => layer.get(nodeOf(o)) ?? 0)
        reach.set(`${id}/${pin.pin}`, [...(reach.get(`${id}/${pin.pin}`) ?? []), ...others])
      }
    }
    for (const id of undirected) {
      const node = nodes.get(id) as PlacedNode
      const own = layer.get(id) ?? 0
      for (const pin of node.pins) {
        const others = reach.get(`${id}/${pin.name}`) ?? []
        if (others.length === 0) continue
        const mean = others.reduce((a, b) => a + b, 0) / others.length
        if (mean !== own) pin.side = mean > own ? 'right' : 'left'
      }
      const left = node.pins.filter((p) => p.side === 'left').length
      node.h = HEADER + Math.max(left, node.pins.length - left, 1) * PITCH + 6
    }
  }

  // Order each column by where its nodes' neighbours sit in the column before, then stack it.
  const columns: PlacedNode[][] = []
  for (const n of nodes.values()) {
    const at = layer.get(n.id) ?? 0
    columns[at] ??= []
    columns[at]?.push(n)
  }
  const previous = new Map<string, string[]>()
  for (const [from, tos] of next) for (const to of tos) previous.set(to, [...(previous.get(to) ?? []), from])
  // Each net turns in a lane of its own, in the gap beside its driver; count them so the gaps fit.
  const lanes = new Map<string, number>()
  const laneOf = new Map<DesignNet, number>()
  const sideOf = (pin: DesignNet['pins'][number]) =>
    nodes.get(nodeOf(pin))?.pins.find((p) => p.name === pin.pin)?.side
  for (const net of design.nets) {
    const driver = driverOf(net)
    const side = driver ? sideOf(driver) : undefined
    if (!driver || !side || net.pins.length < 2) continue
    const key = `${layer.get(nodeOf(driver)) ?? 0}:${side}`
    laneOf.set(net, lanes.get(key) ?? 0)
    lanes.set(key, (lanes.get(key) ?? 0) + 1)
  }
  const lanesAt = (column: number, side: 'left' | 'right') =>
    Math.min(lanes.get(`${column}:${side}`) ?? 0, MAX_LANES)

  const row = new Map<string, number>()
  let x = 0
  let widest = 0
  for (const [index, column] of columns.entries()) {
    if (!column) continue
    const weight = (n: PlacedNode) => {
      const seen = (previous.get(n.id) ?? [])
        .map((id) => row.get(id))
        .filter((r): r is number => r !== undefined)
      return seen.length > 0 ? seen.reduce((a, b) => a + b, 0) / seen.length : Number.POSITIVE_INFINITY
    }
    const weights = new Map(column.map((n, i) => [n.id, [weight(n), i] as const]))
    column.sort((a, b) => {
      const [wa, ia] = weights.get(a.id) as readonly [number, number]
      const [wb, ib] = weights.get(b.id) as readonly [number, number]
      return wa === wb ? ia - ib : wa - wb
    })
    const width = Math.max(...column.map((n) => n.w))
    let y = 0
    for (const n of column) {
      // Instances centre in their column; ports hug the side their wire leaves from.
      n.x = n.kind === 'instance' ? x + (width - n.w) / 2 : n.direction === 'output' ? x : x + width - n.w
      n.y = y
      row.set(n.id, y + n.h / 2)
      y += n.h + ROW_GAP
    }
    widest = Math.max(widest, y - ROW_GAP)
    // Room between columns for the wires that turn there: this column's outputs, the next one's left drivers.
    x += width + 2 * STUB + 16 + (lanesAt(index, 'right') + lanesAt(index + 1, 'left')) * LANE
  }
  // Centre the columns on each other.
  for (const column of columns) {
    if (!column || column.length === 0) continue
    const lastNode = column[column.length - 1] as PlacedNode
    const shift = (widest - (lastNode.y + lastNode.h)) / 2
    for (const n of column) n.y += shift
  }

  for (const n of nodes.values()) {
    if (n.kind === 'port') {
      const pin = n.pins[0] as PlacedPin
      pin.at = { x: pin.side === 'right' ? n.x + n.w : n.x, y: n.y + n.h / 2 }
      continue
    }
    const count = { left: 0, right: 0 }
    for (const pin of n.pins) {
      pin.at = {
        x: pin.side === 'right' ? n.x + n.w : n.x,
        y: n.y + HEADER + count[pin.side] * PITCH + PITCH / 2,
      }
      count[pin.side]++
    }
  }

  // Wires: out of the driver, along its lane, then into each other pin. A wire that would cross a block on
  // the way goes around instead, along a track above or below the diagram, so it never hides behind one.
  const pinAt = (pin: DesignNet['pins'][number]) =>
    nodes.get(nodeOf(pin))?.pins.find((p) => p.name === pin.pin)
  const placed = [...nodes.values()]
  const blocked = (x1: number, x2: number, y: number) =>
    placed.some(
      (n) => n.x < Math.max(x1, x2) && n.x + n.w > Math.min(x1, x2) && y > n.y - 2 && y < n.y + n.h + 2,
    )
  const tracks = { top: 0, bottom: 0 }
  const nets: PlacedNet[] = []
  const bounds = emptyBounds()
  for (const net of design.nets) {
    const driver = driverOf(net)
    const from = driver ? pinAt(driver) : undefined
    const wires: Pt[][] = []
    if (from) {
      const out = from.side === 'right' ? 1 : -1
      const channel = from.at.x + out * (STUB + 8 + ((laneOf.get(net) ?? 0) % MAX_LANES) * LANE)
      let track: { y: number; index: number } | null = null
      for (const pin of net.pins) {
        const to = pin === driver ? undefined : pinAt(pin)
        if (!to) continue
        const away = to.side === 'right' ? 1 : -1
        const into = to.at.x + away * STUB
        if (!blocked(channel, into, to.at.y)) {
          wires.push([
            from.at,
            { x: channel, y: from.at.y },
            { x: channel, y: to.at.y },
            { x: into, y: to.at.y },
            to.at,
          ])
          continue
        }
        if (!track) {
          const side = from.at.y < widest / 2 ? 'top' : 'bottom'
          const index = tracks[side]++
          track = { index, y: side === 'top' ? -14 - index * LANE : widest + 14 + index * LANE }
        }
        // Come down beside the pin, a little off the other wires that turn there.
        const drop = into + away * (track.index % 3) * 2
        wires.push([
          from.at,
          { x: channel, y: from.at.y },
          { x: channel, y: track.y },
          { x: drop, y: track.y },
          { x: drop, y: to.at.y },
          to.at,
        ])
      }
    }
    for (const w of wires) for (const p of w) grow(bounds, p.x, p.y)
    nets.push({ name: net.name, wires, pins: net.pins.length })
  }
  for (const n of nodes.values()) {
    grow(bounds, n.x, n.y)
    grow(bounds, n.x + n.w, n.y + n.h)
  }
  return { nodes: [...nodes.values()], nets, bounds }
}

/** How many instances there are of each cell, most used first. */
export function cellUsage(design: Design): { cell: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const i of design.instances) counts.set(i.cell, (counts.get(i.cell) ?? 0) + 1)
  return [...counts]
    .map(([cell, count]) => ({ cell, count }))
    .sort((a, b) => b.count - a.count || a.cell.localeCompare(b.cell))
}
