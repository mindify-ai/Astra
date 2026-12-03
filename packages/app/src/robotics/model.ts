/**
 * Robot descriptions, read for the Robotics screen: URDF and MJCF become a kinematic tree (links, joints,
 * limits) that can be posed and drawn as a skeleton. This is kinematics only: no masses, contacts or meshes.
 * Physics runs in a simulator (see `recipes.ts`).
 */

export type Vec3 = readonly [number, number, number]
/** A unit quaternion, `[w, x, y, z]`. */
export type Quat = readonly [number, number, number, number]

export type RobotFormat = 'urdf' | 'xacro' | 'mjcf' | 'sdf' | 'usd'

export type JointKind = 'revolute' | 'continuous' | 'prismatic' | 'fixed' | 'floating' | 'planar' | 'ball'

export interface RobotJoint {
  name: string
  kind: JointKind
  parent: string
  child: string
  /** The axis of motion in the joint's frame. */
  axis: Vec3
  /** Radians (or metres for a prismatic joint); null when the description sets no limit. */
  lower: number | null
  upper: number | null
}

/** One step of the tree: where `child`'s frame sits in `parent`'s, and the joint that moves it (if any). */
export interface RobotEdge {
  parent: string
  child: string
  origin: Vec3
  rotation: Quat
  /** The point the joint turns about, in the child's frame (MJCF `joint pos`). */
  anchor: Vec3
  /** Index into `joints`; null for a weld. */
  joint: number | null
}

export interface RobotModel {
  name: string
  format: RobotFormat
  /** Link (body) names, in document order. */
  links: string[]
  joints: RobotJoint[]
  /** Empty when the description cannot be drawn (see `notes`). */
  edges: RobotEdge[]
  /** The link the tree hangs from; null when there is none (or more than one). */
  root: string | null
  /** Degrees of freedom: the sum over joints. */
  dof: number
  /** What the reader left out or could not resolve, in sentences. */
  notes: string[]
}

export const formatLabel: Record<RobotFormat, string> = {
  urdf: 'URDF',
  xacro: 'XACRO',
  mjcf: 'MJCF',
  sdf: 'SDF',
  usd: 'USD',
}

const DOF: Record<JointKind, number> = {
  revolute: 1,
  continuous: 1,
  prismatic: 1,
  fixed: 0,
  floating: 6,
  planar: 3,
  ball: 3,
}

/** A joint with one number to set: the ones the preview gives a slider. */
export const posable = (j: RobotJoint) =>
  j.kind === 'revolute' || j.kind === 'continuous' || j.kind === 'prismatic'

/** The range a slider covers: the joint's limits, or a turn (a metre for a slide) each way without them. */
export function jointRange(j: RobotJoint): [number, number] {
  const free = j.kind === 'prismatic' ? 1 : Math.PI
  const lower = j.lower ?? -free
  const upper = j.upper ?? free
  return lower < upper ? [lower, upper] : [-free, free]
}

// ── Maths ──────────────────────────────────────────────────────────────────

const IDENTITY: Quat = [1, 0, 0, 0]
const ZERO: Vec3 = [0, 0, 0]

function qmul(a: Quat, b: Quat): Quat {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ]
}

function qnorm(q: Quat): Quat {
  const n = Math.hypot(q[0], q[1], q[2], q[3])
  return n > 1e-12 ? [q[0] / n, q[1] / n, q[2] / n, q[3] / n] : IDENTITY
}

export function axisAngle(axis: Vec3, angle: number): Quat {
  const n = Math.hypot(axis[0], axis[1], axis[2])
  if (n < 1e-12) return IDENTITY
  const s = Math.sin(angle / 2) / n
  return [Math.cos(angle / 2), axis[0] * s, axis[1] * s, axis[2] * s]
}

export function rotate(q: Quat, v: Vec3): Vec3 {
  // v + 2w(u × v) + 2u × (u × v), with u the vector part.
  const [w, x, y, z] = q
  const cx = y * v[2] - z * v[1]
  const cy = z * v[0] - x * v[2]
  const cz = x * v[1] - y * v[0]
  return [
    v[0] + 2 * (w * cx + y * cz - z * cy),
    v[1] + 2 * (w * cy + z * cx - x * cz),
    v[2] + 2 * (w * cz + x * cy - y * cx),
  ]
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k]

