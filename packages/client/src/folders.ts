/**
 * Folders on this computer, opened by a browser for the code editor. Chrome, Edge and other Chromium browsers
 * give the page a handle to a folder the person picks (the File System Access API), so files are read and saved
 * in place, as in the desktop app. Safari and Firefox can only hand over a copy: files open the same way, and
 * saving downloads the file.
 *
 * Nothing leaves the browser: no file and no folder name goes to the sync server.
 */

import { clear, createStore, del, get, set } from 'idb-keyval'
import {
  byKindThenName,
  type FileEntry,
  type FilesHost,
  HIDDEN_DIRS,
  MAX_DOCUMENT_BYTES,
  MAX_TEXT_BYTES,
  relativeSegments,
} from './files'

/** A folder that is open in the editor. */
export interface OpenFolder {
  name: string
  files: FilesHost
  /** Where saving goes: into the folder itself, or to the browser's downloads (the folder is a copy). */
  saves: 'disk' | 'download'
}

/** The folder last opened: ready to use, or waiting for a click to let this page read it again. */
export type RememberedFolder = { status: 'open'; folder: OpenFolder } | { status: 'locked'; name: string }

/**
 * Opens folders on this computer in a browser. Each repository (by id; `''` for none) keeps the folder that was
 * opened for it. The desktop app has none of this: there a repository knows its folder (`FilesHost`).
 */
export interface FoldersHost {
  /** Whether saving goes into the folder; when false the browser can only open copies. */
  readonly inPlace: boolean
  /** Asks for a folder. Null when the person cancels. Only from a click. */
  pick(key: string): Promise<OpenFolder | null>
  remembered(key: string): Promise<RememberedFolder | null>
  /** Asks the browser to let this page use the remembered folder again. Only from a click. */
  unlock(key: string): Promise<OpenFolder>
  close(key: string): Promise<void>
  /** Forgets every folder (signing out). */
  reset(): Promise<void>
}

/** A folder's contents by path segments. Refusals are `DOMException`s, as the browser's own are. */
export interface FolderTree {
  list(dir: readonly string[]): Promise<{ name: string; kind: 'file' | 'dir' }[]>
  file(path: readonly string[]): Promise<Blob>
  write(path: readonly string[], data: Uint8Array<ArrayBuffer>): Promise<void>
  /** Makes an empty folder inside an existing one. A copy of a folder leaves this and `remove` out. */
  mkdir?(path: readonly string[]): Promise<void>
  /** Deletes a file, or a folder with everything in it. */
  remove?(path: readonly string[]): Promise<void>
}

// The parts of the File System Access API that TypeScript's DOM library leaves out (Chromium only).
interface PermissionHandle {
  queryPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>
  requestPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>
}
type DirectoryHandle = FileSystemDirectoryHandle & PermissionHandle
type DirectoryPicker = (o: { id: string; mode: 'readwrite' }) => Promise<DirectoryHandle>

const directoryPicker = () =>
  (globalThis as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker

/** The listing stops here, as the desktop app's does. */
const MAX_ENTRIES = 5_000
const isGit = (name: string) => name.toLowerCase() === '.git'
const errorName = (e: unknown) => (e instanceof Error || e instanceof DOMException ? e.name : '')

/** The segments of a path the editor may touch: inside the folder, and never in `.git`. */
function segments(path: string): string[] {
  const parts = relativeSegments(path)
  if (parts.some(isGit)) throw new Error('Files inside .git are off limits.')
  return parts
}

/** Says what went wrong in words, for the refusals a browser gives. */
function explain(e: unknown, path: string): Error {
  switch (errorName(e)) {
    case 'NotFoundError':
      return new Error(`${path || 'The folder'} isn’t there any more.`)
    case 'TypeMismatchError':
      return new Error(`${path} is not the kind of file Astra expected.`)
    case 'NotAllowedError':
    case 'SecurityError':
      return new Error('The browser no longer lets Astra use this folder. Open it again.')
    case 'NoModificationAllowedError':
      return new Error(`${path} is locked by another tab or program.`)
    case 'NotReadableError':
      return new Error(`${path} can’t be read. If it changed on disk, open the folder again.`)
    case 'QuotaExceededError':
      return new Error('The disk is full.')
    default:
      return e instanceof Error ? e : new Error(String(e))
  }
}

/** The last commit's copy of a file, from the nearest `.git` folder above it inside the opened folder. */
async function committed(tree: FolderTree, path: readonly string[]): Promise<string | null> {
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const git = [...path.slice(0, depth), '.git']
    try {
      await tree.list(git)
    } catch (e) {
      if (errorName(e) === 'NotFoundError') continue
      // `.git` is a file in a submodule or a linked worktree: its repository is somewhere else.
      return null
    }
    const { committedFile } = await import('./gitHead')
    const missing = <T>(value: T) => {
      return (e: unknown): T => {
        if (['NotFoundError', 'TypeMismatchError'].includes(errorName(e))) return value
        throw e
      }
    }
    const bytes = await committedFile(
      {
        file: (p) => tree.file([...git, ...p.split('/')]).catch(missing(null)),
        names: (d) =>
          tree.list([...git, ...d.split('/')]).then((es) => es.map((e) => e.name), missing<string[]>([])),
      },
      path.slice(depth),
      MAX_TEXT_BYTES,
    )
    return bytes && decode(bytes)
  }
  return null
}

