import type { FileEntry, FilesHost } from '@astra/client'
import {
  buttonClass,
  ChevronLeftIcon,
  cx,
  Eyebrow,
  FileIcon,
  FilePlusIcon,
  FolderPlusIcon,
  ReloadIcon,
  ResizeHandle,
  Spec,
  UploadIcon,
} from '@astra/ui'
import {
  type ClipboardEvent,
  type ComponentProps,
  type DragEvent,
  Fragment,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useHost, usePlatform } from '../context'
import { hostLabel } from '../shared/ssh'
import {
  baseName,
  copyEntry,
  freeName,
  isWithin,
  joinPath,
  MAX_UPLOADS,
  nameProblem,
  parentOf,
  transferFiles,
  type Upload,
  uploadBytes,
} from './explorerOps'

/** A folder's listing, as far as it has been read. */
export type Dir =
  | { status: 'loading' }
  | { status: 'ready'; entries: FileEntry[] }
  | { status: 'error'; error: string }

/** How an open file differs: edited since the last save, or saved but changed since the last commit. */
export type Edit = 'unsaved' | 'changed'

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** A name being typed into the tree: a new file or folder in `dir`, or a new name for what is at `path`. */
type Editing = { mode: 'file' | 'folder'; dir: string } | { mode: 'rename'; path: string }

/** A question the explorer waits on before it goes on. */
type Ask =
  | { kind: 'delete'; entry: FileEntry }
  | { kind: 'conflict'; dir: string; items: Upload[]; clashes: string[]; taken: string[] }

type Row =
  | { kind: 'entry'; entry: FileEntry; level: number }
  | { kind: 'note'; id: string; level: number; text: string; error?: boolean }
  | { kind: 'input'; level: number }

function visibleRows(
  dirs: Record<string, Dir>,
  expanded: ReadonlySet<string>,
  /** The folder a new file or folder is being named in, if any. */
  creating: string | null,
): Row[] {
  const rows: Row[] = []
  const walk = (dir: string, level: number) => {
    if (creating === dir) rows.push({ kind: 'input', level })
    const d = dirs[dir]
    if (!d || d.status === 'loading') {
      rows.push({ kind: 'note', id: `${dir}:loading`, level, text: 'Loading…' })
      return
    }
    if (d.status === 'error') {
      rows.push({ kind: 'note', id: `${dir}:error`, level, text: d.error, error: true })
      return
    }
    if (d.entries.length === 0 && creating !== dir) {
      const text = dir === '' ? 'This folder is empty.' : 'Empty folder'
      rows.push({ kind: 'note', id: `${dir}:empty`, level, text })
    }
    for (const entry of d.entries) {
      rows.push({ kind: 'entry', entry, level })
      if (entry.kind === 'dir' && expanded.has(entry.path)) walk(entry.path, level + 1)
    }
  }
  walk('', 1)
  return rows
}

const toolClass =
  'flex size-6 shrink-0 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-surface-raised hover:text-ink disabled:opacity-50'

/**
 * The explorer: the folder's tree, and (where the host can change files) what a file sidebar does. New files
 * and folders, renaming in place, delete, cut, copy and paste, dragging to move, and files brought in from
 * this computer by a button, a drop or a paste. The editor's open tabs follow through `onMoved`/`onRemoved`.
 */
