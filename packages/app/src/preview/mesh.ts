/**
 * CAD mesh readers (STL, ASCII and binary, and Wavefront OBJ) and the measurements engineers ask of a part first: its
 * size, surface area, volume and centre of mass. Units are the file's own; STL is conventionally millimetres.
 */

export interface Mesh {
  /** Triangle soup: nine numbers per triangle. */
  positions: Float32Array
  triangles: number
  /** Whether Z is up (STL, the CAD convention) rather than Y (OBJ, the graphics one). */
  zUp: boolean
  name: string | null
}

export interface MeshStats {
  min: [number, number, number]
  max: [number, number, number]
  size: [number, number, number]
  area: number
  /** Enclosed volume; meaningful when the mesh is closed. */
  volume: number
  /** Centre of mass of a solid of uniform density (the volume centroid; the box centre if it is open). */
  centroid: [number, number, number]
  /** Whether every edge is shared by exactly two triangles. */
  closed: boolean
}

const looksAscii = (text: string) =>
  /^solid\b/i.test(text.slice(0, 512).trimStart()) && /\bfacet\b/i.test(text.slice(0, 4096))

/** Parses an ASCII STL from text. A binary STL is read from its bytes with `parseStlBytes`. */
export function parseStl(text: string): Mesh {
  const head = text.slice(0, 512).trimStart()
  if (!looksAscii(text)) {
    throw new Error(
      'This is not an ASCII STL. A binary STL opens from the file itself, not from pasted text.',
    )
  }
  const out: number[] = []
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push(
      Number.parseFloat(m[1] as string),
      Number.parseFloat(m[2] as string),
      Number.parseFloat(m[3] as string),
    )
  }
  const usable = out.length - (out.length % 9)
  if (usable === 0) throw new Error('The STL has no triangles')
  const name = /^solid[ \t]+([^\r\n]*)/i.exec(head)?.[1]?.trim() || null
  return { positions: Float32Array.from(out.slice(0, usable)), triangles: usable / 9, zUp: true, name }
}

const HEADER = 80
const TRIANGLE = 50

/**
 * Whether the bytes are a binary STL: an 80-byte header, a triangle count, then 50 bytes a triangle. The
 * size is the test, because a binary file's header may itself begin with "solid".
 */
export function isBinaryStl(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= HEADER + 4) {
    const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(HEADER, true)
    if (bytes.byteLength === HEADER + 4 + count * TRIANGLE) return true
  }
  // Some exporters write a wrong count or pad the file: anything that isn't ASCII STL text is binary.
  return !looksAscii(new TextDecoder().decode(bytes.subarray(0, 4096)))
}

/** Parses an STL file's bytes, binary or ASCII. */
export function parseStlBytes(bytes: Uint8Array): Mesh {
  if (!isBinaryStl(bytes)) return parseStl(new TextDecoder().decode(bytes))
  if (bytes.byteLength < HEADER + 4) throw new Error('The STL is too short to hold any triangles')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Trust the bytes that are there over the count the header claims.
  const triangles = Math.min(
    view.getUint32(HEADER, true),
    Math.floor((bytes.byteLength - HEADER - 4) / TRIANGLE),
  )
  if (triangles === 0) throw new Error('The STL has no triangles')
  const positions = new Float32Array(triangles * 9)
  for (let t = 0; t < triangles; t++) {
    // Each triangle: a normal (skipped), three vertices, and two attribute bytes.
    const at = HEADER + 4 + t * TRIANGLE + 12
    for (let k = 0; k < 9; k++) {
      const v = view.getFloat32(at + k * 4, true)
      if (!Number.isFinite(v))
        throw new Error(`Triangle ${t + 1} of the STL has a coordinate that is not a number`)
      positions[t * 9 + k] = v
    }
  }
  // The header is free text, often the exporting program; use it as the name only when it reads as text.
  let header = ''
  for (let i = 0; i < HEADER && bytes[i] !== 0; i++) header += String.fromCharCode(bytes[i] as number)
  const name = /^[\x20-\x7e]+$/.test(header) ? header.replace(/^solid\s+/i, '').trim() || null : null
  return { positions, triangles, zUp: true, name }
}