/** URDF `rpy`: roll about X, then pitch about Y, then yaw about Z, all in the fixed parent frame. */
function rpy(r: number, p: number, y: number): Quat {
  return qmul(qmul(axisAngle([0, 0, 1], y), axisAngle([0, 1, 0], p)), axisAngle([1, 0, 0], r))
}

/** MJCF `euler` with its `eulerseq`: lowercase letters turn about the moving frame, capitals the fixed one. */
function euler(angles: Vec3, seq: string): Quat {
  let q: Quat = IDENTITY
  for (let i = 0; i < 3; i++) {
    const c = seq[i] ?? 'xyz'[i] ?? 'x'
    const lower = c.toLowerCase()
    const axis: Vec3 = lower === 'x' ? [1, 0, 0] : lower === 'y' ? [0, 1, 0] : [0, 0, 1]
    const step = axisAngle(axis, angles[i] ?? 0)
    q = c === lower ? qmul(q, step) : qmul(step, q)
  }
  return q
}

// ── Reading ────────────────────────────────────────────────────────────────

/** Numbers from an attribute like `"0 0 0.1"`. A value that is not a number reads as null. */
function numbers(text: string | null | undefined): (number | null)[] {
  if (!text) return []
  return text
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((t) => {
      const n = Number(t)
      return Number.isFinite(n) ? n : null
    })
}

class Reader {
  /** Attributes whose value was not a number (a xacro expression, a typo). */
  unresolved = 0

  vec3(text: string | null | undefined, fallback: Vec3 = ZERO): Vec3 {
    const n = numbers(text)
    if (n.length === 0) return fallback
    if (n.length < 3 || n.slice(0, 3).some((v) => v === null)) {
      this.unresolved++
      return fallback
    }
    return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0]
  }

  num(text: string | null | undefined): number | null {
    if (text === null || text === undefined || text.trim() === '') return null
    const n = Number(text)
    if (Number.isFinite(n)) return n
    this.unresolved++
    return null
  }
}

const children = (el: Element, tag: string) => Array.from(el.children).filter((c) => c.tagName === tag)
const child = (el: Element, tag: string) => children(el, tag)[0]

function finish(
  model: Omit<RobotModel, 'root' | 'dof'>,
  reader: Reader,
  /** Links the tree may hang from even though something is attached above them (MJCF's `world`). */
  world?: string,
): RobotModel {
  const notes = [...model.notes]
  if (reader.unresolved > 0)
    notes.push(
      `${reader.unresolved} value${reader.unresolved === 1 ? ' is' : 's are'} not plain numbers and read as zero.`,
    )
  const childLinks = new Set(model.edges.map((e) => e.child))
  const roots = world ? [world] : model.links.filter((l) => !childLinks.has(l))
  let edges = model.edges
  if (edges.length > 0 && roots.length !== 1) {
    notes.push(
      roots.length === 0
        ? 'The links form a loop, so there is no base link to draw from.'
        : `There are ${roots.length} links with no parent (${roots.slice(0, 3).join(', ')}${roots.length > 3 ? ', …' : ''}), so the tree is not drawn.`,
    )
    edges = []
  }
  return {
    ...model,
    edges,
    notes,
    root: edges.length > 0 ? (roots[0] ?? null) : null,
    dof: model.joints.reduce((n, j) => n + DOF[j.kind], 0),
  }
}

const URDF_KINDS: readonly JointKind[] = [
  'revolute',
  'continuous',
  'prismatic',
  'fixed',
  'floating',
  'planar',
]