/** UTF-8 text, or null. A byte order mark stays in the text, so saving writes it back. */
function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

/** The editor's file access over a folder's contents, with the desktop app's rules and limits. */
export function folderFiles(tree: FolderTree): FilesHost {
  const load = async (path: string, limit: number, size: string) => {
    const parts = segments(path)
    try {
      const file = await tree.file(parts)
      if (file.size > limit) throw new Error(`${path} is larger than ${size}.`)
      return new Uint8Array(await file.arrayBuffer())
    } catch (e) {
      throw explain(e, path)
    }
  }
  const store = async (path: string, bytes: Uint8Array, limit: number, size: string) => {
    const parts = segments(path)
    if (parts.length === 0) throw new Error('A file path is required.')
    if (bytes.length > limit) throw new Error(`${path} would be larger than ${size}.`)
    try {
      await tree.write(parts, bytes.slice())
    } catch (e) {
      throw explain(e, path)
    }
  }
  /** The segments of a path that names something: never the folder itself. */
  const named = (path: string) => {
    const parts = segments(path)
    if (parts.length === 0) throw new Error('A path is required.')
    return parts
  }
  /** What is at a path, asked the way the disk answers (so names that differ only in capitals count). */
  const kindAt = async (parts: readonly string[]): Promise<'file' | 'dir' | null> => {
    try {
      await tree.file(parts)
      return 'file'
    } catch (e) {
      if (errorName(e) === 'TypeMismatchError') return 'dir'
      if (errorName(e) === 'NotFoundError') return null
      throw e
    }
  }
  const { mkdir, remove } = tree
  /** Copies a file, or a folder with everything in it (hidden folders too), to a path that is free. */
  const copy = async (from: readonly string[], to: readonly string[], kind: 'file' | 'dir') => {
    if (kind === 'file') {
      await tree.write(to, new Uint8Array(await (await tree.file(from)).arrayBuffer()))
      return
    }
    await mkdir?.(to)
    for (const e of await tree.list(from)) await copy([...from, e.name], [...to, e.name], e.kind)
  }
  const manage: Pick<FilesHost, 'mkdir' | 'rename' | 'remove'> =
    mkdir && remove
      ? {
          async mkdir(_root, path) {
            const parts = named(path)
            try {
              if (await kindAt(parts)) throw new Error(`${path} already exists.`)
              await mkdir(parts)
            } catch (e) {
              throw explain(e, path)
            }
          },
          // A browser can't move a folder on disk, so a move is a copy and then a delete of the original.
          async rename(_root, from, to) {
            const a = named(from)
            const b = named(to)
            if (a.join('/') === b.join('/')) return
            if (b.join('/').startsWith(`${a.join('/')}/`)) throw new Error(`${from} can't move into itself.`)
            try {
              const kind = await kindAt(a)
              if (!kind) throw new Error(`${from} isn’t there any more.`)
              if (await kindAt(b)) throw new Error(`${to} already exists.`)
              try {
                await copy(a, b, kind)
              } catch (e) {
                // Leave no half of a copy behind; the original is untouched.
                await remove(b).catch(() => {})
                throw e
              }
              await remove(a)
            } catch (e) {
              throw explain(e, from)
            }
          },
          async remove(_root, path) {
            const parts = named(path)
            try {
              await remove(parts)
            } catch (e) {
              throw explain(e, path)
            }
          },
        }
      : {}
  return {
    ...manage,
    async list(_root, dir) {
      const parts = segments(dir)
      try {
        return (await tree.list(parts))
          .filter((e) => !HIDDEN_DIRS.includes(e.name.toLowerCase()))
          .slice(0, MAX_ENTRIES)
          .map((e): FileEntry => ({ ...e, path: [...parts, e.name].join('/') }))
          .sort(byKindThenName)
      } catch (e) {
        throw explain(e, dir)
      }
    },
    async read(_root, path) {
      const text = decode(await load(path, MAX_TEXT_BYTES, '2 MB'))
      if (text === null) throw new Error(`${path} is not UTF-8 text.`)
      return text
    },
    readBytes: (_root, path) => load(path, MAX_DOCUMENT_BYTES, '32 MB'),
    write: (_root, path, text) => store(path, new TextEncoder().encode(text), MAX_TEXT_BYTES, '2 MB'),
    writeBytes: (_root, path, bytes) => store(path, bytes, MAX_DOCUMENT_BYTES, '32 MB'),
    async base(_root, path) {
      const parts = segments(path)
      // An unreadable repository only costs the comparison with the last commit.
      return committed(tree, parts).catch(() => null)
    },
  }
}

