import type { MissionAgent, Role, Topology } from '@astra/client'

/** The map's world: a fixed canvas the viewport pans and zooms over. */
export const W = 1080
export const H = 680
export const NODE = { w: 216, h: 132 }
export const CENTER = { w: 264, h: 156 }
const ORBIT = { rx: 380, ry: 232 }
/** The decision core's id in a layout: the mission and how its agents are organised. */
export const MISSION = 'mission'

export interface Point {
  x: number
  y: number
}
/** Top-left corners keyed by mission-agent id (and `MISSION`). */
export type Layout = Record<string, Point>

export interface Placed {
  ma: MissionAgent
  x: number
  y: number
}

/** The roles in the order they run. */
const STAGE_ORDER: Role[] = ['planner', 'builder', 'tester', 'writer', 'reviewer']

export interface Stage {
  role: Role
  agents: MissionAgent[]
}

/** A mission's agents grouped into the stages they run in, in running order; agents in a stage by id. */
export function stagesOf(agents: MissionAgent[]): Stage[] {
  return STAGE_ORDER.map((role) => ({
    role,
    agents: agents.filter((a) => a.role === role).sort((a, b) => a.id.localeCompare(b.id)),
  })).filter((stage) => stage.agents.length > 0)
}

/** The top-left corner of an agent box whose centre sits on the orbit at `degrees` (0 is right, 90 is down). */
function onOrbit(degrees: number): Point {
  const angle = (degrees * Math.PI) / 180
  return {
    x: Math.round(W / 2 + ORBIT.rx * Math.cos(angle) - NODE.w / 2),
    y: Math.round(H / 2 + ORBIT.ry * Math.sin(angle) - NODE.h / 2),
  }
}

/** Evenly round the core, clockwise from the left: the order agents are given in is the order they run in. */
function ring(agents: MissionAgent[]): Placed[] {
  return agents.map((ma, i) => ({ ma, ...onOrbit(180 + (i * 360) / Math.max(agents.length, 1)) }))
}

/** Where parallel builders of a swarm sit: above and below the core, so the work fans out and back in. */
const FAN: Record<number, number[]> = { 1: [270], 2: [270, 90], 3: [240, 300, 90] }
/** Where a race's builders sit: down the left side, each in its own lane towards the reviewer. */
const LANES: Record<number, number[]> = { 1: [180], 2: [232, 128], 3: [248, 180, 112] }
/** Where the stages after the builders sit: on the right, then below it. */
const AFTER: Record<number, number[]> = { 0: [], 1: [0], 2: [0, 48] }

/**
 * Where each agent sits for a topology, round the decision core. Work runs clockwise from the left. A pipeline
 * (and a mission from before topologies) is a ring in running order. A swarm fans its builders out above and
 * below the core, between the planner on the left and the tester and reviewer on the right. A race runs its
 * builders in lanes down the left, towards the reviewer on the right. A loop faces builder and reviewer across
 * the core. A team too big for its shape falls back to the ring.
 */
export function placeAgents(agents: MissionAgent[], topology: Topology = 'pipeline'): Placed[] {
  const stages = stagesOf(agents)
  const ordered = stages.flatMap((stage) => stage.agents)
  const of = (role: Role) => stages.find((stage) => stage.role === role)?.agents ?? []
  const builders = of('builder')
  const before = ordered.filter((a) => a.role === 'planner')
  const after = ordered.filter((a) => a.role !== 'planner' && a.role !== 'builder')
  const place = (group: MissionAgent[], angles: number[] | undefined): Placed[] | null =>
    angles && angles.length === group.length
      ? group.map((ma, i) => ({ ma, ...onOrbit(angles[i] ?? 0) }))
      : null

  if (topology === 'solo' && ordered.length === 1) return place(ordered, [0]) ?? ring(ordered)
  if (topology === 'loop' && ordered.length === 2) return place(ordered, [180, 0]) ?? ring(ordered)
  if (topology === 'swarm' || topology === 'race') {
    const lanes = topology === 'race' && before.length === 0
    const b = place(builders, (lanes ? LANES : FAN)[builders.length])
    const a = place(after, AFTER[after.length])
    const p = place(before, before.length === 0 ? [] : before.length === 1 ? [180] : undefined)
    if (b && a && p && builders.length > 0) return [...p, ...b, ...a]
  }
  return ring(ordered)
}

/** A topology's layout, with the decision core in the middle. */
export function defaultLayout(agents: MissionAgent[], topology: Topology = 'pipeline'): Layout {
  const out: Layout = { [MISSION]: { x: W / 2 - CENTER.w / 2, y: H / 2 - CENTER.h / 2 } }
  for (const p of placeAgents(agents, topology)) out[p.ma.id] = { x: p.x, y: p.y }
  return out
}

/** Work passing from one agent to the next. `back` is a review loop's return leg. */
export interface Handoff {
  from: string
  to: string
  back: boolean
}

/**
 * The hand-offs a topology has: every agent of a stage hands to every agent of the next one. A race's builders
 * hand to its reviewer the same way. A loop adds the leg back from the reviewer to the builder. Solo has none.
 */
export function handoffsOf(agents: MissionAgent[], topology: Topology): Handoff[] {
  const stages = stagesOf(agents.filter((a) => a.enabled))
  const out: Handoff[] = []
  for (let i = 0; i + 1 < stages.length; i++) {
    for (const from of stages[i]?.agents ?? []) {
      for (const to of stages[i + 1]?.agents ?? []) out.push({ from: from.id, to: to.id, back: false })
    }
  }
  if (topology === 'loop') {
    const builder = stages.find((stage) => stage.role === 'builder')?.agents[0]
    const reviewer = stages.find((stage) => stage.role === 'reviewer')?.agents[0]
    if (builder && reviewer) out.push({ from: reviewer.id, to: builder.id, back: true })
  }
  return out
}