/** Parses a Wavefront OBJ: `v` and `f` lines, polygons fanned into triangles, negative indices allowed. */
export function parseObj(text: string): Mesh {
  const verts: number[] = []
  const out: number[] = []
  let name: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('v ')) {
      const [, x = '0', y = '0', z = '0'] = line.split(/\s+/)
      verts.push(Number.parseFloat(x), Number.parseFloat(y), Number.parseFloat(z))
    } else if (line.startsWith('f ')) {
      const count = verts.length / 3
      const idx = line
        .split(/\s+/)
        .slice(1)
        .map((t) => {
          const i = Number.parseInt(t.split('/')[0] as string, 10)
          return i < 0 ? count + i : i - 1
        })
      for (let k = 1; k + 1 < idx.length; k++) {
        for (const i of [idx[0], idx[k], idx[k + 1]] as number[]) {
          if (!(i >= 0 && i < count)) throw new Error(`Face refers to a missing vertex: ${line}`)
          out.push(verts[i * 3] as number, verts[i * 3 + 1] as number, verts[i * 3 + 2] as number)
        }
      }
    } else if ((line.startsWith('o ') || line.startsWith('g ')) && !name) {
      name = line.slice(2).trim() || null
    }
  }
  if (out.length === 0) throw new Error('The OBJ has no faces')
  return { positions: Float32Array.from(out), triangles: out.length / 9, zUp: false, name }
}

/** Parses a mesh from the file's text, or from its bytes when it was opened as a binary file. */
export function parseMesh(path: string, source: string | Uint8Array): Mesh {
  if (path.toLowerCase().endsWith('.obj')) {
    return parseObj(typeof source === 'string' ? source : new TextDecoder().decode(source))
  }
  return typeof source === 'string' ? parseStl(source) : parseStlBytes(source)
}

export function meshStats(mesh: Mesh): MeshStats {
  const p = mesh.positions
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = p[i + k] as number
      if (v < (min[k] as number)) min[k] = v
      if (v > (max[k] as number)) max[k] = v
    }
  }
  let area = 0
  let volume = 0
  let cx = 0
  let cy = 0
  let cz = 0
  const edges = new Map<string, number>()
  const key = (i: number) => `${p[i]},${p[i + 1]},${p[i + 2]}`
  for (let i = 0; i < p.length; i += 9) {
    const ax = p[i] as number
    const ay = p[i + 1] as number
    const az = p[i + 2] as number
    const bx = p[i + 3] as number
    const by = p[i + 4] as number
    const bz = p[i + 5] as number
    const qx = p[i + 6] as number
    const qy = p[i + 7] as number
    const qz = p[i + 8] as number
    const ux = bx - ax
    const uy = by - ay
    const uz = bz - az
    const vx = qx - ax
    const vy = qy - ay
    const vz = qz - az
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
    // Signed volume of the tetrahedron from the origin; summed over a closed surface it is the solid's volume.
    const v6 = ax * (by * qz - bz * qy) - ay * (bx * qz - bz * qx) + az * (bx * qy - by * qx)
    volume += v6
    cx += v6 * (ax + bx + qx)
    cy += v6 * (ay + by + qy)
    cz += v6 * (az + bz + qz)
    for (const [s, e] of [
      [i, i + 3],
      [i + 3, i + 6],
      [i + 6, i],
    ] as const) {
      const a = key(s)
      const b = key(e)
      const k = a < b ? `${a}|${b}` : `${b}|${a}`
      edges.set(k, (edges.get(k) ?? 0) + 1)
    }
  }
  const closed = edges.size > 0 && [...edges.values()].every((n) => n === 2)
  const size: [number, number, number] = [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
  const box: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
  const solid = closed && Math.abs(volume) > 1e-12
  const centroid: [number, number, number] = solid
    ? [cx / (4 * volume), cy / (4 * volume), cz / (4 * volume)]
    : box
  return { min, max, size, area, volume: Math.abs(volume) / 6, centroid, closed }
}

/** Densities in g/cm³ for the drop test. */
export const MATERIALS = [
  { id: 'pla', label: 'PLA', density: 1.24 },
  { id: 'abs', label: 'ABS', density: 1.04 },
  { id: 'nylon', label: 'NYLON', density: 1.15 },
  { id: 'aluminium', label: 'ALUMINIUM', density: 2.7 },
  { id: 'steel', label: 'STEEL', density: 7.85 },
] as const
export type MaterialId = (typeof MATERIALS)[number]['id']
