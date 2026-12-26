import { type FileEntry, type FilesHost, MAX_DOCUMENT_BYTES } from '@astra/client'

/**
 * What the explorer's changes are made of, apart from the screen: names, paths, a copy made through any
 * `FilesHost`, and the files a drop or a paste carries.
 */

export const baseName = (path: string) => path.split('/').pop() ?? path
export const parentOf = (path: string) => path.split('/').slice(0, -1).join('/')
export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

/** Whether `path` is `dir` or something inside it. */
export const isWithin = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`)

/** Where `path` is once `from` has moved to `to`; null when the move doesn't touch it. */
export function rebase(path: string, from: string, to: string): string | null {
  return isWithin(path, from) ? to + path.slice(from.length) : null
}

/** Why a name can't be used for a file or a folder; null when it can. */
export function nameProblem(name: string): string | null {
  if (!name) return 'A name is required.'
  if (/[\\/]/.test(name)) return 'A name can’t contain a slash.'
  if (name === '.' || name === '..') return `${name} isn’t a name.`
  if (name.toLowerCase() === '.git') return '.git is off limits.'
  // Control characters end a path early on some hosts.
  for (const c of name) if (c.charCodeAt(0) < 32) return 'A name can’t contain a line break or a tab.'
  return null
}

/**
 * A name close to `name` that isn't `taken`: `notes copy.md`, then `notes copy 2.md`. Capitals are ignored,
 * as most disks ignore them.
 */
export function freeName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((n) => n.toLowerCase()))
  if (!used.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let n = 1; ; n++) {
    const next = `${stem} copy${n > 1 ? ` ${n}` : ''}${ext}`
    if (!used.has(next.toLowerCase())) return next
  }
}

/**
 * Copies a file, or a folder with what the explorer lists in it (so not `.git`, `node_modules` or `target`),
 * to a path that is free. It goes file by file through the host, so it works wherever the files are.
 */
export async function copyEntry(
  files: FilesHost,
  root: string,
  from: string,
  to: string,
  kind: FileEntry['kind'],
): Promise<void> {
  if (kind === 'file') {
    if (files.readBytes && files.writeBytes) {
      await files.writeBytes(root, to, await files.readBytes(root, from))
    } else {
      await files.write(root, to, await files.read(root, from))
    }
    return
  }
  if (!files.mkdir) throw new Error('Folders can’t be copied here.')
  await files.mkdir(root, to)
  for (const e of await files.list(root, from)) {
    await copyEntry(files, root, e.path, joinPath(to, e.name), e.kind)
  }
}

/** Something brought in from this computer: a file at a path below where it lands, or (null) an empty folder. */
export interface Upload {
  path: string
  file: File | null
}

/** The most files one drop or paste brings in. */
export const MAX_UPLOADS = 2_000

// The parts of the drag-and-drop entries API this file reads (every current browser has them).
interface Entry {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?(ok: (f: File) => void, fail: (e: unknown) => void): void
  createReader?(): { readEntries(ok: (es: Entry[]) => void, fail: (e: unknown) => void): void }
}

async function walk(entry: Entry, path: string, out: Upload[]): Promise<void> {
  if (out.length > MAX_UPLOADS) return
  if (entry.isFile && entry.file) {
    const read = entry.file.bind(entry)
    out.push({ path, file: await new Promise<File>((ok, fail) => read(ok, fail)) })
    return
  }
  const reader = entry.createReader?.()
  if (!reader) return
  let empty = true
  // A folder is read in batches until one comes back empty.
  for (;;) {
    const batch = await new Promise<Entry[]>((ok, fail) => reader.readEntries(ok, fail))
    if (batch.length === 0) break
    empty = false
    for (const e of batch) await walk(e, `${path}/${e.name}`, out)
  }
  if (empty) out.push({ path, file: null })
}

/**
 * The files a drop or a paste carries, folders included with everything in them. Call it while the event is
 * being handled: a browser empties the transfer once the handler returns, so the entries are taken first.
 */
export function transferFiles(data: DataTransfer): Promise<Upload[]> {
  const entries: Entry[] = []
  const plain: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const entry = (item as { webkitGetAsEntry?: () => Entry | null }).webkitGetAsEntry?.() ?? null
    if (entry) entries.push(entry)
    else {
      const file = item.getAsFile()
      if (file) plain.push(file)
    }
  }
  // A browser that lists no items still lists the files.
  if (entries.length === 0 && plain.length === 0) plain.push(...Array.from(data.files ?? []))
  return (async () => {
    const out: Upload[] = plain.map((file) => ({ path: file.name, file }))
    for (const e of entries) await walk(e, e.name, out)
    return out
  })()
}

/** A file's bytes, refusing one the editor's hosts wouldn't take. */
export async function uploadBytes(file: File): Promise<Uint8Array> {
  if (file.size > MAX_DOCUMENT_BYTES) throw new Error(`${file.name} is larger than 32 MB.`)
  return new Uint8Array(await file.arrayBuffer())
}