function readUrdf(robot: Element, format: 'urdf' | 'xacro'): RobotModel {
  const reader = new Reader()
  const notes: string[] = []
  const links = children(robot, 'link')
    .map((l) => l.getAttribute('name') ?? '')
    .filter(Boolean)
  const joints: RobotJoint[] = []
  const edges: RobotEdge[] = []
  for (const j of children(robot, 'joint')) {
    const parent = child(j, 'parent')?.getAttribute('link') ?? ''
    const kid = child(j, 'child')?.getAttribute('link') ?? ''
    if (!parent || !kid) continue
    const type = j.getAttribute('type') ?? 'fixed'
    const kind = (URDF_KINDS as readonly string[]).includes(type) ? (type as JointKind) : 'fixed'
    const origin = child(j, 'origin')
    const limit = child(j, 'limit')
    const angles = reader.vec3(origin?.getAttribute('rpy'))
    // A continuous joint has no position limit even when a `<limit>` gives its effort and velocity.
    const limited = kind === 'revolute' || kind === 'prismatic'
    joints.push({
      name: j.getAttribute('name') ?? `${parent}_to_${kid}`,
      kind,
      parent,
      child: kid,
      axis: reader.vec3(child(j, 'axis')?.getAttribute('xyz'), [1, 0, 0]),
      lower: limited ? reader.num(limit?.getAttribute('lower')) : null,
      upper: limited ? reader.num(limit?.getAttribute('upper')) : null,
    })
    edges.push({
      parent,
      child: kid,
      origin: reader.vec3(origin?.getAttribute('xyz')),
      rotation: rpy(angles[0], angles[1], angles[2]),
      anchor: ZERO,
      joint: joints.length - 1,
    })
  }
  const macros = Array.from(robot.getElementsByTagName('*')).some((e) => e.tagName.startsWith('xacro:'))
  if (macros)
    notes.push('This is a xacro template. Expand it with the xacro command to see every link and joint.')
  return finish({ name: robot.getAttribute('name') ?? '', format, links, joints, edges, notes }, reader)
}

const WORLD = 'world'

function readMjcf(root: Element): RobotModel {
  const reader = new Reader()
  const notes: string[] = []
  const compiler = child(root, 'compiler')
  const degrees = (compiler?.getAttribute('angle') ?? 'degree') !== 'radian'
  const seq = compiler?.getAttribute('eulerseq') ?? 'xyz'
  const angle = (v: number | null) => (v === null ? null : degrees ? (v * Math.PI) / 180 : v)

  const links: string[] = []
  const joints: RobotJoint[] = []
  const edges: RobotEdge[] = []
  let unnamed = 0
  let otherOrientation = false

  const orientation = (el: Element): Quat => {
    const quat = numbers(el.getAttribute('quat'))
    if (quat.length === 4 && quat.every((v) => v !== null)) return qnorm(quat as unknown as Quat)
    if (el.hasAttribute('euler')) {
      const e = reader.vec3(el.getAttribute('euler'))
      return euler([angle(e[0]) ?? 0, angle(e[1]) ?? 0, angle(e[2]) ?? 0], seq)
    }
    if (el.hasAttribute('axisangle')) {
      const a = numbers(el.getAttribute('axisangle'))
      if (a.length === 4 && a.every((v) => v !== null))
        return axisAngle([a[0] ?? 0, a[1] ?? 0, a[2] ?? 1], angle(a[3] ?? 0) ?? 0)
    }
    if (el.hasAttribute('xyaxes') || el.hasAttribute('zaxis')) otherOrientation = true
    return IDENTITY
  }

  const walk = (body: Element, parent: string) => {
    const name = body.getAttribute('name') || `body_${++unnamed}`
    links.push(name)
    const moving = Array.from(body.children).filter((c) => c.tagName === 'joint' || c.tagName === 'freejoint')
    let from = parent
    let origin = reader.vec3(body.getAttribute('pos'))
    let rotation = orientation(body)
    if (moving.length === 0) edges.push({ parent, child: name, origin, rotation, anchor: ZERO, joint: null })
    moving.forEach((j, i) => {
      const type = j.tagName === 'freejoint' ? 'free' : (j.getAttribute('type') ?? 'hinge')
      const kind: JointKind =
        type === 'free' ? 'floating' : type === 'ball' ? 'ball' : type === 'slide' ? 'prismatic' : 'revolute'
      const range = numbers(j.getAttribute('range'))
      const limited = j.getAttribute('limited') !== 'false' && range.length === 2 && kind !== 'floating'
      const turn = kind === 'revolute'
      const bound = (v: number | null | undefined) => (v == null ? null : turn ? angle(v) : v)
      // A body's joints apply in order; all but the last move an unnamed frame in between.
      const last = i === moving.length - 1
      const to = last ? name : `${name}·${i + 1}`
      joints.push({
        name: j.getAttribute('name') || `${name}_joint${moving.length > 1 ? `_${i + 1}` : ''}`,
        kind,
        parent,
        child: name,
        axis: reader.vec3(j.getAttribute('axis'), [0, 0, 1]),
        lower: limited ? bound(range[0]) : null,
        upper: limited ? bound(range[1]) : null,
      })
      edges.push({
        parent: from,
        child: to,
        origin,
        rotation,
        anchor: reader.vec3(j.getAttribute('pos')),
        joint: joints.length - 1,
      })
      from = to
      origin = ZERO
      rotation = IDENTITY
    })
    for (const b of children(body, 'body')) walk(b, name)
  }

  for (const world of children(root, 'worldbody')) for (const b of children(world, 'body')) walk(b, WORLD)
  if (root.getElementsByTagName('include').length > 0)
    notes.push('Files pulled in with <include> are not followed.')
  if (root.getElementsByTagName('default').length > 0)
    notes.push('Joint axes and ranges set in <default> classes are not applied.')
  if (otherOrientation) notes.push('Bodies oriented with xyaxes or zaxis are drawn unrotated.')
  return finish(
    { name: root.getAttribute('model') ?? '', format: 'mjcf', links, joints, edges, notes },
    reader,
    links.length > 0 ? WORLD : undefined,
  )
}