export function Explorer({
  files,
  root,
  repoName,
  remote,
  dirs,
  expanded,
  active,
  edited,
  editedDirs,
  width,
  handle,
  refreshing,
  onRefresh,
  onToggle,
  onExpand,
  onCollapse,
  onOpen,
  onChanged,
  onMoved,
  onRemoved,
}: {
  files: FilesHost
  root: string
  repoName: string
  /** The connected host the files are on (its alias); this machine when left out. */
  remote?: string
  dirs: Record<string, Dir>
  expanded: ReadonlySet<string>
  active: string | null
  /** Open files with edits, and the folders above them, marked with a dot. */
  edited: ReadonlyMap<string, Edit>
  editedDirs: ReadonlySet<string>
  width: number
  handle: Omit<ComponentProps<typeof ResizeHandle>, 'label'>
  refreshing: boolean
  onRefresh: () => void
  onToggle: (path: string) => void
  /** Opens a folder that is closed (the root, `''`, always is open). */
  onExpand: (path: string) => void
  onCollapse: (path: string) => void
  onOpen: (path: string) => void
  /** These folders hold something new: list them again. */
  onChanged: (dirs: string[]) => void
  /** A file or a folder moved, with everything in it. */
  onMoved: (from: string, to: string) => void
  /** A file or a folder was deleted, with everything in it. */
  onRemoved: (path: string) => void
}) {
  const host = useHost()
  const { platform } = usePlatform()
  /** Whether the files can be changed here; a copy of a folder is only browsed. */
  const manage = !!(files.mkdir && files.rename && files.remove)

  const [focused, setFocused] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [editError, setEditError] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FileEntry | null } | null>(null)
  /** What was cut or copied here, for paste. */
  const [clip, setClip] = useState<{ entry: FileEntry; cut: boolean } | null>(null)
  /** The folder a drag would drop into (`''` is the root). */
  const [dropDir, setDropDir] = useState<string | null>(null)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refs = useRef(new Map<string, HTMLDivElement>())
  const keyboard = useRef(false)
  /** A row to focus once it is listed (something just made, moved or renamed). */
  const wanted = useRef<string | null>(null)
  const editingRef = useRef(editing)
  editingRef.current = editing
  const picker = useRef<HTMLInputElement>(null)
  const pickInto = useRef('')
  /** The row being dragged, and the closed folder a drag is resting on. */
  const dragged = useRef<FileEntry | null>(null)
  const spring = useRef<{ path: string; timer: ReturnType<typeof setTimeout> } | null>(null)
  const pasted = useRef(false)

  const rows = visibleRows(dirs, expanded, editing && editing.mode !== 'rename' ? editing.dir : null)
  const entries = rows.flatMap((r) => (r.kind === 'entry' ? [r] : []))
  const tabStop = entries.some((r) => r.entry.path === focused) ? focused : (entries[0]?.entry.path ?? null)
  const selected = entries.find((r) => r.entry.path === focused)?.entry ?? null
  /** Where something new goes: into the selected folder, else beside the selected file, else the root. */
  const folderOf = (entry: FileEntry | null) =>
    entry ? (entry.kind === 'dir' ? entry.path : parentOf(entry.path)) : ''
  const place = (dir: string) => dir || repoName

  useEffect(() => {
    if (keyboard.current && tabStop) refs.current.get(tabStop)?.focus()
    keyboard.current = false
  }, [tabStop])
  useEffect(() => {
    // A name being typed, or a question being asked, has the focus for now.
    if (editing || ask) return
    const el = wanted.current ? refs.current.get(wanted.current) : null
    if (!el) return
    wanted.current = null
    el.focus()
  })
  useEffect(
    () => () => {
      if (spring.current) clearTimeout(spring.current.timer)
    },
    [],
  )

  const select = (path: string) => {
    wanted.current = null
    setFocused(path)
  }
  const want = (path: string) => {
    wanted.current = path
    setFocused(path)
  }

  /** Does a change, saying what it is while it runs and why it failed when it does. */
  const run = async (label: string, work: () => Promise<void>) => {
    setError(null)
    setBusy(label)
    try {
      await work()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(null)
    }
  }
  /** Drops a question unanswered; focus goes back to the row it was about. */
  const dismiss = () => {
    if (ask?.kind === 'delete') wanted.current = ask.entry.path
    setAsk(null)
  }
  const namesIn = async (dir: string) => (await files.list(root, dir)).map((e) => e.name)

  // ── Naming in place ──────────────────────────────────────────────────────

  const startCreate = (mode: 'file' | 'folder', dir: string) => {
    onExpand(dir)
    setAsk(null)
    setEditError(null)
    setEditing({ mode, dir })
  }
  const startRename = (entry: FileEntry) => {
    setAsk(null)
    setEditError(null)
    setEditing({ mode: 'rename', path: entry.path })
  }
  const cancelEdit = () => {
    const was = editingRef.current
    editingRef.current = null
    setEditing(null)
    setEditError(null)
    if (was?.mode === 'rename') want(was.path)
  }
  /** Takes the typed name. `leaving` is focus going elsewhere: a name that can't be used is then dropped. */
  const commitEdit = (value: string, leaving: boolean) => {
    const e = editingRef.current
    if (!e) return
    const name = value.trim()
    if (!name || (e.mode === 'rename' && name === baseName(e.path))) return cancelEdit()
    const dir = e.mode === 'rename' ? parentOf(e.path) : e.dir
    const listed = dirs[dir]
    const problem =
      nameProblem(name) ??
      (listed?.status === 'ready' &&
      listed.entries.some((x) => x.name === name && !(e.mode === 'rename' && x.path === e.path))
        ? `${name} is already in this folder.`
        : null)
    if (problem) {
      if (leaving) cancelEdit()
      else setEditError(problem)
      return
    }
    editingRef.current = null
    setEditing(null)
    setEditError(null)
    const path = joinPath(dir, name)
    void run(e.mode === 'rename' ? 'RENAMING' : 'CREATING', async () => {
      if (e.mode === 'rename') {
        await files.rename?.(root, e.path, path)
        onMoved(e.path, path)
      } else if (e.mode === 'folder') {
        await files.mkdir?.(root, path)
        onChanged([dir])
      } else {
        // The listing on screen may be old: writing would replace a file that appeared since.
        if ((await namesIn(dir)).includes(name)) throw new Error(`${name} is already in this folder.`)
        await files.write(root, path, '')
        onChanged([dir])
        onOpen(path)
      }
      want(path)
    })
  }

  // ── Move, copy, delete ───────────────────────────────────────────────────

  /** Puts `entry` into `dir`: moved there, or as a copy under a name that is free. */
  const transfer = (entry: FileEntry, dir: string, copy: boolean) =>
    run(copy ? `COPYING ${entry.name}` : `MOVING ${entry.name}`, async () => {
      if (!copy && parentOf(entry.path) === dir) return
      if (entry.kind === 'dir' && isWithin(dir, entry.path)) {
        throw new Error(`${entry.name} can’t go into itself.`)
      }
      const taken = await namesIn(dir)
      if (copy) {
        const to = joinPath(dir, freeName(entry.name, taken))
        await copyEntry(files, root, entry.path, to, entry.kind)
        onChanged([dir])
        onExpand(dir)
        want(to)
        return
      }
      if (taken.includes(entry.name)) throw new Error(`${entry.name} is already in ${place(dir)}.`)
      const to = joinPath(dir, entry.name)
      await files.rename?.(root, entry.path, to)
      onMoved(entry.path, to)
      onExpand(dir)
      want(to)
    })

  const paste = (dir: string) => {
    if (!clip) return
    void transfer(clip.entry, dir, !clip.cut)
    if (clip.cut) setClip(null)
  }

  const remove = (entry: FileEntry) =>
    run(`DELETING ${entry.name}`, async () => {
      await files.remove?.(root, entry.path)
      if (clip && isWithin(clip.entry.path, entry.path)) setClip(null)
      onRemoved(entry.path)
    })

  const copyPath = (path: string) => {
    const copy = host.copy ?? ((text: string) => navigator.clipboard.writeText(text))
    copy(path).catch(() => setError('The path couldn’t be copied.'))
  }

  // ── Files from this computer ─────────────────────────────────────────────

  /** Writes what was brought in, folder by folder, and says which files couldn't be written. */
  const upload = (dir: string, items: Upload[], replaced: boolean) =>
    run('UPLOADING', async () => {
      const made = new Set<string>()
      const failed: string[] = []
      const ensure = async (path: string) => {
        if (path === dir || made.has(path)) return
        await ensure(parentOf(path))
        made.add(path)
        // It may be there already; if it couldn't be made, the files meant for it say so.
        await files.mkdir?.(root, path).catch(() => {})
      }
      let done = 0
      for (const item of items) {
        done += 1
        if (items.length > 1) setBusy(`UPLOADING ${done}/${items.length}`)
        const path = joinPath(dir, item.path)
        try {
          if (!item.file) {
            await ensure(path)
            continue
          }
          await ensure(parentOf(path))
          const bytes = await uploadBytes(item.file)
          if (files.writeBytes) await files.writeBytes(root, path, bytes)
          else await files.write(root, path, new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        } catch (err) {
          failed.push(message(err))
        }
      }
      onExpand(dir)
      // A replaced file may be open in a tab: read everything again.
      if (replaced) onRefresh()
      else onChanged([dir, ...made])
      const first = items[0]
      if (first && failed.length < items.length) want(joinPath(dir, first.path.split('/')[0] ?? ''))
      if (failed.length > 0) {
        throw new Error(
          failed.length === 1
            ? (failed[0] ?? '')
            : `${failed[0]} ${failed.length - 1} more couldn’t be added.`,
        )
      }
    })

  /** Brings files in, asking first when some of their names are taken where they land. */
  const startUpload = (dir: string, all: Upload[]) => {
    // A repository's own `.git` stays where it is: no host writes into one.
    const items = all.filter((i) => !i.path.split('/').some((p) => p.toLowerCase() === '.git'))
    if (items.length === 0) return
    if (items.length > MAX_UPLOADS) {
      setError(`That is more than ${MAX_UPLOADS.toLocaleString('en-US')} files. Bring them in in parts.`)
      return
    }
    void run('UPLOADING', async () => {
      const taken = await namesIn(dir)
      const tops = [...new Set(items.map((i) => i.path.split('/')[0] ?? ''))]
      const clashes = tops.filter((t) => taken.includes(t))
      if (clashes.length > 0) setAsk({ kind: 'conflict', dir, items, clashes, taken })
      else await upload(dir, items, false)
    })
  }

  const settle = (how: 'replace' | 'both' | 'skip') => {
    if (ask?.kind !== 'conflict') return
    const { dir, items, clashes, taken } = ask
    setAsk(null)
    if (how === 'replace') return void upload(dir, items, true)
    if (how === 'skip') {
      const rest = items.filter((i) => !clashes.includes(i.path.split('/')[0] ?? ''))
      return rest.length > 0 ? void upload(dir, rest, false) : undefined
    }
    const used = [...taken]
    const renamed = new Map<string, string>()
    for (const c of clashes) {
      const next = freeName(c, used)
      used.push(next)
      renamed.set(c, next)
    }
    void upload(
      dir,
      items.map((i) => {
        const [top = '', ...rest] = i.path.split('/')
        return { ...i, path: [renamed.get(top) ?? top, ...rest].join('/') }
      }),
      false,
    )
  }

  const pickFiles = (dir: string) => {
    pickInto.current = dir
    picker.current?.click()
  }

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (!manage || e.target instanceof HTMLInputElement) return
    pasted.current = true
    const dir = folderOf(selected)
    if (e.clipboardData?.files?.length) {
      e.preventDefault()
      transferFiles(e.clipboardData).then(
        (items) => startUpload(dir, items),
        (err: unknown) => setError(message(err)),
      )
    } else if (clip) {
      e.preventDefault()
      paste(dir)
    }
  }

  // ── Drag and drop ────────────────────────────────────────────────────────

  const rest = () => {
    if (spring.current) clearTimeout(spring.current.timer)
    spring.current = null
  }
  const carried = (e: DragEvent) =>
    dragged.current ? 'entry' : Array.from(e.dataTransfer?.types ?? []).includes('Files') ? 'files' : null
  /** Alt (Option) or Ctrl held while dragging a row copies it instead of moving it. */
  const copies = (e: DragEvent) => e.altKey || e.ctrlKey

  const onDragOver = (e: DragEvent, dir: string, over?: FileEntry) => {
    if (!manage) return
    const what = carried(e)
    if (!what) return
    e.stopPropagation()
    const source = dragged.current
    if (what === 'entry' && source) {
      const nowhere =
        (source.kind === 'dir' && isWithin(dir, source.path)) || (!copies(e) && parentOf(source.path) === dir)
      if (nowhere) {
        setDropDir(null)
        rest()
        return
      }
    }
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = what === 'files' || copies(e) ? 'copy' : 'move'
    setDropDir(dir)
    // Resting on a closed folder opens it, so a drop can go deeper.
    if (over?.kind === 'dir' && !expanded.has(over.path)) {
      if (spring.current?.path !== over.path) {
        rest()
        spring.current = { path: over.path, timer: setTimeout(() => onExpand(over.path), 700) }
      }
    } else rest()
  }

  const onDrop = (e: DragEvent, dir: string) => {
    if (!manage) return
    const what = carried(e)
    if (!what) return
    e.preventDefault()
    e.stopPropagation()
    setDropDir(null)
    rest()
    const source = dragged.current
    dragged.current = null
    if (what === 'entry' && source) void transfer(source, dir, copies(e))
    else if (e.dataTransfer) {
      transferFiles(e.dataTransfer).then(
        (items) => startUpload(dir, items),
        (err: unknown) => setError(message(err)),
      )
    }
  }

  // ── Keys and the menu ────────────────────────────────────────────────────

  const activate = (entry: FileEntry) => (entry.kind === 'dir' ? onToggle(entry.path) : onOpen(entry.path))

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLInputElement) return
    const at = entries.findIndex((r) => r.entry.path === tabStop)
    const row = entries[at]
    if (!row) return
    const { entry } = row
    const mod = e.metaKey || e.ctrlKey
    const key = e.key.toLowerCase()
    if (manage && !e.altKey && !e.shiftKey) {
      if (mod && key === 'v') {
        // The paste event carries files from this computer; where a webview sends none, paste what was
        // cut or copied here.
        pasted.current = false
        const dir = folderOf(entry)
        setTimeout(() => !pasted.current && paste(dir), 80)
        return
      }
      let did = true
      if (e.key === 'F2') startRename(entry)
      else if (e.key === 'Delete' || (e.key === 'Backspace' && mod)) setAsk({ kind: 'delete', entry })
      else if (mod && (key === 'c' || key === 'x')) setClip({ entry, cut: key === 'x' })
      else if (e.key === 'Escape' && (ask || clip?.cut)) {
        setAsk(null)
        setClip((c) => (c?.cut ? null : c))
      } else did = false
      if (did) {
        e.preventDefault()
        return
      }
    }
    if (mod || e.altKey) return
    const move = (i: number) => {
      const next = entries[Math.max(0, Math.min(entries.length - 1, i))]
      if (next) {
        keyboard.current = true
        select(next.entry.path)
      }
    }
    switch (e.key) {
      case 'ArrowDown':
        move(at + 1)
        break
      case 'ArrowUp':
        move(at - 1)
        break
      case 'Home':
        move(0)
        break
      case 'End':
        move(entries.length - 1)
        break
      case 'ArrowRight':
        if (entry.kind !== 'dir') return
        if (!expanded.has(entry.path)) onToggle(entry.path)
        else if (entries[at + 1]?.level === row.level + 1) move(at + 1)
        break
      case 'ArrowLeft':
        if (entry.kind === 'dir' && expanded.has(entry.path)) onCollapse(entry.path)
        else if (row.level > 1) move(entries.findIndex((r) => r.entry.path === parentOf(entry.path)))
        break
      case 'Enter':
      case ' ':
        activate(entry)
        break
      default:
        return
    }
    e.preventDefault()
  }

  const openMenu = (e: MouseEvent, entry: FileEntry | null) => {
    if (!manage) return
    e.preventDefault()
    e.stopPropagation()
    if (entry) select(entry.path)
    setMenu({ x: e.clientX, y: e.clientY, entry })
  }

  const mod = platform === 'mac' ? '⌘' : 'Ctrl+'
  const menuItems = (entry: FileEntry | null): MenuItem[] => {
    const dir = folderOf(entry)
    const make: MenuItem[] = [
      { label: 'New file…', onSelect: () => startCreate('file', dir) },
      { label: 'New folder…', onSelect: () => startCreate('folder', dir) },
      { label: 'Upload files…', onSelect: () => pickFiles(dir) },
    ]
    const pasteItem: MenuItem = {
      label: 'Paste',
      hint: `${mod}V`,
      disabled: !clip,
      onSelect: () => paste(dir),
    }
    if (!entry) return [...make, null, pasteItem, null, { label: 'Refresh', onSelect: onRefresh }]
    return [
      ...make,
      null,
      { label: 'Cut', hint: `${mod}X`, onSelect: () => setClip({ entry, cut: true }) },
      { label: 'Copy', hint: `${mod}C`, onSelect: () => setClip({ entry, cut: false }) },
      pasteItem,
      null,
      { label: 'Copy path', onSelect: () => copyPath(entry.path) },
      null,
      { label: 'Rename…', hint: 'F2', onSelect: () => startRename(entry) },
      {
        label: 'Delete',
        hint: platform === 'mac' ? '⌘⌫' : 'Del',
        danger: true,
        onSelect: () => setAsk({ kind: 'delete', entry }),
      },
    ]
  }

  const rootDir = dirs['']
  const ready = rootDir?.status === 'ready'
  return (
    <aside
      aria-label="Explorer"
      style={{ width }}
      className="relative box-border flex shrink-0 flex-col border-r border-line bg-surface-alt"
    >
      <ResizeHandle {...handle} label="Resize explorer" />
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line pr-2 pl-4">
        <Eyebrow as="h2">Explorer</Eyebrow>
        <Spec className="ml-2 min-w-0 truncate" title={remote ? `${remote}:${root}` : root}>
          {repoName}
        </Spec>
        <span className="grow" />
        {manage ? (
          <>
            <button
              type="button"
              className={toolClass}
              aria-label="New file"
              title="New file"
              disabled={!ready}
              onClick={() => startCreate('file', folderOf(selected))}
            >
              <FilePlusIcon />
            </button>
            <button
              type="button"
              className={toolClass}
              aria-label="New folder"
              title="New folder"
              disabled={!ready}
              onClick={() => startCreate('folder', folderOf(selected))}
            >
              <FolderPlusIcon />
            </button>
            <button
              type="button"
              className={toolClass}
              aria-label="Upload files"
              title="Upload files from this computer. You can also drop or paste them into the tree."
              disabled={!ready}
              onClick={() => pickFiles(folderOf(selected))}
            >
              <UploadIcon />
            </button>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label="Files to upload"
              onChange={(e) => {
                const picked = Array.from(e.currentTarget.files ?? [])
                e.currentTarget.value = ''
                startUpload(
                  pickInto.current,
                  picked.map((file) => ({ path: file.name, file })),
                )
              }}
            />
          </>
        ) : null}
        <button
          type="button"
          className={toolClass}
          aria-label="Refresh files"
          title={
            remote
              ? `Read the folders and open files on ${hostLabel(remote)} again`
              : 'Read the folders and open files from disk again'
          }
          disabled={refreshing}
          aria-busy={refreshing || undefined}
          onClick={onRefresh}
        >
          <ReloadIcon />
        </button>
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the blank space below the tree is a drop and a menu target; every action in it is also a button above or a key in the tree */}
      <div
        className={cx(
          'min-h-0 grow overflow-auto py-2',
          dropDir === '' && 'outline outline-1 -outline-offset-1 outline-signal',
        )}
        onContextMenu={ready ? (e) => openMenu(e, null) : undefined}
        onDragOver={(e) => onDragOver(e, '')}
        onDrop={(e) => onDrop(e, '')}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
          setDropDir(null)
          rest()
        }}
        onPaste={onPaste}
      >
        {!rootDir || rootDir.status === 'loading' ? (
          <p className="m-0 px-4 py-2 text-ink-muted">Loading files…</p>
        ) : rootDir.status === 'error' ? (
          <p role="alert" className="m-0 px-4 py-2 text-danger">
            {rootDir.error}
          </p>
        ) : (
          <div role="tree" aria-label="Files" onKeyDown={onKeyDown}>
            {rows.map((r) => {
              const indent = { paddingLeft: `${8 + (r.level - 1) * 14}px` }
              if (r.kind === 'input') {
                const folder = editing?.mode === 'folder'
                return (
                  <div
                    key="\u0000new"
                    role="treeitem"
                    aria-level={r.level}
                    aria-selected={false}
                    tabIndex={-1}
                  >
                    <div style={indent} className="flex h-7 items-center pr-3">
                      <span className="w-4 shrink-0" />
                      <FileIcon name={folder ? '' : 'new'} folder={folder} className="mr-1.5" />
                      <NameField
                        label={folder ? 'Name of the new folder' : 'Name of the new file'}
                        initial=""
                        invalid={editError !== null}
                        onInput={() => setEditError(null)}
                        onCommit={commitEdit}
                        onCancel={cancelEdit}
                      />
                    </div>
                    {editError ? <NameError indent={indent} text={editError} /> : null}
                  </div>
                )
              }
              if (r.kind === 'note') {
                return (
                  <div
                    key={r.id}
                    role="treeitem"
                    aria-level={r.level}
                    aria-disabled="true"
                    aria-selected={false}
                    tabIndex={-1}
                    style={indent}
                    className={cx(
                      'flex h-7 items-center pr-3 text-body-sm',
                      r.error ? 'text-danger' : 'text-ink-muted',
                    )}
                  >
                    <span className="w-5 shrink-0" />
                    <span className="truncate">{r.text}</span>
                  </div>
                )
              }
              const { entry } = r
              const dir = entry.kind === 'dir'
              const open = dir && expanded.has(entry.path)
              const mark = dir
                ? editedDirs.has(entry.path)
                  ? 'folder'
                  : null
                : (edited.get(entry.path) ?? null)
              const renaming = editing?.mode === 'rename' && editing.path === entry.path
              const target = folderOf(entry)
              const isActive = entry.path === active
              return (
                <Fragment key={entry.path}>
                  <div
                    ref={(el) => {
                      if (el) refs.current.set(entry.path, el)
                      else refs.current.delete(entry.path)
                    }}
                    role="treeitem"
                    aria-level={r.level}
                    aria-expanded={dir ? open : undefined}
                    aria-selected={isActive}
                    tabIndex={entry.path === tabStop ? 0 : -1}
                    title={entry.path}
                    style={indent}
                    draggable={manage && !renaming}
                    onDragStart={(e) => {
                      dragged.current = entry
                      e.dataTransfer?.setData('text/plain', entry.path)
                      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove'
                    }}
                    onDragEnd={() => {
                      dragged.current = null
                      setDropDir(null)
                      rest()
                    }}
                    onDragOver={(e) => onDragOver(e, target, entry)}
                    onDrop={(e) => onDrop(e, target)}
                    onContextMenu={(e) => openMenu(e, entry)}
                    onFocus={() => setFocused(entry.path)}
                    onClick={() => {
                      if (renaming) return
                      select(entry.path)
                      activate(entry)
                    }}
                    onKeyDown={() => {}}
                    className={cx(
                      'flex h-7 cursor-pointer select-none items-center pr-3 text-body-sm text-ink',
                      isActive || (dropDir !== null && dropDir !== '' && isWithin(entry.path, dropDir))
                        ? 'bg-signal-soft'
                        : entry.path === focused
                          ? 'bg-surface-raised'
                          : 'hover:bg-surface-raised',
                      clip?.cut && isWithin(entry.path, clip.entry.path) && 'opacity-50',
                    )}
                  >
                    <span className="flex w-4 shrink-0 items-center text-ink-muted">
                      {dir ? (
                        <ChevronLeftIcon size={12} className={open ? '-rotate-90' : 'rotate-180'} />
                      ) : null}
                    </span>
                    <FileIcon name={entry.name} folder={dir} open={open} className="mr-1.5" />
                    {renaming ? (
                      <NameField
                        label={`New name for ${entry.name}`}
                        initial={entry.name}
                        invalid={editError !== null}
                        onInput={() => setEditError(null)}
                        onCommit={commitEdit}
                        onCancel={cancelEdit}
                      />
                    ) : (
                      <span className={cx('min-w-0 truncate', dir ? 'text-ink' : 'font-mono text-data')}>
                        {entry.name}
                      </span>
                    )}
                    {mark && !renaming ? (
                      <>
                        <span
                          aria-hidden="true"
                          data-edit={mark}
                          className={cx(
                            'ml-auto inline-block size-1.5 shrink-0 rounded-full',
                            mark === 'unsaved'
                              ? 'bg-ink'
                              : mark === 'changed'
                                ? 'bg-success'
                                : 'bg-ink-muted',
                          )}
                        />
                        <span className="sr-only">
                          {mark === 'unsaved'
                            ? ', unsaved'
                            : mark === 'changed'
                              ? ', changed'
                              : ', contains edits'}
                        </span>
                      </>
                    ) : null}
                  </div>
                  {renaming && editError ? <NameError indent={indent} text={editError} /> : null}
                </Fragment>
              )
            })}
          </div>
        )}
      </div>
      {ask || busy || error ? (
        <div className="flex shrink-0 flex-col gap-2 border-t border-line px-4 py-2 text-body-sm">
          {ask?.kind === 'delete' ? (
            <div role="alertdialog" aria-label={`Delete ${ask.entry.name}`} className="flex flex-col gap-2">
              <p className="m-0 text-ink">
                Delete <span className="font-mono text-data">{ask.entry.name}</span>
                {ask.entry.kind === 'dir' ? ' and everything in it' : ''}? This can’t be undone.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  // biome-ignore lint/a11y/noAutofocus: the question was just asked from the keyboard or a menu; Enter answers it
                  autoFocus
                  className={buttonClass('outline', 'sm', 'text-danger')}
                  onKeyDown={(e) => e.key === 'Escape' && dismiss()}
                  onClick={() => {
                    const { entry } = ask
                    setAsk(null)
                    void remove(entry)
                  }}
                >
                  DELETE
                </button>
                <button type="button" className={buttonClass('text', 'sm')} onClick={dismiss}>
                  CANCEL
                </button>
              </div>
            </div>
          ) : ask?.kind === 'conflict' ? (
            <div role="alertdialog" aria-label="Names already taken" className="flex flex-col gap-2">
              <p className="m-0 text-ink">
                {ask.clashes.length === 1 ? (
                  <>
                    <span className="font-mono text-data">{ask.clashes[0]}</span> is
                  </>
                ) : (
                  `${ask.clashes.length} of these are`
                )}{' '}
                already in {place(ask.dir)}.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={buttonClass('outline', 'sm')}
                  onClick={() => settle('replace')}
                >
                  REPLACE
                </button>
                <button type="button" className={buttonClass('outline', 'sm')} onClick={() => settle('both')}>
                  KEEP BOTH
                </button>
                <button type="button" className={buttonClass('text', 'sm')} onClick={() => settle('skip')}>
                  SKIP
                </button>
              </div>
            </div>
          ) : null}
          {busy ? <Spec aria-live="polite">{busy}</Spec> : null}
          {error ? (
            <div className="flex items-start gap-2">
              <p role="alert" className="m-0 min-w-0 grow break-words text-danger">
                {error}
              </p>
              <button type="button" className={buttonClass('text', 'sm')} onClick={() => setError(null)}>
                DISMISS
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={menu.entry ? `Actions for ${menu.entry.name}` : 'Explorer actions'}
          items={menuItems(menu.entry)}
          onClose={() => {
            const back = menu.entry?.path
            setMenu(null)
            // Unless the action put focus somewhere of its own (a name being typed), it returns to the row.
            if (back && !editingRef.current) wanted.current ??= back
          }}
        />
      ) : null}
    </aside>
  )
}