/** A folder the browser gave this page a handle to: reads and saves are on disk. */
export function handleTree(root: FileSystemDirectoryHandle): FolderTree {
  const walk = async (dir: readonly string[]) => {
    let at = root
    for (const name of dir) at = await at.getDirectoryHandle(name)
    return at
  }
  const parent = (path: readonly string[]) => walk(path.slice(0, -1))
  const nameOf = (path: readonly string[]) => path.at(-1) ?? ''
  // Permission can lapse while the page is open; a change is a key press or a click, so it may ask again.
  const allow = async () => {
    const access = root as DirectoryHandle
    if ((await access.queryPermission?.({ mode: 'readwrite' })) === 'prompt') {
      await access.requestPermission?.({ mode: 'readwrite' })
    }
  }
  return {
    async list(dir) {
      const out: { name: string; kind: 'file' | 'dir' }[] = []
      for await (const [name, handle] of (await walk(dir)).entries()) {
        out.push({ name, kind: handle.kind === 'directory' ? 'dir' : 'file' })
      }
      return out
    },
    async file(path) {
      return (await (await parent(path)).getFileHandle(nameOf(path))).getFile()
    },
    async mkdir(path) {
      await allow()
      await (await parent(path)).getDirectoryHandle(nameOf(path), { create: true })
    },
    async remove(path) {
      await allow()
      await (await parent(path)).removeEntry(nameOf(path), { recursive: true })
    },
    async write(path, data) {
      await allow()
      const file = await (await parent(path)).getFileHandle(nameOf(path), { create: true })
      // The browser writes a copy and swaps it in on close, so a failed save leaves the old file whole.
      const out = await file.createWritable()
      try {
        await out.write(data)
        await out.close()
      } catch (e) {
        await out.abort().catch(() => {})
        throw e
      }
    },
  }
}

/**
 * A copy of a folder, from a browser that can't open one in place: `files` by path inside it. A saved file is
 * kept here, so it reads back as saved, and goes to `download`.
 */
export function copiedTree(
  files: Iterable<readonly [string, Blob]>,
  download: (name: string, data: Blob) => void,
): FolderTree {
  type Dir = Map<string, Dir | Blob>
  const root: Dir = new Map()
  const missing = () => new DOMException('No such file or folder', 'NotFoundError')
  const mismatch = () => new DOMException('Not that kind of entry', 'TypeMismatchError')
  for (const [path, blob] of files) {
    const parts = path.split('/')
    const name = parts.pop() ?? ''
    let at = root
    for (const part of parts) {
      let next = at.get(part)
      if (!(next instanceof Map)) {
        next = new Map()
        at.set(part, next)
      }
      at = next
    }
    at.set(name, blob)
  }
  const walk = (dir: readonly string[]) => {
    let at = root
    for (const name of dir) {
      const next = at.get(name)
      if (!next) throw missing()
      if (!(next instanceof Map)) throw mismatch()
      at = next
    }
    return at
  }
  return {
    list: async (dir) =>
      [...walk(dir)].map(([name, e]) => ({ name, kind: e instanceof Map ? 'dir' : 'file' })),
    async file(path) {
      const found = walk(path.slice(0, -1)).get(path.at(-1) ?? '')
      if (!found) throw missing()
      if (found instanceof Map) throw mismatch()
      return found
    },
    async write(path, data) {
      const dir = walk(path.slice(0, -1))
      const name = path.at(-1) ?? ''
      if (dir.get(name) instanceof Map) throw mismatch()
      const blob = new Blob([data])
      dir.set(name, blob)
      download(name, blob)
    },
  }
}

