/**
 * A rigid-body drop test for CAD parts, on cannon-es (an MIT-licensed, pure-JavaScript physics engine). The
 * part collides as its convex hull, with mass from its volume and a material's density, and falls onto a
 * floor until it comes to rest: a quick check of how a part lands and which face it settles on.
 * Runs without a renderer, so tests can step it directly.
 */
import { Body, ContactMaterial, ConvexPolyhedron, Material, Plane, Vec3, World } from 'cannon-es'
import { Vector3 } from 'three'
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js'
import type { Mesh, MeshStats } from './mesh'

export interface DropOptions {
  /** Height of the part's lowest point above the floor, in millimetres. */
  heightMm: number
  /** Initial tilt, in degrees. */
  tiltDeg: number
  /** g/cm³ */
  density: number
  restitution: number
  friction: number
}

export interface DropState {
  /** Seconds since release. */
  t: number
  /** Centre of mass, metres, Y up, relative to the floor below the release point. */
  position: [number, number, number]
  quaternion: [number, number, number, number]
  /** m/s */
  speed: number
  /** Centre of mass above the floor, millimetres. */
  heightMm: number
  /** Kinetic energy (translation and rotation), millijoules. */
  energyMj: number
  impacts: number
  /** Fastest impact along the contact normal so far, m/s. */
  peakImpact: number
  settled: boolean
}

export interface DropSim {
  massG: number
  /** Hull vertices about the centre of mass, millimetres, Y up (for drawing the collision shape). */
  hullVertexCount: number
  state(): DropState
  /** Advances by `dt` seconds of simulated time. */
  step(dt: number): DropState
}

/** Mesh vertices about the centre of mass, Y up, in millimetres (STL's Z-up turned to Y-up). */
export function centredPoints(mesh: Mesh, stats: MeshStats, limit = 4000): Vector3[] {
  const p = mesh.positions
  const count = p.length / 3
  const stride = Math.max(1, Math.floor(count / limit))
  const [cx, cy, cz] = stats.centroid
  const out: Vector3[] = []
  for (let i = 0; i < count; i += stride) {
    const x = (p[i * 3] as number) - cx
    const y = (p[i * 3 + 1] as number) - cy
    const z = (p[i * 3 + 2] as number) - cz
    out.push(mesh.zUp ? new Vector3(x, z, -y) : new Vector3(x, y, z))
  }
  return out
}

const MM = 0.001
const SETTLE_SPEED = 0.004 // m/s
const SETTLE_TIME = 0.4 // s
const TIMEOUT = 12 // s
const FIXED_STEP = 1 / 600 // s

export function createDrop(mesh: Mesh, stats: MeshStats, opts: DropOptions): DropSim {
  const hull = new ConvexHull().setFromPoints(centredPoints(mesh, stats))
  const vertices: Vec3[] = []
  const indexOf = new Map<Vector3, number>()
  const faces: number[][] = []
  let hullVolume = 0
  for (const face of hull.faces) {
    const loop: number[] = []
    let edge = face.edge
    do {
      const point = edge.head().point
      let i = indexOf.get(point)
      if (i === undefined) {
        i = vertices.length
        indexOf.set(point, i)
        vertices.push(new Vec3(point.x * MM, point.y * MM, point.z * MM))
      }
      loop.push(i)
      edge = edge.next
    } while (edge !== face.edge)
    faces.push(loop)
    for (let k = 1; k + 1 < loop.length; k++) {
      const a = vertices[loop[0] as number] as Vec3
      const b = vertices[loop[k] as number] as Vec3
      const c = vertices[loop[k + 1] as number] as Vec3
      hullVolume += a.dot(b.cross(c)) / 6
    }
  }
  if (faces.length < 4) throw new Error('The part is flat: a drop test needs a solid')

  const volumeMm3 = stats.closed ? stats.volume : hullVolume / MM ** 3
  const massG = (volumeMm3 / 1000) * opts.density
  const shape = new ConvexPolyhedron({ vertices, faces })

  const world = new World({ gravity: new Vec3(0, -9.81, 0), allowSleep: true })
  world.defaultContactMaterial.contactEquationStiffness = 1e8
  world.defaultContactMaterial.contactEquationRelaxation = 3
  ;(world.solver as unknown as { iterations: number }).iterations = 20
  const floorMat = new Material('floor')
  const partMat = new Material('part')
  world.addContactMaterial(
    new ContactMaterial(floorMat, partMat, { friction: opts.friction, restitution: opts.restitution }),
  )
  const floor = new Body({ mass: 0, material: floorMat, shape: new Plane() })
  floor.quaternion.setFromEuler(-Math.PI / 2, 0, 0)
  world.addBody(floor)

  const body = new Body({ mass: Math.max(massG / 1000, 1e-6), material: partMat, shape })
  body.allowSleep = true
  body.sleepSpeedLimit = SETTLE_SPEED
  body.sleepTimeLimit = SETTLE_TIME
  body.linearDamping = 0.01
  body.angularDamping = 0.05
  const tilt = (opts.tiltDeg * Math.PI) / 180
  body.quaternion.setFromAxisAngle(new Vec3(1, 0, 0.6).unit(), tilt)
  let lowest = Number.POSITIVE_INFINITY
  for (const v of vertices) lowest = Math.min(lowest, body.quaternion.vmult(v).y)
  body.position.set(0, opts.heightMm * MM - lowest, 0)
  world.addBody(body)

  let impacts = 0
  let peakImpact = 0
  let t = 0
  let carry = 0
  body.addEventListener('collide', (e: { contact: { getImpactVelocityAlongNormal(): number } }) => {
    const v = Math.abs(e.contact.getImpactVelocityAlongNormal())
    if (v > 0.05) impacts++
    peakImpact = Math.max(peakImpact, v)
  })

  const inertia = body.inertia
  const read = (): DropState => {
    const v = body.velocity
    const w = body.angularVelocity
    const m = body.mass
    const kinetic =
      0.5 * m * v.lengthSquared() +
      0.5 * (inertia.x * w.x * w.x + inertia.y * w.y * w.y + inertia.z * w.z * w.z)
    return {
      t,
      position: [body.position.x, body.position.y, body.position.z],
      quaternion: [body.quaternion.x, body.quaternion.y, body.quaternion.z, body.quaternion.w],
      speed: v.length(),
      heightMm: body.position.y / MM,
      energyMj: kinetic * 1000,
      impacts,
      peakImpact,
      settled: body.sleepState === Body.SLEEPING || t >= TIMEOUT,
    }
  }

  return {
    massG,
    hullVertexCount: vertices.length,
    state: read,
    step(dt) {
      // Fixed steps, run one at a time: cannon's own catch-up loop drops simulated time when a frame runs
      // long, which would make the fall depend on the machine.
      carry += Math.min(dt, 0.1)
      while (carry >= FIXED_STEP && !read().settled) {
        world.step(FIXED_STEP)
        carry -= FIXED_STEP
        t += FIXED_STEP
      }
      return read()
    },
  }
}