/** The name being typed in a row. Enter takes it, Escape drops it, and so does leaving with a name unusable. */
function NameField({
  label,
  initial,
  invalid,
  onInput,
  onCommit,
  onCancel,
}: {
  label: string
  initial: string
  invalid: boolean
  onInput: () => void
  onCommit: (value: string, leaving: boolean) => void
  onCancel: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the field appears
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    // A file's extension usually stays: select the part before it.
    const dot = initial.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [])
  return (
    <input
      ref={ref}
      type="text"
      aria-label={label}
      aria-invalid={invalid || undefined}
      defaultValue={initial}
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="off"
      className={cx(
        'h-6 min-w-0 grow rounded-sm border bg-surface px-1 font-mono text-data text-ink',
        invalid ? 'border-danger' : 'border-line-strong',
      )}
      onClick={(e) => e.stopPropagation()}
      onInput={onInput}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') onCommit(e.currentTarget.value, false)
        else if (e.key === 'Escape') onCancel()
      }}
      onBlur={(e) => onCommit(e.currentTarget.value, true)}
    />
  )
}

function NameError({ indent, text }: { indent: { paddingLeft: string }; text: string }) {
  return (
    <p role="alert" style={indent} className="m-0 py-1 pr-3 text-body-sm text-danger">
      <span className="inline-block w-5" />
      {text}
    </p>
  )
}