/** How a hand-off is drawn: work is flowing along it now, it has happened, or it is still to come. */
export type HandoffState = 'live' | 'done' | 'next'

const finished = (ma: MissionAgent | undefined) => ma?.status === 'done' || ma?.status === 'idle'

/** A hand-off is live while its receiver works on what its sender finished, and done once the receiver is. */
export function handoffState(
  handoff: Handoff,
  agents: Record<string, MissionAgent | undefined>,
): HandoffState {
  const from = agents[handoff.from]
  const to = agents[handoff.to]
  if (to?.status === 'working' || to?.status === 'needsYou') {
    // A loop's two legs are never live at once: the leg back is the one in use from the second round on.
    if (handoff.back) return from?.startedAt ? 'live' : 'next'
    return from?.startedAt || finished(from) ? 'live' : 'next'
  }
  if (handoff.back) return finished(to) && finished(from) ? 'done' : 'next'
  return finished(to) && to?.startedAt ? 'done' : 'next'
}

/**
 * The curve of a hand-off between two boxes: it bows away from the core, so it never runs under it. Two boxes
 * facing each other across the core (a loop) bow over it one way and back under it the other.
 */
export function handoffPath(a: Point, b: Point, back: boolean): string {
  const ax = a.x + NODE.w / 2
  const ay = a.y + NODE.h / 2
  const bx = b.x + NODE.w / 2
  const by = b.y + NODE.h / 2
  const mx = (ax + bx) / 2
  const my = (ay + by) / 2
  let dx = mx - W / 2
  let dy = my - H / 2
  const off = Math.hypot(dx, dy)
  let bow = 56
  if (off < 40) {
    // Opposite each other: bow at right angles to the line between them, clockwise.
    const len = Math.hypot(bx - ax, by - ay) || 1
    dx = (by - ay) / len
    dy = -(bx - ax) / len
    bow = Math.max(CENTER.h, CENTER.w) + 60
  } else {
    dx /= off
    dy /= off
    if (back) bow = -bow
  }
  const cx = mx + dx * bow
  const cy = my + dy * bow
  const start = exitPoint(ax, ay, NODE.w + 12, NODE.h + 12, cx, cy)
  const end = exitPoint(bx, by, NODE.w + 20, NODE.h + 20, cx, cy)
  const n = (v: number) => v.toFixed(1)
  return `M${n(start.x)} ${n(start.y)} Q${n(cx)} ${n(cy)} ${n(end.x)} ${n(end.y)}`
}

export const sizeOf = (id: string) => (id === MISSION ? CENTER : NODE)

/** Keeps a box inside the world. */
export function clampToWorld(id: string, p: Point): Point {
  const s = sizeOf(id)
  return {
    x: Math.round(Math.min(Math.max(p.x, 0), W - s.w)),
    y: Math.round(Math.min(Math.max(p.y, 0), H - s.h)),
  }
}

/** Saved positions win over the default layout; positions for agents no longer on the mission are dropped. */
export function mergeLayout(base: Layout, saved: Layout | null): Layout {
  if (!saved) return base
  const out: Layout = { ...base }
  for (const id of Object.keys(base)) {
    const p = saved[id]
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) out[id] = clampToWorld(id, p)
  }
  return out
}

/** The agent box whose area contains the dragged box's centre, if any (the drop target). */
export function dropTarget(layout: Layout, dragId: string): string | null {
  const d = layout[dragId]
  if (!d || dragId === MISSION) return null
  const s = sizeOf(dragId)
  const cx = d.x + s.w / 2
  const cy = d.y + s.h / 2
  for (const [id, p] of Object.entries(layout)) {
    if (id === dragId || id === MISSION) continue
    if (cx >= p.x && cx <= p.x + NODE.w && cy >= p.y && cy <= p.y + NODE.h) return id
  }
  return null
}

/** Dropping one agent on another trades their places: the dragged one takes the target's spot. */
export function swap(layout: Layout, dragId: string, targetId: string, dragOrigin: Point): Layout {
  const target = layout[targetId]
  if (!target) return layout
  return { ...layout, [dragId]: { ...target }, [targetId]: { ...dragOrigin } }
}

/** Point where the segment from a box's centre towards (tx, ty) leaves the box. */
export function exitPoint(cx: number, cy: number, w: number, h: number, tx: number, ty: number): Point {
  const dx = tx - cx
  const dy = ty - cy
  const sx = dx === 0 ? Number.POSITIVE_INFINITY : w / 2 / Math.abs(dx)
  const sy = dy === 0 ? Number.POSITIVE_INFINITY : h / 2 / Math.abs(dy)
  const s = Math.min(sx, sy)
  if (!Number.isFinite(s)) return { x: cx, y: cy }
  return { x: cx + dx * s, y: cy + dy * s }
}

const key = (missionId: string) => `astra.map.${missionId}`

export function loadLayout(missionId: string): Layout | null {
  try {
    const raw = localStorage.getItem(key(missionId))
    return raw ? (JSON.parse(raw) as Layout) : null
  } catch {
    return null
  }
}

export function saveLayout(missionId: string, layout: Layout | null) {
  try {
    if (layout) localStorage.setItem(key(missionId), JSON.stringify(layout))
    else localStorage.removeItem(key(missionId))
  } catch {
    // Private windows and blocked storage: the layout just isn't remembered.
  }
}
