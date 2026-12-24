/**
 * Reads a file as last committed straight from a repository's `.git` folder, for the code editor in a browser,
 * where there is no git to ask (the desktop shell uses libgit2). Read only: loose objects and version 2 packs,
 * SHA-1 repositories. Anything else (a linked worktree, a partial clone's missing object, reftables) answers null,
 * and the editor then compares with the last saved text.
 */

import { unzlibSync } from 'fflate'

/** What the reader needs of a folder: a file's contents, or null when there is no such file, and names in a folder. */
export interface GitFolder {
  /** The file at a `/`-separated path inside `.git`. */
  file(path: string): Promise<Blob | null>
  /** The names in a folder inside `.git`; empty when there is no such folder. */
  names(dir: string): Promise<string[]>
}

interface GitObject {
  type: 'commit' | 'tree' | 'blob' | 'tag'
  data: Uint8Array
}

/** Commits, trees and the objects a delta builds on. */
const MAX_OBJECT_BYTES = 32 * 1024 * 1024
/** Longer delta chains than git ever writes are a damaged or hostile pack. */
const MAX_DELTAS = 4096
const HASH = /^[0-9a-f]{40}$/
const TYPES: Record<number, GitObject['type']> = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' }

const latin1 = (bytes: Uint8Array) => {
  let out = ''
  for (const b of bytes) out += String.fromCharCode(b)
  return out
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const slice = async (blob: Blob, from: number, to: number) => {
  const part = new Uint8Array(await blob.slice(from, to).arrayBuffer())
  if (part.length !== Math.min(to, blob.size) - Math.min(from, blob.size)) throw new Error('Short read')
  return part
}
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)

/** The commit `HEAD` names, or null before the first commit. */
async function headCommit(git: GitFolder): Promise<string | null> {
  const text = async (path: string) => (await (await git.file(path))?.text())?.trim() ?? null
  let value = await text('HEAD')
  // A ref may name another ref; git stops at five.
  for (let i = 0; i < 5 && value; i++) {
    if (HASH.test(value)) return value
    const ref = /^ref: (refs\/\S+)$/.exec(value)?.[1]
    if (!ref || ref.split('/').includes('..')) return null
    value = await text(ref)
    if (value) continue
    const packed = (await text('packed-refs')) ?? ''
    const line = packed.split('\n').find((l) => l.slice(41).trim() === ref)
    value = line?.slice(0, 40) ?? null
  }
  return null
}

async function looseObject(git: GitFolder, id: string, limit: number): Promise<GitObject | null> {
  const file = await git.file(`objects/${id.slice(0, 2)}/${id.slice(2)}`)
  if (!file || file.size > limit) return null
  const raw = unzlibSync(new Uint8Array(await file.arrayBuffer()))
  const end = raw.indexOf(0)
  const [type, size] = latin1(raw.subarray(0, end)).split(' ')
  const data = raw.subarray(end + 1)
  if (Number(size) !== data.length) throw new Error('Damaged object')
  if (data.length > limit) return null
  return { type: type as GitObject['type'], data }
}

/** Where a pack's index says an object starts, or null when the pack doesn't have it. */
async function packOffset(idx: Blob, id: string): Promise<number | null> {
  const head = view(await slice(idx, 0, 8 + 1024))
  if (head.getUint32(0) !== 0xff744f63 || head.getUint32(4) !== 2) return null
  const first = Number.parseInt(id.slice(0, 2), 16)
  const from = first === 0 ? 0 : head.getUint32(8 + (first - 1) * 4)
  const to = head.getUint32(8 + first * 4)
  const total = head.getUint32(8 + 255 * 4)
  const names = 8 + 1024
  const bucket = await slice(idx, names + from * 20, names + to * 20)
  let lo = 0
  let hi = to - from
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const name = hex(bucket.subarray(mid * 20, mid * 20 + 20))
    if (name === id) {
      // Names, then a checksum each, then the offsets; one with its top bit set is in the 64-bit table after.
      const offsets = names + total * 24
      const small = view(await slice(idx, offsets + (from + mid) * 4, offsets + (from + mid) * 4 + 4))
      const at = small.getUint32(0)
      if (at < 0x80000000) return at
      const wide = offsets + total * 4 + (at - 0x80000000) * 8
      return Number(view(await slice(idx, wide, wide + 8)).getBigUint64(0))
    }
    if (name < id) lo = mid + 1
    else hi = mid
  }
  return null
}

/** Rebuilds an object from the one it was stored as a difference to. */
export function applyDelta(base: Uint8Array, delta: Uint8Array, limit = MAX_OBJECT_BYTES): Uint8Array {
  let at = 0
  const next = () => {
    const b = delta[at++]
    if (b === undefined) throw new Error('Damaged delta')
    return b
  }
  const size = () => {
    let n = 0
    let scale = 1
    for (;;) {
      const b = next()
      n += (b & 0x7f) * scale
      scale *= 128
      if (!(b & 0x80)) return n
      if (scale > 2 ** 42) throw new Error('Damaged delta')
    }
  }
  if (size() !== base.length) throw new Error('Damaged delta')
  const length = size()
  if (length > limit) throw new Error('Object too large')
  const out = new Uint8Array(length)
  let n = 0
  while (at < delta.length) {
    const op = next()
    let part: Uint8Array
    if (op & 0x80) {
      let from = 0
      let count = 0
      for (let i = 0; i < 4; i++) if (op & (1 << i)) from += next() * 256 ** i
      for (let i = 0; i < 3; i++) if (op & (0x10 << i)) count += next() * 256 ** i
      count ||= 0x10000
      if (from + count > base.length) throw new Error('Damaged delta')
      part = base.subarray(from, from + count)
    } else {
      if (op === 0 || at + op > delta.length) throw new Error('Damaged delta')
      part = delta.subarray(at, at + op)
      at += op
    }
    if (n + part.length > length) throw new Error('Damaged delta')
    out.set(part, n)
    n += part.length
  }
  if (n !== length) throw new Error('Damaged delta')
  return out
}