function readSdf(sdf: Element): RobotModel {
  const reader = new Reader()
  const model = sdf.getElementsByTagName('model')[0]
  const scope = model ?? sdf
  const links = children(scope, 'link')
    .map((l) => l.getAttribute('name') ?? '')
    .filter(Boolean)
  const joints: RobotJoint[] = children(scope, 'joint').map((j) => {
    const type = j.getAttribute('type') ?? 'fixed'
    const axis = child(j, 'axis')
    const limit = axis ? child(axis, 'limit') : undefined
    const kind: JointKind =
      type === 'prismatic'
        ? 'prismatic'
        : type === 'ball'
          ? 'ball'
          : type === 'revolute' || type === 'revolute2' || type === 'universal'
            ? 'revolute'
            : type === 'continuous'
              ? 'continuous'
              : 'fixed'
    return {
      name: j.getAttribute('name') ?? '',
      kind,
      parent: child(j, 'parent')?.textContent?.trim() ?? '',
      child: child(j, 'child')?.textContent?.trim() ?? '',
      axis: reader.vec3(axis ? child(axis, 'xyz')?.textContent : null, [0, 0, 1]),
      lower: reader.num(limit ? child(limit, 'lower')?.textContent : null),
      upper: reader.num(limit ? child(limit, 'upper')?.textContent : null),
    }
  })
  return finish(
    {
      name: model?.getAttribute('name') ?? '',
      format: 'sdf',
      links,
      joints,
      edges: [],
      notes: ['SDF link poses are not drawn yet. Open the file in Gazebo to see it.'],
    },
    reader,
  )
}

/** What kind of robot description a file is, from its name alone; null when the name does not say. */
export function formatFromPath(path: string): RobotFormat | null {
  const p = path.toLowerCase()
  if (p.endsWith('.xacro')) return 'xacro'
  if (p.endsWith('.urdf')) return 'urdf'
  if (p.endsWith('.sdf')) return 'sdf'
  if (p.endsWith('.mjcf')) return 'mjcf'
  if (/\.usd[acz]?$/.test(p)) return 'usd'
  return null
}

export type ParsedRobot = { ok: true; model: RobotModel } | { ok: false; error: string }

/**
 * Reads a robot description. `path` only names the model when the file does not, and tells a xacro template
 * from a plain URDF. A file that is XML but not a robot (a `package.xml`, a launch file) is an error.
 */
export function parseRobot(text: string, path: string): ParsedRobot {
  const fallback = (path.split('/').pop() ?? path).replace(/\.[^.]+(\.xacro)?$/, '')
  if (formatFromPath(path) === 'usd')
    return {
      ok: true,
      model: {
        name: fallback,
        format: 'usd',
        links: [],
        joints: [],
        edges: [],
        root: null,
        dof: 0,
        notes: ['USD stages are not read here. Open the file in Isaac Sim.'],
      },
    }
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(text, 'application/xml')
  } catch {
    return { ok: false, error: 'The file could not be read as XML.' }
  }
  const root = doc.documentElement
  if (!root || doc.getElementsByTagName('parsererror').length > 0)
    return { ok: false, error: 'The file is not well-formed XML.' }
  let model: RobotModel
  if (root.tagName === 'robot') model = readUrdf(root, formatFromPath(path) === 'xacro' ? 'xacro' : 'urdf')
  else if (root.tagName === 'mujoco') model = readMjcf(root)
  else if (root.tagName === 'sdf') model = readSdf(root)
  else return { ok: false, error: `Not a robot description: the root element is <${root.tagName}>.` }
  return { ok: true, model: { ...model, name: model.name || fallback } }
}