function download(name: string, data: Blob) {
  const url = URL.createObjectURL(data)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.style.display = 'none'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** Asks for a folder with a file input, which every current browser has: a copy of its files. */
function pickCopy(): Promise<OpenFolder | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.webkitdirectory = true
    input.addEventListener('cancel', () => resolve(null))
    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])]
      const name = files[0]?.webkitRelativePath.split('/')[0]
      if (!name) return reject(new Error('That folder has no files in it.'))
      const inside = files.map((f) => [f.webkitRelativePath.slice(name.length + 1), f] as const)
      resolve({ name, files: folderFiles(copiedTree(inside, download)), saves: 'download' })
    })
    input.click()
  })
}

/** Where the handles are kept between visits (a handle is not permission: the browser asks again). */
export interface FolderStorage {
  get(key: string): Promise<FileSystemDirectoryHandle | null>
  set(key: string, handle: FileSystemDirectoryHandle): Promise<void>
  remove(key: string): Promise<void>
  clear(): Promise<void>
}

/** IndexedDB, one record per folder, for this origin. */
export function browserFolderStorage(): FolderStorage {
  const db = createStore('astra-folders', 'folders')
  return {
    get: async (key) => (await get<FileSystemDirectoryHandle>(key, db)) ?? null,
    set: (key, handle) => set(key, handle, db),
    remove: (key) => del(key, db),
    clear: () => clear(db),
  }
}

/**
 * This browser's folders for one person's workspace (`scope`), or undefined in a browser that opens none.
 */
export function browserFolders(
  scope: string,
  storage: FolderStorage = browserFolderStorage(),
): FoldersHost | undefined {
  const inPlace = directoryPicker() !== undefined
  if (
    !inPlace &&
    !(typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype)
  )
    return undefined
  /** Open in this page: coming back to the editor doesn't read (or, for a copy, ask) again. */
  const open = new Map<string, OpenFolder>()
  const id = (key: string) => `${scope}/${key}`
  const opened = (key: string, handle: FileSystemDirectoryHandle): OpenFolder => {
    const folder: OpenFolder = { name: handle.name, files: folderFiles(handleTree(handle)), saves: 'disk' }
    open.set(key, folder)
    return folder
  }
  return {
    inPlace,
    async pick(key) {
      const picker = directoryPicker()
      if (!picker) {
        const folder = await pickCopy()
        if (folder) open.set(key, folder)
        return folder
      }
      let handle: DirectoryHandle
      try {
        handle = await picker({ id: 'astra', mode: 'readwrite' })
      } catch (e) {
        if (errorName(e) === 'AbortError') return null
        throw e
      }
      // Without storage (a private window) the folder is open until the page reloads.
      await storage.set(id(key), handle).catch(() => {})
      return opened(key, handle)
    },
    async remembered(key) {
      const folder = open.get(key)
      if (folder) return { status: 'open', folder }
      const handle: DirectoryHandle | null = await storage.get(id(key)).catch(() => null)
      if (!handle) return null
      const access = (await handle.queryPermission?.({ mode: 'readwrite' })) ?? 'granted'
      return access === 'granted'
        ? { status: 'open', folder: opened(key, handle) }
        : { status: 'locked', name: handle.name }
    },
    async unlock(key) {
      const handle: DirectoryHandle | null = await storage.get(id(key)).catch(() => null)
      if (!handle) throw new Error('Astra no longer remembers that folder. Open it again.')
      const access = (await handle.requestPermission?.({ mode: 'readwrite' })) ?? 'granted'
      if (access !== 'granted') throw new Error(`The browser didn’t let Astra use ${handle.name}.`)
      return opened(key, handle)
    },
    async close(key) {
      open.delete(key)
      await storage.remove(id(key)).catch(() => {})
    },
    async reset() {
      open.clear()
      await storage.clear().catch(() => {})
    },
  }
}