/** One line of a menu; null draws a rule between groups. */
type MenuItem = {
  label: string
  hint?: string
  disabled?: boolean
  danger?: boolean
  onSelect: () => void
} | null

/** The menu a right click opens, where the pointer is. Arrow keys move through it and Escape closes it. */
function ContextMenu({
  x,
  y,
  label,
  items,
  onClose,
}: {
  x: number
  y: number
  label: string
  items: MenuItem[]
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState({ left: x, top: y })
  const close = useRef(onClose)
  close.current = onClose

  // Keep the whole menu inside the window.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const { width, height } = el.getBoundingClientRect()
    setAt({
      left: Math.max(4, Math.min(x, window.innerWidth - width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - height - 4)),
    })
    el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [x, y])

  useEffect(() => {
    const away = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return
      close.current()
    }
    const gone = () => close.current()
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('contextmenu', away, true)
    window.addEventListener('wheel', away, true)
    window.addEventListener('blur', gone)
    window.addEventListener('resize', gone)
    return () => {
      window.removeEventListener('pointerdown', away, true)
      window.removeEventListener('contextmenu', away, true)
      window.removeEventListener('wheel', away, true)
      window.removeEventListener('blur', gone)
      window.removeEventListener('resize', gone)
    }
  }, [])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault()
      onClose()
      return
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    e.preventDefault()
    const buttons = Array.from(
      ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
    )
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons[(i + step + buttons.length) % buttons.length]?.focus()
  }

  let rule = 0
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      style={at}
      onKeyDown={onKeyDown}
      className="fixed z-50 flex min-w-52 flex-col border border-line bg-surface-overlay py-1 shadow-lg"
    >
      {items.map((item) =>
        item ? (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
            className={cx(
              'flex h-7 w-full items-center justify-between gap-6 border-0 bg-transparent px-4 text-left text-body-sm hover:bg-surface-raised focus:bg-surface-raised disabled:text-ink-muted disabled:hover:bg-transparent',
              item.danger ? 'text-danger' : 'text-ink',
            )}
          >
            {item.label}
            {item.hint ? <Spec>{item.hint}</Spec> : null}
          </button>
        ) : (
          // biome-ignore lint/suspicious/noAssignInExpressions: rules have no name to key them by
          <hr key={`rule-${(rule += 1)}`} className="my-1 w-full border-0 border-t border-line" />
        ),
      )}
    </div>
  )
}