// ── Posing ─────────────────────────────────────────────────────────────────

export interface Segment {
  from: Vec3
  to: Vec3
  /** The joint at `to`, as an index into `joints`; null for a weld. */
  joint: number | null
}

/**
 * Forward kinematics: where every frame sits in the base frame for the given joint values (by joint name;
 * missing ones are zero). Each edge becomes a segment from its parent frame to its child frame.
 */
export function pose(model: RobotModel, values: Readonly<Record<string, number>> = {}): Segment[] {
  if (!model.root) return []
  const byParent = new Map<string, RobotEdge[]>()
  for (const e of model.edges) {
    const list = byParent.get(e.parent)
    if (list) list.push(e)
    else byParent.set(e.parent, [e])
  }
  const out: Segment[] = []
  const seen = new Set<string>([model.root])
  const stack: { link: string; p: Vec3; q: Quat }[] = [{ link: model.root, p: ZERO, q: IDENTITY }]
  while (stack.length > 0) {
    const at = stack.pop()
    if (!at) break
    for (const e of byParent.get(at.link) ?? []) {
      if (seen.has(e.child)) continue
      seen.add(e.child)
      let p = add(at.p, rotate(at.q, e.origin))
      let q = qmul(at.q, e.rotation)
      const joint = e.joint === null ? undefined : model.joints[e.joint]
      const value = joint ? (values[joint.name] ?? 0) : 0
      if (joint && value !== 0) {
        if (joint.kind === 'prismatic') {
          const n = Math.hypot(joint.axis[0], joint.axis[1], joint.axis[2]) || 1
          p = add(p, rotate(q, scale(joint.axis, value / n)))
        } else if (joint.kind === 'revolute' || joint.kind === 'continuous') {
          // Turn about the anchor: move to it, turn, move back.
          const turn = axisAngle(joint.axis, value)
          const pivot = add(p, rotate(q, e.anchor))
          q = qmul(q, turn)
          p = sub(pivot, rotate(q, e.anchor))
        }
      }
      out.push({ from: at.p, to: p, joint: e.joint })
      stack.push({ link: e.child, p, q })
    }
  }
  return out
}

export interface Projected {
  x1: number
  y1: number
  x2: number
  y2: number
  joint: number | null
}

/**
 * Draws segments on a plane: an orthographic view of a Z-up scene, turned `yaw` about the vertical and tilted
 * `pitch` down, scaled to fit a `size` square with `margin` around it. Screen Y grows downwards.
 */
export function project(
  segments: readonly Segment[],
  yaw: number,
  pitch: number,
  size: number,
  margin = 24,
): Projected[] {
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const cp = Math.cos(pitch)
  const sp = Math.sin(pitch)
  const flat = (v: Vec3): [number, number] => {
    const x = v[0] * cy - v[1] * sy
    const depth = v[0] * sy + v[1] * cy
    return [x, -(v[2] * cp - depth * sp)]
  }
  const pts = segments.map((s) => ({ a: flat(s.from), b: flat(s.to), joint: s.joint }))
  if (pts.length === 0) return []
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const { a, b } of pts)
    for (const [x, y] of [a, b]) {
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
  const span = Math.max(maxX - minX, maxY - minY, 1e-9)
  const k = (size - 2 * margin) / span
  const ox = (size - (maxX - minX) * k) / 2 - minX * k
  const oy = (size - (maxY - minY) * k) / 2 - minY * k
  return pts.map(({ a, b, joint }) => ({
    x1: a[0] * k + ox,
    y1: a[1] * k + oy,
    x2: b[0] * k + ox,
    y2: b[1] * k + oy,
    joint,
  }))
}

/** A joint value for people: degrees for a turning joint, metres for a sliding one. */
export function formatJointValue(j: RobotJoint, value: number): string {
  return j.kind === 'prismatic' ? `${value.toFixed(3)} m` : `${Math.round((value * 180) / Math.PI)}°`
}
