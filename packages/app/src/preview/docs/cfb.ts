import { DocumentError, Reader, utf16le } from './bytes'

/**
 * A reader for OLE compound files, the container of the Office 97–2003 formats (.doc, .xls, .ppt) and of
 * Outlook messages (.msg): a small file system of storages (folders) and streams inside one file.
 */
export interface CfbEntry {
  name: string
  /** Storage names joined with `/`, from the root. */
  path: string
  storage: boolean
  size: number
}

export interface Cfb {
  entries: CfbEntry[]
  /** A stream's bytes by path (case-insensitive), or null when there is no such stream. */
  read(path: string): Uint8Array | null
  /** The entries directly inside a storage ('' is the root). */
  children(path: string): CfbEntry[]
}

const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const END = 0xfffffffe
const FREE = 0xffffffff

export function isCfb(bytes: Uint8Array): boolean {
  return SIGNATURE.every((b, i) => bytes[i] === b)
}

interface Dir extends CfbEntry {
  start: number
  left: number
  right: number
  child: number
  type: number
}

export function readCfb(bytes: Uint8Array, what = 'file'): Cfb {
  const damaged = () => new DocumentError(`This ${what} is damaged: its container can't be read.`)
  if (!isCfb(bytes)) throw new DocumentError(`This isn't a valid ${what}: it has no OLE container.`)
  const r = new Reader(bytes)
  const shift = r.u16(30)
  const miniShift = r.u16(32)
  if ((shift !== 9 && shift !== 12) || miniShift !== 6) throw damaged()
  const size = 1 << shift
  const perSector = size / 4
  const at = (sector: number) => (sector + 1) * size
  const cutoff = r.u32(56)
  const maxSectors = Math.ceil(bytes.length / size) + 1

  // The FAT's own sectors: 109 in the header, the rest in a chain of DIFAT sectors.
  const fatSectors: number[] = []
  for (let i = 0; i < 109; i++) {
    const s = r.u32(76 + i * 4)
    if (s !== FREE && s !== END) fatSectors.push(s)
  }
  let difat = r.u32(68)
  for (let guard = 0; difat !== END && difat !== FREE; guard++) {
    if (guard > maxSectors) throw damaged()
    for (let i = 0; i < perSector - 1; i++) {
      const s = r.u32(at(difat) + i * 4)
      if (s !== FREE && s !== END) fatSectors.push(s)
    }
    difat = r.u32(at(difat) + (perSector - 1) * 4)
  }
  const fat = (sector: number): number => {
    const holder = fatSectors[Math.floor(sector / perSector)]
    if (holder === undefined) throw damaged()
    return r.u32(at(holder) + (sector % perSector) * 4)
  }
  const chain = (start: number): number[] => {
    const out: number[] = []
    for (let s = start; s !== END && s !== FREE; s = fat(s)) {
      if (out.length > maxSectors) throw damaged()
      out.push(s)
    }
    return out
  }
  const readChain = (start: number, length: number | null): Uint8Array => {
    const sectors = chain(start)
    const total = length ?? sectors.length * size
    const out = new Uint8Array(total)
    let done = 0
    for (const s of sectors) {
      if (done >= total) break
      const n = Math.min(size, total - done)
      // The last sector of a file may be cut short; what is there is copied.
      const from = at(s)
      out.set(bytes.subarray(from, Math.min(from + n, bytes.length)), done)
      done += n
    }
    return out
  }

  const dirBytes = new Reader(readChain(r.u32(48), null))
  const dirs: Dir[] = []
  for (let o = 0; o + 128 <= dirBytes.length; o += 128) {
    const nameBytes = Math.max(0, Math.min(64, dirBytes.u16(o + 64)) - 2)
    const type = dirBytes.u8(o + 66)
    dirs.push({
      name: utf16le(dirBytes.slice(o, o + nameBytes)),
      path: '',
      storage: type === 1 || type === 5,
      type,
      left: dirBytes.u32(o + 68),
      right: dirBytes.u32(o + 72),
      child: dirBytes.u32(o + 76),
      start: dirBytes.u32(o + 116),
      // Version 3 files leave the high half of the size undefined.
      size: dirBytes.u32(o + 120),
    })
  }
  const root = dirs[0]
  if (root?.type !== 5) throw damaged()

  // Each storage's children form a binary tree linked by left/right; walk it into paths.
  const entries: Dir[] = []
  const seen = new Set<number>()
  const walk = (id: number, parent: string) => {
    const stack = [id]
    while (stack.length > 0) {
      const i = stack.pop() as number
      const d = dirs[i]
      if (!d || i === FREE || seen.has(i)) continue
      seen.add(i)
      if (d.type !== 1 && d.type !== 2) continue
      d.path = parent ? `${parent}/${d.name}` : d.name
      entries.push(d)
      stack.push(d.left, d.right)
      if (d.storage) walk(d.child, d.path)
    }
  }
  walk(root.child, '')
  entries.sort((a, b) => a.path.localeCompare(b.path))

  // Small streams live in the mini stream (the root entry's own stream), in 64-byte sectors.
  let mini: Uint8Array | null = null
  let miniFat: Reader | null = null
  const readMini = (start: number, length: number): Uint8Array => {
    mini ??= readChain(root.start, root.size)
    miniFat ??= new Reader(readChain(r.u32(60), null))
    const out = new Uint8Array(length)
    let done = 0
    let s = start
    for (let guard = 0; s !== END && s !== FREE && done < length; guard++) {
      if (guard > mini.length / 64 + 1) throw damaged()
      const n = Math.min(64, length - done)
      out.set(mini.subarray(s * 64, s * 64 + n), done)
      done += n
      s = miniFat.u32(s * 4)
    }
    return out
  }

  const byPath = new Map(entries.map((e) => [e.path.toLowerCase(), e]))
  return {
    entries,
    read(path) {
      const d = byPath.get(path.toLowerCase())
      if (!d || d.storage) return null
      if (d.size === 0) return new Uint8Array(0)
      return d.size < cutoff ? readMini(d.start, d.size) : readChain(d.start, d.size)
    },
    children(path) {
      const prefix = path ? `${path.toLowerCase()}/` : ''
      return entries.filter(
        (e) => e.path.toLowerCase().startsWith(prefix) && !e.path.slice(prefix.length).includes('/'),
      )
    },
  }
}
