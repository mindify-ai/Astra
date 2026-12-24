/** One row of a folder listing. `path` is relative to the root and uses `/` separators. */
export interface FileEntry {
  name: string
  path: string
  kind: 'file' | 'dir'
}

/**
 * Reads and writes the files of a repository folder for the code editor. Every `path`/`dir` is relative
 * to `root` ("" is the root itself); implementations refuse anything that would leave `root`.
 * The desktop shell provides one backed by the disk, a browser one for a folder it opened (`folders.ts`); the
 * demo and tests use `memoryFiles`.
 */
export interface FilesHost {
  /** The folder's entries, folders first, then by name. */
  list(root: string, dir: string): Promise<FileEntry[]>
  /** A UTF-8 text file's contents. */
  read(root: string, path: string): Promise<string>
  /**
   * A file's raw bytes, for files that aren't text: a binary mesh a preview draws, or a document (PDF, Office
   * files, books, mail). Hosts that can't read bytes leave it out; meshes then stay text only, and the editor
   * says so instead of opening a document.
   */
  readBytes?(root: string, path: string): Promise<Uint8Array>
  /** Replaces a file's contents (creating the file if its folder exists). */
  write(root: string, path: string, text: string): Promise<void>
  /**
   * The file as last committed (git `HEAD`), which the editor colours changes against. Null when there is
   * no committed copy (a new file, or a folder outside version control). Hosts without version control leave
   * it out, and the editor compares with the last saved text instead.
   */
  base?(root: string, path: string): Promise<string | null>
  /** Replaces a file with these bytes (same rules as `write`). Left out by read-only hosts. */
  writeBytes?(root: string, path: string, bytes: Uint8Array): Promise<void>
}

/** The largest file `readBytes` and `writeBytes` handle; the desktop shell enforces the same limit. */
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024

/** The largest file `read` and `write` handle; the desktop shell enforces the same limit. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024

/** What a memory tree holds for a file: text, bytes, or bytes fetched the first time the file is opened. */
export type MemoryFile = string | Uint8Array | (() => Promise<Uint8Array>)

/** Folders the explorer never shows: version control internals and build output. */
export const HIDDEN_DIRS: readonly string[] = ['.git', 'node_modules', 'target']

/** Splits a relative path into its segments, refusing absolute paths and `..`. */
export function relativeSegments(path: string): string[] {
  if (path.startsWith('/') || path.startsWith('\\') || /^[a-zA-Z]:/.test(path)) {
    throw new Error(`Path must be relative to the repository: ${path}`)
  }
  const parts = path.split(/[\\/]/).filter((p) => p !== '' && p !== '.')
  if (parts.some((p) => p === '..')) throw new Error(`Path leaves the repository: ${path}`)
  return parts
}

/** The explorer's order: folders first, then by name. */
export const byKindThenName = (a: FileEntry, b: FileEntry) =>
  a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1

/**
 * An in-memory file tree (the web demo and tests). Keys are file paths relative to the root; folders are
 * implied by them. One tree serves every `root`.
 */
export function memoryFiles(
  /** Text files, bytes for a binary file, or a function that fetches the bytes when the file is first opened. */
  initial: Record<string, MemoryFile>,
  /** Committed copies by path, for `base`; leave it out for a tree without version control. */
  bases?: Record<string, string>,
): FilesHost {
  const files = new Map<string, MemoryFile>()
  for (const [path, file] of Object.entries(initial)) files.set(relativeSegments(path).join('/'), file)
  const hasDir = (dir: string) => dir === '' || [...files.keys()].some((p) => p.startsWith(`${dir}/`))

  const committed = bases
    ? new Map(Object.entries(bases).map(([p, t]) => [relativeSegments(p).join('/'), t]))
    : null

  return {
    ...(committed
      ? {
          base: async (_root: string, path: string) =>
            committed.get(relativeSegments(path).join('/')) ?? null,
        }
      : {}),
    async list(_root, dir) {
      const d = relativeSegments(dir).join('/')
      if (!hasDir(d)) throw new Error(`No such folder: ${dir}`)
      const prefix = d ? `${d}/` : ''
      const seen = new Map<string, FileEntry>()
      for (const p of files.keys()) {
        if (!p.startsWith(prefix)) continue
        const rest = p.slice(prefix.length).split('/')
        const name = rest[0] ?? ''
        if (!name || seen.has(name) || HIDDEN_DIRS.includes(name)) continue
        seen.set(name, { name, path: prefix + name, kind: rest.length > 1 ? 'dir' : 'file' })
      }
      return [...seen.values()].sort(byKindThenName)
    },
    async read(_root, path) {
      const file = files.get(relativeSegments(path).join('/'))
      if (file === undefined) throw new Error(`No such file: ${path}`)
      if (typeof file !== 'string') throw new Error(`${path} is not UTF-8 text.`)
      return file
    },
    async write(_root, path, text) {
      files.set(writable(path), text)
    },
    async readBytes(_root, path) {
      const key = relativeSegments(path).join('/')
      const file = files.get(key)
      if (file === undefined) throw new Error(`No such file: ${path}`)
      if (typeof file === 'string') return new TextEncoder().encode(file)
      // Not `instanceof`: bytes made in another realm (a worker, a frame) are still bytes.
      if (typeof file !== 'function') return file.slice()
      const bytes = await file()
      // Keep what was fetched, unless the file was written meanwhile.
      if (files.get(key) === file) files.set(key, bytes)
      return bytes.slice()
    },
    async writeBytes(_root, path, bytes) {
      if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error(`${path} would be larger than 32 MB.`)
      files.set(writable(path), bytes.slice())
    },
  }

  function writable(path: string): string {
    const parts = relativeSegments(path)
    if (parts.length === 0) throw new Error('A file path is required')
    const key = parts.join('/')
    if (hasDir(key)) throw new Error(`Not a file: ${path}`)
    return key
  }
}