/** The object at `offset`, with the deltas it is stored as applied. */
async function packedObject(
  git: GitFolder,
  pack: Blob,
  offset: number,
  limit: number,
): Promise<GitObject | null> {
  const deltas: Uint8Array[] = []
  let at = offset
  for (;;) {
    if (deltas.length > MAX_DELTAS) throw new Error('Damaged pack')
    // Type and size, and for a delta what it builds on: at most 10 + 20 bytes.
    const head = await slice(pack, at, at + 32)
    let i = 0
    const next = () => {
      const b = head[i++]
      if (b === undefined) throw new Error('Damaged pack')
      return b
    }
    let b = next()
    const kind = (b >> 4) & 7
    let size = b & 15
    for (let scale = 16; b & 0x80; scale *= 128) {
      b = next()
      size += (b & 0x7f) * scale
    }
    const type = TYPES[kind]
    if (size > (type && deltas.length === 0 ? limit : MAX_OBJECT_BYTES)) return null
    let base: number | string | null = null
    if (kind === 6) {
      b = next()
      let back = b & 0x7f
      while (b & 0x80) {
        b = next()
        back = (back + 1) * 128 + (b & 0x7f)
      }
      base = at - back
      if (back <= 0 || base < 12) throw new Error('Damaged pack')
    } else if (kind === 7) {
      base = hex(head.subarray(i, i + 20))
      i += 20
    } else if (!type) throw new Error('Damaged pack')
    // The pack doesn't say how long the compressed data is: read as much as it could be, and no more.
    const packed = await slice(pack, at + i, at + i + size + (size >> 2) + 1024)
    const data = unzlibSync(packed, { out: new Uint8Array(size) })
    if (data.length !== size) throw new Error('Damaged pack')
    const build = (from: GitObject): GitObject | null => {
      let built = from.data
      for (const delta of deltas.reverse()) built = applyDelta(built, delta)
      return built.length > limit ? null : { type: from.type, data: built }
    }
    if (type) return build({ type, data })
    deltas.push(data)
    if (typeof base === 'number') at = base
    else {
      const from = await readObject(git, base ?? '', MAX_OBJECT_BYTES)
      return from && build(from)
    }
  }
}

async function readObject(git: GitFolder, id: string, limit: number): Promise<GitObject | null> {
  const loose = await looseObject(git, id, limit)
  if (loose) return loose
  for (const name of await git.names('objects/pack')) {
    if (!name.endsWith('.idx')) continue
    const idx = await git.file(`objects/pack/${name}`)
    const offset = idx && (await packOffset(idx, id))
    if (offset == null) continue
    const pack = await git.file(`objects/pack/${name.slice(0, -4)}.pack`)
    if (pack) return packedObject(git, pack, offset, limit)
  }
  return null
}

/** An entry of a tree: its mode and object, or null when the tree has no such name. */
function treeEntry(tree: Uint8Array, name: string): { mode: string; id: string } | null {
  const want = latin1(new TextEncoder().encode(name))
  for (let at = 0; at < tree.length; ) {
    const end = tree.indexOf(0, at)
    if (end < 0 || end + 21 > tree.length) throw new Error('Damaged tree')
    const line = latin1(tree.subarray(at, end))
    const space = line.indexOf(' ')
    if (line.slice(space + 1) === want) {
      return { mode: line.slice(0, space), id: hex(tree.subarray(end + 1, end + 21)) }
    }
    at = end + 21
  }
  return null
}

/** The bytes of `path` (its segments, from the top of the repository) in the last commit, up to `limit`. */
export async function committedFile(
  git: GitFolder,
  path: readonly string[],
  limit: number,
): Promise<Uint8Array | null> {
  const head = await headCommit(git)
  const commit = head && (await readObject(git, head, MAX_OBJECT_BYTES))
  if (!commit || commit.type !== 'commit') return null
  let id = /^tree ([0-9a-f]{40})\n/.exec(latin1(commit.data.subarray(0, 46)))?.[1]
  for (const [i, name] of path.entries()) {
    const tree = id && (await readObject(git, id, MAX_OBJECT_BYTES))
    if (!tree || tree.type !== 'tree') return null
    const entry = treeEntry(tree.data, name)
    const last = i === path.length - 1
    // Folders on the way, a plain file at the end: never a link's target or a submodule's commit.
    if (!entry || !(last ? entry.mode.startsWith('100') : entry.mode === '40000')) return null
    id = entry.id
  }
  const blob = id && path.length > 0 ? await readObject(git, id, limit) : null
  return blob?.type === 'blob' ? blob.data : null
}
