import {
  codespaceName,
  type FileEntry,
  type FilesHost,
  type KernelHost,
  type LatexHost,
  MAX_TEXT_BYTES,
  type MemoryFile,
  memoryFiles,
  type State,
} from '@astra/client'
import {
  buttonClass,
  ChevronLeftIcon,
  CloseIcon,
  cx,
  Data,
  Eyebrow,
  FileIcon,
  ResizeHandle,
  Select,
  Spec,
  SpecStatus,
  TextInput,
  useResizable,
} from '@astra/ui'
import { openSearchPanel } from '@codemirror/search'
import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useAstraState, useHost, usePlatform, useUi } from '../context'
import type { DocModel } from '../preview/docs/document'
import {
  documentKind,
  documentLabel,
  mayBeBinary,
  opensAsPreview,
  previewKind,
  previewLabel,
  proseKind,
  readOnlyLabel,
  utf8Text,
} from '../preview/formats'
import { closeKernel, closeKernels } from '../preview/notebook/kernel'
import { Preview } from '../preview/Preview'
import { downloadFile } from '../preview/prose/download'
import type { ExportResult, ProseExport } from '../preview/prose/ProsePane'
import { sampleBinaryFiles, sampleFiles } from '../preview/samples'
import { isCadFile, offerCad } from '../shared/cadImport'
import {
  CodeEditor,
  type Cursor,
  type DiffCount,
  languageFor,
  nextChange,
  previousChange,
} from '../shared/codeEditor'
import { setLatexHints } from '../shared/latexLanguage'
import { FolderBar, type LocalFolderApi, useLocalFolder } from '../shared/localFolder'
import { hostLabel, type RemoteFolder, type SshApi, useRemoteFolder, useSsh } from '../shared/ssh'
import { AppHeader, Page } from '../shell/AppHeader'
import { LayoutMenu, Workbench } from '../shell/Workbench'

// The document views and their parsers load the first time a document is opened.
const DocumentView = lazy(() =>
  import('../preview/docs/DocumentView').then((m) => ({ default: m.DocumentView })),
)

// The Markdown and LaTeX preview (and KaTeX with it) loads the first time such a file is open beside it.
const ProsePane = lazy(() => import('../preview/prose/ProsePane'))

/** How a Markdown or LaTeX file shows: its source, its source beside the rendered page, or the page alone. */
type ProseMode = 'code' | 'split' | 'preview'
const PROSE_MODES: readonly ProseMode[] = ['code', 'split', 'preview']

const readPref = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
const writePref = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Private windows and blocked storage: the choice just isn't remembered.
  }
}
const message = (err: unknown) => (err instanceof Error ? err.message : String(err))
const baseName = (path: string) => path.split('/').pop() ?? path
const parentOf = (path: string) => path.split('/').slice(0, -1).join('/')

/** How an open file differs: edited since the last save, or saved but changed since the last commit. */
export type Edit = 'unsaved' | 'changed'

/** Every folder above the given files (not the root), so the explorer can point the way to edits. */
export function editedFolders(paths: Iterable<string>): Set<string> {
  const out = new Set<string>()
  for (const path of paths) {
    for (let dir = parentOf(path); dir && !out.has(dir); dir = parentOf(dir)) out.add(dir)
  }
  return out
}

/**
 * The web demo's files: each file a mission on this repository changed, as its race result left it (context
 * and added lines). The reviewer's pick wins when two results touch the same file. Null when there are none.
 */
export function demoFiles(
  s: Pick<State, 'missions' | 'results'>,
  repoId: string,
): Record<string, string> | null {
  const missions = new Set(
    Object.values(s.missions)
      .filter((m) => m.repoId === repoId)
      .map((m) => m.id),
  )
  const results = Object.values(s.results)
    .filter((r) => missions.has(r.missionId))
    .sort((a, b) => Number(a.reviewerPick) - Number(b.reviewerPick))
  const out: Record<string, string> = {}
  for (const r of results) {
    for (const f of r.diff) {
      out[f.path] = f.lines
        .filter((l) => l.kind !== 'del')
        .map((l) => l.text)
        .join('\n')
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

/** The demo files as they were before the missions changed them (context and removed lines). */
export function demoBases(s: Pick<State, 'missions' | 'results'>, repoId: string): Record<string, string> {
  const missions = new Set(
    Object.values(s.missions)
      .filter((m) => m.repoId === repoId)
      .map((m) => m.id),
  )
  const out: Record<string, string> = {}
  for (const r of Object.values(s.results).filter((x) => missions.has(x.missionId))) {
    for (const f of r.diff) {
      out[f.path] = f.lines
        .filter((l) => l.kind !== 'add')
        .map((l) => l.text)
        .join('\n')
    }
  }
  return out
}

function safeMemoryFiles(
  initial: Record<string, MemoryFile>,
  bases: Record<string, string>,
): FilesHost | null {
  try {
    return memoryFiles(initial, bases)
  } catch {
    return null
  }
}

/** The last segment of a folder path (`/` for the root). */
const folderName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || '/'

/**
 * The code editor for the current repository: explorer, open-file tabs, editor and status bar. While an SSH
 * host or a codespace is connected, it works on the files there instead (a folder on the host, its
 * repository by default), as the terminal's new shells do. In a browser it works in the folder on this computer
 * that you open for the repository.
 */
export function Editor() {
  const s = useAstraState()
  const ui = useUi()
  const host = useHost()
  const ssh = useSsh()
  const target = ssh?.target ?? null
  const remoteFiles = target && ssh ? ssh.files(target) : null
  const { folder, choose } = useRemoteFolder(remoteFiles ? target : null)
  const repo = s.repositories[ui.repoId]
  const local = useLocalFolder(host.files ? undefined : host.folders, repo?.id ?? '')
  const [dirty, setDirty] = useState(false)
  const { missions, results } = s
  const demo = useMemo(() => {
    if (host.files || !repo) return null
    const initial = demoFiles({ missions, results }, repo.id)
    // The demo also carries sample CAD and EDA files and office documents, so their views have something
    // to draw.
    return initial
      ? safeMemoryFiles(
          { ...sampleFiles(), ...sampleBinaryFiles(), ...initial },
          demoBases({ missions, results }, repo.id),
        )
      : null
  }, [host.files, repo, missions, results])

  let body: ReactNode
  if (target && remoteFiles) {
    const label = hostLabel(target)
    body =
      folder.status === 'ready' ? (
        <Workspace
          key={`${target}\u0000${folder.path}`}
          files={remoteFiles}
          root={folder.path}
          repoName={folderName(folder.path)}
          remote={target}
          demo={false}
        />
      ) : folder.status === 'loading' ? (
        <Empty title={`Opening ${label}…`}>Reading the folder to open on {label}.</Empty>
      ) : (
        <Empty title={`Astra couldn’t open files on ${label}.`}>
          {folder.error} Pick a folder there above, or work on this computer.
        </Empty>
      )
  } else if (local?.state.status === 'open') {
    const { folder: opened, serial } = local.state
    body = (
      <Workspace
        key={`folder\u0000${serial}`}
        files={opened.files}
        root={opened.name}
        repoName={opened.name}
        demo={false}
        onDirty={setDirty}
      />
    )
  } else if (local?.state.status === 'loading') {
    body = null
  } else if (local && (local.state.status === 'locked' || !demo)) {
    body = <OpenFolderPage api={local} inPlace={host.folders?.inPlace ?? false} repoName={repo?.name} />
  } else if (!repo) {
    body = (
      <Empty title="No repository yet." action>
        Add a repository to browse and edit its files.
      </Empty>
    )
  } else if (host.files && repo.path) {
    body = (
      <Workspace
        key={repo.id}
        files={host.files}
        root={repo.path}
        repoName={repo.name}
        latex={host.latex}
        kernel={host.kernel}
        demo={false}
      />
    )
  } else if (host.files) {
    body = (
      <Empty title="This repository has no local folder." action>
        The editor opens files on this machine. Add {repo.name} as a local folder to edit it here.
      </Empty>
    )
  } else if (demo) {
    body = (
      <Workspace
        key={repo.id}
        files={demo}
        root={repo.path ?? repo.name}
        repoName={repo.name}
        demo
        openFolder={local ?? undefined}
      />
    )
  } else {
    body = (
      <Empty title="Editing files needs the desktop app.">
        Open {repo.name} in Astra for desktop to browse and edit its files. Files that missions change show up
        here too.
      </Empty>
    )
  }

  const where = ssh?.connected.some((a) => ssh.files(a)) ? (
    <WorkOn ssh={ssh} folder={target ? folder : null} onChoose={choose} />
  ) : null
  const bar =
    !target && local?.state.status === 'open' ? (
      <FolderBar folder={local.state.folder} api={local} dirty={dirty} />
    ) : null

  return (
    <Page fill header={<AppHeader title="Code" actions={<LayoutMenu />} />}>
      <h1 className="sr-only">Code editor</h1>
      <Workbench>
        {where || bar ? (
          <div className="flex min-h-0 min-w-0 grow flex-col">
            {where}
            {bar}
            <div className="flex min-h-0 min-w-0 grow">{body}</div>
          </div>
        ) : (
          body
        )}
      </Workbench>
    </Page>
  )
}

/**
 * Where the editor works, shown while a host is connected: this computer or a connected host, and on a host
 * the folder it opened there, which you can change.
 */
function WorkOn({
  ssh,
  folder,
  onChoose,
}: {
  ssh: SshApi
  /** The folder open on the host; null while working on this computer. */
  folder: RemoteFolder | null
  onChoose: (path: string) => void
}) {
  const target = ssh.target
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState<string | null>(null)
  // A different host starts out showing its folder, not a half-typed one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the host changes
  useEffect(() => {
    setEditing(false)
    setInvalid(null)
  }, [target])
  const current = folder?.status === 'ready' ? folder.path : ''
  const open = () => {
    const path = draft.trim()
    if (!path.startsWith('/')) {
      setInvalid('Type a full path on the host, starting with /.')
      return
    }
    onChoose(path)
    setEditing(false)
    setInvalid(null)
  }
  return (
    <section
      aria-label="Where the editor works"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface-alt px-4 py-1.5"
    >
      <Spec>WORKING ON</Spec>
      <Select
        size="sm"
        aria-label="Work on"
        value={target ?? ''}
        onChange={(e) => ssh.setTarget(e.target.value || null)}
      >
        <option value="">This computer</option>
        {ssh.connected.map((a) => (
          <option key={a} value={a}>
            {codespaceName(a) ? `Codespace ${hostLabel(a)}` : `SSH ${a}`}
          </option>
        ))}
      </Select>
      {target ? (
        <SpecStatus tone="success">{codespaceName(target) ? 'CODESPACE' : 'SSH'} · CONNECTED</SpecStatus>
      ) : null}
      {target && editing ? (
        <form
          className="flex min-w-0 grow items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            open()
          }}
        >
          <TextInput
            size="sm"
            mono
            autoFocus
            className="min-w-0 grow"
            aria-label={`Folder on ${hostLabel(target)}`}
            aria-invalid={invalid ? true : undefined}
            placeholder="/home/you/project"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
          />
          <button type="submit" className={buttonClass('outline', 'sm')}>
            OPEN
          </button>
          <button type="button" className={buttonClass('text', 'sm')} onClick={() => setEditing(false)}>
            CANCEL
          </button>
          {invalid ? (
            <span role="alert" className="text-body-sm text-danger">
              {invalid}
            </span>
          ) : null}
        </form>
      ) : target ? (
        <>
          <Data className="min-w-0 truncate" title={current}>
            {current || '…'}
          </Data>
          <button
            type="button"
            className={buttonClass('text', 'sm')}
            onClick={() => {
              setDraft(current)
              setEditing(true)
            }}
          >
            CHANGE FOLDER
          </button>
        </>
      ) : null}
    </section>
  )
}

function Empty({ title, action, children }: { title: string; action?: boolean; children: ReactNode }) {
  return (
    <main className="mx-auto flex w-full max-w-[720px] flex-col gap-6 overflow-y-auto px-6 py-24">
      <Eyebrow>Code</Eyebrow>
      <h2 className="m-0 text-title">{title}</h2>
      <p className="m-0 text-ink-muted">{children}</p>
      {action ? (
        <Link
          to="/setup/repo"
          search={{ source: 'local' }}
          className={buttonClass('primary', 'md', 'self-start')}
        >
          ADD LOCAL FOLDER
        </Link>
      ) : null}
    </main>
  )
}

/** In a browser, before a folder is open: opens one, or the one from last time again. */
function OpenFolderPage({
  api,
  inPlace,
  repoName,
}: {
  api: LocalFolderApi
  inPlace: boolean
  repoName?: string
}) {
  const locked = api.state.status === 'locked' ? api.state.name : null
  return (
    <main className="mx-auto flex w-full max-w-[720px] flex-col gap-6 overflow-y-auto px-6 py-24">
      <Eyebrow>Code</Eyebrow>
      <h2 className="m-0 text-title">{locked ? `Open ${locked} again.` : 'Open a folder to edit.'}</h2>
      <p className="m-0 text-ink-muted">
        {locked
          ? 'Your browser asks before Astra can use this folder after a reload.'
          : `Pick ${repoName ? `your copy of ${repoName}` : 'a project folder'} on this computer to browse and edit its files. They stay on this computer: nothing is uploaded.`}
        {inPlace
          ? null
          : ' This browser can only open a copy: saving a file downloads it. Chrome and Edge save into the folder.'}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        {locked ? (
          <button type="button" className={buttonClass('primary', 'md')} onClick={api.unlock}>
            OPEN FOLDER AGAIN
          </button>
        ) : null}
        <button
          type="button"
          className={buttonClass(locked ? 'outline' : 'primary', 'md')}
          onClick={api.pick}
        >
          {locked ? 'OPEN ANOTHER FOLDER' : 'OPEN FOLDER'}
        </button>
      </div>
      {api.error ? (
        <p role="alert" className="m-0 text-danger">
          {api.error}
        </p>
      ) : null}
    </main>
  )
}

// ── Workspace ──────────────────────────────────────────────────────────────

type Dir =
  | { status: 'loading' }
  | { status: 'ready'; entries: FileEntry[] }
  | { status: 'error'; error: string }

interface Doc {
  path: string
  status: 'loading' | 'ready' | 'error'
  text: string
  /** The text as last read or saved; the tab is dirty while `text` differs. */
  saved: string
  /** The file as last committed (the diff's original); null when there is none, undefined until known. */
  base?: string | null
  error: string | null
  saving: boolean
  saveError: string | null
  /** For a CAD or EDA file: whether it shows as its drawing rather than as code. Set when the file opens. */
  preview: boolean
  /** The file's bytes when it is binary (a binary STL): it is only drawn, with no text to edit or save. */
  bytes?: Uint8Array
  /**
   * For a document opened from its bytes (PDF, Office files, books, mail): what its view draws. The tab is
   * dirty while it isn't the model that was last read or saved. Text files leave this out.
   */
  model?: DocModel
  savedModel?: DocModel
  /** Earlier and undone models, for undo and redo. */
  past?: DocModel[]
  future?: DocModel[]
  /** The run of edits the last change belonged to (typing in one paragraph), which undo takes as one step. */
  burst?: string
  /** Moves when REFRESH read a newer copy, so the views draw it afresh. */
  rev?: number
}

const isDirty = (d: Doc) => d.status === 'ready' && (d.model ? d.model !== d.savedModel : d.text !== d.saved)
const HISTORY = 200
const hasChanges = (d: DiffCount | null | undefined): d is DiffCount => !!d && (d.added > 0 || d.removed > 0)

function Workspace({
  files,
  root,
  repoName,
  latex,
  kernel,
  remote,
  demo,
  openFolder,
  onDirty,
}: {
  files: FilesHost
  root: string
  repoName: string
  /** A TeX engine on this machine, to compile LaTeX with. */
  latex?: LatexHost
  /** Jupyter kernels on this machine, to run notebooks on. */
  kernel?: KernelHost
  /** The connected host the files are on (its alias); this machine when left out. */
  remote?: string
  demo: boolean
  /** Beside the demo's files, in a browser: opens a folder on this computer instead. */
  openFolder?: LocalFolderApi
  /** Told when the first unsaved edit is made, and when none is left. */
  onDirty?: (dirty: boolean) => void
}) {
  const navigate = useNavigate()
  const { platform } = usePlatform()
  const [dirs, setDirs] = useState<Record<string, Dir>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [docs, setDocs] = useState<Doc[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [armedClose, setArmedClose] = useState<string | null>(null)
  const [cursor, setCursor] = useState<Cursor>({ line: 1, col: 1 })
  /** Each open file's editor state (undo history, selection, folds), kept while another tab shows. */
  const states = useRef(new Map<string, EditorState>()).current
  const view = useRef<EditorView | null>(null)
  const [showDiff, setShowDiff] = useState(() => readPref('astra.editor.diff') !== 'off')
  const [diff, setDiff] = useState<DiffCount | null>(null)
  /** Each open file's changes against its diff original, as last reported while it was showing. */
  const [changed, setChanged] = useState<Record<string, DiffCount | null>>({})
  const toggleDiff = () => {
    setShowDiff((on) => {
      writePref('astra.editor.diff', on ? 'off' : 'on')
      return !on
    })
  }
  const [explorerWidth, explorerHandle] = useResizable({
    storageKey: 'astra.size.editor.explorer',
    initial: 260,
    min: 180,
    max: 560,
    axis: 'x',
  })
  const [proseMode, setProseMode] = useState<ProseMode>(() => {
    const kept = readPref('astra.editor.prose') as ProseMode | null
    return kept && PROSE_MODES.includes(kept) ? kept : 'split'
  })
  const chooseProse = (mode: ProseMode) => {
    setProseMode(mode)
    writePref('astra.editor.prose', mode)
  }
  const [proseWidth, proseHandle] = useResizable({
    storageKey: 'astra.size.editor.prose',
    initial: 560,
    min: 320,
    max: 1400,
    axis: 'x',
    invert: true,
  })
  /** Moves each time a file is saved: previews read the files they draw on again, and LaTeX compiles. */
  const [epoch, setEpoch] = useState(0)
  /** A line to show in a file's editor, asked for by a preview or a problem list. */
  const [reveal, setReveal] = useState<{ path: string; line: number } | null>(null)
  const requested = useRef(new Set<string>())
  const docsRef = useRef(docs)
  docsRef.current = docs

  const loadDir = useCallback(
    (dir: string) => {
      if (requested.current.has(dir)) return
      requested.current.add(dir)
      setDirs((d) => ({ ...d, [dir]: { status: 'loading' } }))
      files.list(root, dir).then(
        (entries) => setDirs((d) => ({ ...d, [dir]: { status: 'ready', entries } })),
        (err: unknown) => {
          requested.current.delete(dir)
          setDirs((d) => ({ ...d, [dir]: { status: 'error', error: message(err) } }))
        },
      )
    },
    [files, root],
  )

  useEffect(() => loadDir(''), [loadDir])
  // Leaving the editor closes its tabs, and with them the kernels of the notebooks that were open.
  useEffect(() => () => closeKernels(root), [root])

  const toggleDir = (path: string) => {
    const open = !expanded.has(path)
    setExpanded((prev) => {
      const next = new Set(prev)
      if (open) next.add(path)
      else next.delete(path)
      return next
    })
    if (open) loadDir(path)
  }

  const patchDoc = useCallback(
    (path: string, patch: Partial<Doc>) =>
      setDocs((ds) => ds.map((d) => (d.path === path ? { ...d, ...patch } : d))),
    [],
  )

  const openFile = (path: string) => {
    setActive(path)
    setCursor({ line: 1, col: 1 })
    if (docsRef.current.some((d) => d.path === path)) return
    setDocs((ds) => [
      ...ds,
      {
        path,
        status: 'loading',
        text: '',
        saved: '',
        error: null,
        saving: false,
        saveError: null,
        preview: false,
      },
    ])
    if (documentKind(path)) {
      // Documents are read as bytes and parsed by code that loads on first use. They have no line diff.
      if (!files.readBytes) {
        patchDoc(path, { status: 'error', error: 'This version of Astra can only open text files here.' })
        return
      }
      Promise.all([files.readBytes(root, path), import('../preview/docs/document')]).then(
        ([bytes, { openDocument }]) => {
          try {
            const model = openDocument(path, bytes)
            patchDoc(path, { status: 'ready', model, savedModel: model, past: [], future: [], base: null })
          } catch (err) {
            patchDoc(path, { status: 'error', error: message(err) })
          }
        },
        (err: unknown) => patchDoc(path, { status: 'error', error: message(err) }),
      )
      return
    }
    const opened = (text: string) =>
      patchDoc(path, { status: 'ready', text, saved: text, preview: opensAsPreview(path, text) })
    const failed = (err: unknown) => patchDoc(path, { status: 'error', error: message(err) })
    if (files.readBytes && mayBeBinary(path)) {
      // A format with a binary form opens from its bytes: as text to edit when it is text, else drawn only. So
      // does a variant file, which may be compressed or too large to edit, and is then shown read only.
      files.readBytes(root, path).then((bytes) => {
        const text = bytes.byteLength <= MAX_TEXT_BYTES ? utf8Text(bytes) : null
        if (text !== null) opened(text)
        else patchDoc(path, { status: 'ready', bytes, preview: true })
      }, failed)
    } else {
      files.read(root, path).then(opened, failed)
    }
    files.base?.(root, path).then(
      (base) => patchDoc(path, { base }),
      () => patchDoc(path, { base: null }),
    )
  }

  const closeDoc = (path: string) => {
    const doc = docsRef.current.find((d) => d.path === path)
    if (doc && isDirty(doc) && armedClose !== path) {
      setArmedClose(path)
      return
    }
    setArmedClose(null)
    // A notebook's kernel goes with its tab.
    closeKernel(root, path)
    states.delete(path)
    setChanged(({ [path]: _, ...others }) => others)
    const rest = docsRef.current.filter((d) => d.path !== path)
    const at = docsRef.current.findIndex((d) => d.path === path)
    setDocs(rest)
    if (active === path) setActive(rest[Math.min(at, rest.length - 1)]?.path ?? null)
  }

  const save = useCallback(
    async (path: string): Promise<boolean> => {
      const doc = docsRef.current.find((d) => d.path === path)
      // A binary file that is only drawn has no text: saving would replace it with an empty file.
      if (doc?.status !== 'ready' || doc.saving || doc.bytes) return false
      const { text, model } = doc
      if (model && (model.readOnly || model === doc.savedModel)) return false
      patchDoc(path, { saving: true, saveError: null })
      try {
        if (model) {
          if (!files.writeBytes) throw new Error('This version of Astra can’t save this kind of file.')
          const { saveDocument } = await import('../preview/docs/document')
          const written = await saveDocument(model)
          await files.writeBytes(root, path, written.bytes)
          // Edits made while the file was being written stay unsaved.
          setDocs((ds) =>
            ds.map((d) =>
              d.path === path
                ? {
                    ...d,
                    saving: false,
                    savedModel: written.model,
                    model: d.model === model ? written.model : d.model,
                  }
                : d,
            ),
          )
        } else {
          await files.write(root, path, text)
          patchDoc(path, { saving: false, saved: text })
        }
        setEpoch((n) => n + 1)
        return true
      } catch (err) {
        patchDoc(path, { saving: false, saveError: message(err) })
        return false
      }
    },
    [files, root, patchDoc],
  )

  /** Lists a folder again without clearing it first, after something was written into it. */
  const refreshDir = useCallback(
    (dir: string) => {
      if (!requested.current.has(dir)) return
      files.list(root, dir).then(
        (entries) => setDirs((d) => ({ ...d, [dir]: { status: 'ready', entries } })),
        () => {},
      )
    },
    [files, root],
  )

  const [refreshing, setRefreshing] = useState(false)
  /**
   * REFRESH: lists every folder read so far again, and reads every open file without unsaved edits again, so
   * the explorer and the tabs show what is on disk now (a shell, an agent or a teammate may have changed it).
   * A folder that is gone closes; a file that is gone says so in its tab.
   */
  const refreshAll = useCallback(async () => {
    setRefreshing(true)
    const listed = [...new Set(['', ...requested.current])]
    const lists = listed.map((dir) =>
      files.list(root, dir).then(
        (entries) => {
          requested.current.add(dir)
          setDirs((d) => ({ ...d, [dir]: { status: 'ready', entries } }))
        },
        (err: unknown) => {
          requested.current.delete(dir)
          if (dir === '') {
            setDirs((d) => ({ ...d, '': { status: 'error', error: message(err) } }))
            return
          }
          setDirs(({ [dir]: _, ...rest }) => rest)
          setExpanded((prev) => {
            const next = new Set(prev)
            next.delete(dir)
            return next
          })
        },
      ),
    )
    const reads = docsRef.current
      .filter((d) => d.status !== 'loading' && !d.saving && !isDirty(d))
      .map(async (d) => {
        const { path } = d
        try {
          if (d.model || documentKind(path)) {
            if (!files.readBytes) return
            const [bytes, { openDocument }] = await Promise.all([
              files.readBytes(root, path),
              import('../preview/docs/document'),
            ])
            const model = openDocument(path, bytes)
            setDocs((ds) =>
              ds.map((x) =>
                x.path === path && !isDirty(x)
                  ? {
                      ...x,
                      status: 'ready',
                      error: null,
                      model,
                      savedModel: model,
                      past: [],
                      future: [],
                      rev: (x.rev ?? 0) + 1,
                    }
                  : x,
              ),
            )
            return
          }
          let text: string | null
          let bytes: Uint8Array | undefined
          if (files.readBytes && mayBeBinary(path)) {
            const b = await files.readBytes(root, path)
            text = b.byteLength <= MAX_TEXT_BYTES ? utf8Text(b) : null
            bytes = text === null ? b : undefined
          } else {
            text = await files.read(root, path)
          }
          const base = files.base ? await files.base(root, path).catch(() => null) : undefined
          setDocs((ds) =>
            ds.map((x) => {
              if (x.path !== path || isDirty(x)) return x
              const same = x.status === 'ready' && text !== null && x.text === text && !x.bytes && !bytes
              if (same) return base === undefined ? x : { ...x, base }
              states.delete(path)
              return {
                ...x,
                status: 'ready',
                error: null,
                text: text ?? '',
                saved: text ?? '',
                bytes,
                preview: bytes ? true : x.status === 'ready' ? x.preview : opensAsPreview(path, text ?? ''),
                ...(base === undefined ? {} : { base }),
                rev: (x.rev ?? 0) + 1,
              }
            }),
          )
        } catch (err) {
          setDocs((ds) =>
            ds.map((x) =>
              x.path === path && !isDirty(x) ? { ...x, status: 'error', error: message(err) } : x,
            ),
          )
        }
      })
    await Promise.allSettled([...lists, ...reads])
    setEpoch((n) => n + 1)
    setRefreshing(false)
  }, [files, root, states])

  /**
   * A preview made a file to keep (a page, a PDF). On disk it goes beside its source, asking before it
   * replaces anything; the demo's files live in the tab, so there it is handed to the browser to download.
   */
  const exportFile = useCallback(
    async (file: ProseExport, replace: boolean): Promise<ExportResult> => {
      const binary = typeof file.data !== 'string'
      if (demo || (binary && !files.writeBytes)) {
        return downloadFile(baseName(file.path), file.data, file.type)
          ? { status: 'saved', where: baseName(file.path), downloaded: true }
          : { status: 'failed', error: 'This window can’t save files.' }
      }
      try {
        const dir = parentOf(file.path)
        if (!replace && (await files.list(root, dir)).some((e) => e.path === file.path)) {
          return { status: 'exists' }
        }
        if (typeof file.data === 'string') await files.write(root, file.path, file.data)
        else await files.writeBytes?.(root, file.path, file.data)
        refreshDir(dir)
        return { status: 'saved', where: file.path, downloaded: false }
      } catch (err) {
        return { status: 'failed', error: message(err) }
      }
    },
    [demo, files, root, refreshDir],
  )

  /** A document view reported an edit: keep the model it replaces, so the edit can be undone. */
  const changeModel = useCallback((path: string, next: DocModel, burst?: string) => {
    setArmedClose(null)
    setDocs((ds) =>
      ds.map((d) => {
        if (d.path !== path || !d.model || d.model === next) return d
        const sameBurst = burst !== undefined && d.burst === burst
        return {
          ...d,
          model: next,
          past: sameBurst ? d.past : [...(d.past ?? []), d.model].slice(-HISTORY),
          future: [],
          burst,
        }
      }),
    )
  }, [])
  const stepModel = useCallback((path: string, direction: 'undo' | 'redo') => {
    setDocs((ds) =>
      ds.map((d) => {
        if (d.path !== path || !d.model) return d
        const from = [...((direction === 'undo' ? d.past : d.future) ?? [])]
        const model = from.pop()
        if (!model) return d
        const to = [...((direction === 'undo' ? d.future : d.past) ?? []), d.model]
        return {
          ...d,
          model,
          past: direction === 'undo' ? from : to,
          future: direction === 'undo' ? to : from,
          burst: undefined,
        }
      }),
    )
  }, [])

  const unsaved = docs.some(isDirty)
  useEffect(() => {
    onDirty?.(unsaved)
    return () => onDirty?.(false)
  }, [onDirty, unsaved])
  // Closing a browser tab is one key away from closing a file: ask before it takes edits with it.
  const guard = unsaved && !demo && platform === 'web'
  useEffect(() => {
    if (!guard) return
    const ask = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [guard])

  const doc = docs.find((d) => d.path === active) ?? null
  const previewable = doc && !doc.model ? previewKind(doc.path) !== null : false
  const previewing = previewable && (doc?.preview === true || doc?.bytes !== undefined)
  // Markdown and LaTeX: the source, with the rendered page beside it.
  const prose =
    doc?.status === 'ready' && !doc.model && !doc.bytes && !previewable ? proseKind(doc.path) : null

  /** Opens a file as it is on disk now, dropping an unedited tab that shows an older copy. */
  const openFresh = (path: string) => {
    const open = docsRef.current.find((d) => d.path === path)
    if (open && !isDirty(open)) {
      docsRef.current = docsRef.current.filter((d) => d.path !== path)
      setDocs(docsRef.current)
      states.delete(path)
    }
    openFile(path)
  }
  const jumpTo = (line: number, file: string | null) => {
    const path = file ?? active
    if (!path) return
    if (proseMode === 'preview') chooseProse('split')
    if (path !== active) openFile(path)
    setReveal({ path, line })
  }
  const setPreviewing = (on: boolean) => {
    if (doc) patchDoc(doc.path, { preview: on })
  }

  const edited = useMemo(() => {
    const out = new Map<string, Edit>()
    for (const d of docs) {
      if (isDirty(d)) out.set(d.path, 'unsaved')
      else if (showDiff && hasChanges(changed[d.path])) out.set(d.path, 'changed')
    }
    return out
  }, [docs, changed, showDiff])
  const editedDirs = useMemo(() => editedFolders(edited.keys()), [edited])

  const stepChange = (step: typeof nextChange) => {
    const v = view.current
    if (!v) return
    step(v)
    v.focus()
  }

  // ⌘S / Ctrl+S saves the open file. ⌘F / Ctrl+F finds in it: the editor handles that itself when it has
  // focus; from anywhere else on the screen it opens the editor's search.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      const key = e.key.toLowerCase()
      const open = docsRef.current.find((d) => d.path === active)
      // ⌘Z / Ctrl+Z undoes an edit to a document, ⇧⌘Z / Ctrl+Y redoes it. A one-line field (a cell being
      // typed, a search box) keeps its own undo.
      if (open?.model && !open.model.readOnly && (key === 'z' || (key === 'y' && !e.shiftKey))) {
        if (e.target instanceof HTMLInputElement) return
        e.preventDefault()
        stepModel(open.path, key === 'y' || e.shiftKey ? 'redo' : 'undo')
        return
      }
      if (e.shiftKey) return
      if (key === 's') {
        e.preventDefault()
        if (active) void save(active)
      } else if (key === 'f' && !e.defaultPrevented && view.current) {
        e.preventDefault()
        openSearchPanel(view.current)
        view.current.dom.querySelector<HTMLInputElement>('[main-field]')?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, save, stepModel])

  const codeEditor = (doc: Doc) => (
    <CodeEditor
      key={`${doc.path}\u0000${doc.rev ?? 0}`}
      path={doc.path}
      text={doc.text}
      original={showDiff ? (doc.base ?? doc.saved) : null}
      states={states}
      viewRef={view}
      onDiff={(d) => {
        setDiff(d)
        const path = doc.path
        setChanged((c) => {
          const was = c[path]
          if (was?.added === d?.added && was?.removed === d?.removed && path in c) return c
          return { ...c, [path]: d }
        })
      }}
      onChange={(text) => {
        setArmedClose(null)
        patchDoc(doc.path, { text })
      }}
      onCursor={setCursor}
      reveal={reveal?.path === doc.path ? reveal.line : null}
      onRevealed={() => setReveal(null)}
    />
  )

  const rootDir = dirs['']
  return (
    <main className="flex min-h-0 min-w-0 grow">
      <aside
        aria-label="Explorer"
        style={{ width: explorerWidth }}
        className="relative box-border flex shrink-0 flex-col border-r border-line bg-surface-alt"
      >
        <ResizeHandle {...explorerHandle} label="Resize explorer" />
        <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line pr-2 pl-4">
          <Eyebrow as="h2">Explorer</Eyebrow>
          <Spec className="min-w-0 truncate" title={remote ? `${remote}:${root}` : root}>
            {repoName}
          </Spec>
          <span className="grow" />
          <button
            type="button"
            className={buttonClass('text', 'sm', 'shrink-0')}
            aria-label="Refresh files"
            title={
              remote
                ? `Read the folders and open files on ${hostLabel(remote)} again`
                : 'Read the folders and open files from disk again'
            }
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            onClick={() => void refreshAll()}
          >
            {refreshing ? 'REFRESHING' : 'REFRESH'}
          </button>
        </div>
        <div className="min-h-0 grow overflow-auto py-2">
          {!rootDir || rootDir.status === 'loading' ? (
            <p className="m-0 px-4 py-2 text-ink-muted">Loading files…</p>
          ) : rootDir.status === 'error' ? (
            <p role="alert" className="m-0 px-4 py-2 text-danger">
              {rootDir.error}
            </p>
          ) : rootDir.entries.length === 0 ? (
            <p className="m-0 px-4 py-2 text-ink-muted">This folder is empty.</p>
          ) : (
            <Tree
              dirs={dirs}
              expanded={expanded}
              active={active}
              edited={edited}
              editedDirs={editedDirs}
              onToggle={toggleDir}
              onOpen={openFile}
              onCollapse={(path) => expanded.has(path) && toggleDir(path)}
            />
          )}
        </div>
      </aside>
      <section aria-label="Editor" className="flex min-w-0 grow flex-col">
        {demo ? (
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-alt px-4 py-2">
            <SpecStatus tone="needsYou">DEMO FILES · CHANGES STAY IN THIS TAB</SpecStatus>
            <span className="text-body-sm text-ink-muted">
              Built from this repository's mission results, with sample CAD and EDA files under hardware/,
              office documents under documents/, variant files under genomics/, a Jupyter notebook under
              notebooks/ and a LaTeX paper with Markdown notes under writing/. Nothing is written to disk;
              reloading discards edits.
            </span>
            {openFolder ? (
              <button type="button" className={buttonClass('outline', 'sm')} onClick={openFolder.pick}>
                OPEN FOLDER
              </button>
            ) : null}
            {openFolder?.error ? (
              <span role="alert" className="text-body-sm text-danger">
                {openFolder.error}
              </span>
            ) : null}
          </div>
        ) : null}
        <div
          role="tablist"
          aria-label="Open files"
          className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-line bg-surface-alt"
        >
          {docs.map((d) => {
            const selected = d.path === active
            const dirty = isDirty(d)
            const armed = armedClose === d.path
            const counts = changed[d.path]
            return (
              <span
                key={d.path}
                className={cx(
                  'flex shrink-0 items-center gap-1 border-r border-line pr-1 pl-3',
                  selected ? 'bg-surface text-ink' : 'text-ink-muted',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls="code-editor-pane"
                  title={
                    showDiff && hasChanges(counts)
                      ? `${d.path} · +${counts.added} −${counts.removed}`
                      : d.path
                  }
                  onClick={() => {
                    setArmedClose(null)
                    setActive(d.path)
                  }}
                  className="flex h-full items-center gap-2 border-0 bg-transparent p-0 font-mono text-data text-inherit"
                >
                  <FileIcon name={baseName(d.path)} size={14} />
                  {baseName(d.path)}
                  {dirty ? (
                    <span aria-hidden="true" className="inline-block size-1.5 rounded-full bg-ink" />
                  ) : null}
                  {dirty ? <span className="sr-only">, unsaved</span> : null}
                </button>
                {armed ? (
                  <button
                    type="button"
                    aria-label={`Discard changes to ${baseName(d.path)}`}
                    onClick={() => closeDoc(d.path)}
                    onBlur={() => setArmedClose(null)}
                    className={buttonClass('text', 'sm', 'h-7 px-2 text-danger')}
                  >
                    DISCARD
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label={`Close ${baseName(d.path)}`}
                    onClick={() => closeDoc(d.path)}
                    className="flex size-6 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-surface-raised hover:text-ink"
                  >
                    <CloseIcon size={14} />
                  </button>
                )}
              </span>
            )
          })}
        </div>
        <div id="code-editor-pane" role="tabpanel" className="flex min-h-0 grow flex-col">
          {!doc ? (
            <div className="flex grow flex-col items-center justify-center gap-2 bg-surface-sunken p-6">
              <p className="m-0 text-ink-muted">Open a file from the explorer.</p>
              <Spec>⌘S / CTRL S SAVES · ⌘F / CTRL F FINDS</Spec>
            </div>
          ) : doc.status === 'loading' ? (
            <p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Opening {doc.path}…</p>
          ) : doc.status === 'error' ? (
            <div className="grow bg-surface-sunken p-6">
              <p role="alert" className="m-0 text-danger">
                {doc.path} can't be opened: {doc.error}
              </p>
            </div>
          ) : doc.model ? (
            <Suspense
              fallback={<p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Opening {doc.path}…</p>}
            >
              <DocumentView
                key={`${doc.path}\u0000${doc.rev ?? 0}`}
                path={doc.path}
                model={doc.model}
                onChange={(next, burst) => changeModel(doc.path, next, burst)}
                history={{
                  canUndo: (doc.past?.length ?? 0) > 0,
                  canRedo: (doc.future?.length ?? 0) > 0,
                  undo: () => stepModel(doc.path, 'undo'),
                  redo: () => stepModel(doc.path, 'redo'),
                }}
              />
            </Suspense>
          ) : previewing ? (
            <Preview
              key={`${doc.path}\u0000${doc.rev ?? 0}`}
              path={doc.path}
              text={doc.text}
              bytes={doc.bytes}
              onChange={
                doc.bytes
                  ? undefined
                  : (text) => {
                      setArmedClose(null)
                      patchDoc(doc.path, { text })
                    }
              }
              repository={{ files, root, epoch, kernel: demo || remote ? undefined : kernel }}
              onThermal={
                isCadFile(doc.path)
                  ? () => {
                      offerCad({ path: doc.path, source: doc.bytes ?? doc.text })
                      void navigate({ to: '/thermal' })
                    }
                  : undefined
              }
            />
          ) : prose ? (
            <div className="flex min-h-0 min-w-0 grow">
              {proseMode !== 'preview' ? (
                <div className="flex min-h-0 min-w-0 grow basis-0">{codeEditor(doc)}</div>
              ) : null}
              {proseMode !== 'code' ? (
                <div
                  style={proseMode === 'split' ? { width: proseWidth } : undefined}
                  className={cx(
                    'relative flex min-h-0 min-w-0',
                    proseMode === 'split' ? 'max-w-[60%] shrink-0 border-l border-line' : 'grow',
                  )}
                >
                  {proseMode === 'split' ? <ResizeHandle {...proseHandle} label="Resize preview" /> : null}
                  <Suspense
                    fallback={
                      <p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Opening the preview…</p>
                    }
                  >
                    <ProsePane
                      key={doc.path}
                      kind={prose}
                      path={doc.path}
                      text={doc.text}
                      dirty={isDirty(doc)}
                      files={files}
                      root={root}
                      latex={demo ? undefined : latex}
                      epoch={epoch}
                      line={cursor.line}
                      onJump={jumpTo}
                      onSave={() => save(doc.path)}
                      onExport={exportFile}
                      onOpen={openFresh}
                      onHints={(hints) => setLatexHints(doc.path, hints)}
                    />
                  </Suspense>
                </div>
              ) : null}
            </div>
          ) : (
            codeEditor(doc)
          )}
        </div>
        <StatusBar
          doc={doc}
          cursor={cursor}
          diff={showDiff && !previewing && !doc?.model && !(prose && proseMode === 'preview') ? diff : null}
          showDiff={showDiff}
          preview={previewable ? previewing : null}
          onPreview={setPreviewing}
          prose={prose ? proseMode : null}
          onProse={chooseProse}
          committed={doc?.base != null}
          onToggleDiff={toggleDiff}
          onPreviousChange={() => stepChange(previousChange)}
          onNextChange={() => stepChange(nextChange)}
        />
      </section>
    </main>
  )
}

// ── Explorer tree ──────────────────────────────────────────────────────────

type Row =
  | { kind: 'entry'; entry: FileEntry; level: number }
  | { kind: 'note'; id: string; level: number; text: string; error?: boolean }

function visibleRows(dirs: Record<string, Dir>, expanded: ReadonlySet<string>): Row[] {
  const rows: Row[] = []
  const walk = (dir: string, level: number) => {
    const d = dirs[dir]
    if (!d || d.status === 'loading') {
      rows.push({ kind: 'note', id: `${dir}:loading`, level, text: 'Loading…' })
      return
    }
    if (d.status === 'error') {
      rows.push({ kind: 'note', id: `${dir}:error`, level, text: d.error, error: true })
      return
    }
    if (d.entries.length === 0) rows.push({ kind: 'note', id: `${dir}:empty`, level, text: 'Empty folder' })
    for (const entry of d.entries) {
      rows.push({ kind: 'entry', entry, level })
      if (entry.kind === 'dir' && expanded.has(entry.path)) walk(entry.path, level + 1)
    }
  }
  walk('', 1)
  return rows
}

function Tree({
  dirs,
  expanded,
  active,
  edited,
  editedDirs,
  onToggle,
  onOpen,
  onCollapse,
}: {
  dirs: Record<string, Dir>
  expanded: ReadonlySet<string>
  active: string | null
  /** Open files with edits, and the folders above them, marked with a dot. */
  edited: ReadonlyMap<string, Edit>
  editedDirs: ReadonlySet<string>
  onToggle: (path: string) => void
  onOpen: (path: string) => void
  onCollapse: (path: string) => void
}) {
  const rows = visibleRows(dirs, expanded)
  const entries = rows.flatMap((r) => (r.kind === 'entry' ? [r] : []))
  const [focused, setFocused] = useState<string | null>(null)
  const refs = useRef(new Map<string, HTMLDivElement>())
  const keyboard = useRef(false)
  const tabStop = entries.some((r) => r.entry.path === focused) ? focused : (entries[0]?.entry.path ?? null)

  useEffect(() => {
    if (keyboard.current && tabStop) refs.current.get(tabStop)?.focus()
    keyboard.current = false
  }, [tabStop])

  const activate = (entry: FileEntry) => (entry.kind === 'dir' ? onToggle(entry.path) : onOpen(entry.path))

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = entries.findIndex((r) => r.entry.path === tabStop)
    const row = entries[at]
    if (!row) return
    const { entry } = row
    const move = (i: number) => {
      const next = entries[Math.max(0, Math.min(entries.length - 1, i))]
      if (next) {
        keyboard.current = true
        setFocused(next.entry.path)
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

  return (
    <div role="tree" aria-label="Files" onKeyDown={onKeyDown}>
      {rows.map((r) => {
        const indent = { paddingLeft: `${8 + (r.level - 1) * 14}px` }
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
        const mark = dir ? (editedDirs.has(entry.path) ? 'folder' : null) : (edited.get(entry.path) ?? null)
        return (
          <div
            key={entry.path}
            ref={(el) => {
              if (el) refs.current.set(entry.path, el)
              else refs.current.delete(entry.path)
            }}
            role="treeitem"
            aria-level={r.level}
            aria-expanded={dir ? open : undefined}
            aria-selected={entry.path === active}
            tabIndex={entry.path === tabStop ? 0 : -1}
            title={entry.path}
            style={indent}
            onClick={() => {
              setFocused(entry.path)
              activate(entry)
            }}
            onKeyDown={() => {}}
            className={cx(
              'flex h-7 cursor-pointer select-none items-center pr-3 text-body-sm',
              entry.path === active ? 'bg-signal-soft text-ink' : 'text-ink hover:bg-surface-raised',
            )}
          >
            <span className="flex w-4 shrink-0 items-center text-ink-muted">
              {dir ? <ChevronLeftIcon size={12} className={open ? '-rotate-90' : 'rotate-180'} /> : null}
            </span>
            <FileIcon name={entry.name} folder={dir} open={open} className="mr-1.5" />
            <span className={cx('min-w-0 truncate', dir ? 'text-ink' : 'font-mono text-data')}>
              {entry.name}
            </span>
            {mark ? (
              <>
                <span
                  aria-hidden="true"
                  data-edit={mark}
                  className={cx(
                    'ml-auto inline-block size-1.5 shrink-0 rounded-full',
                    mark === 'unsaved' ? 'bg-ink' : mark === 'changed' ? 'bg-success' : 'bg-ink-muted',
                  )}
                />
                <span className="sr-only">
                  {mark === 'unsaved' ? ', unsaved' : mark === 'changed' ? ', changed' : ', contains edits'}
                </span>
              </>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

// ── Status bar ─────────────────────────────────────────────────────────────

const stepClass =
  'flex size-6 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-surface-raised hover:text-ink'

function StatusBar({
  doc,
  cursor,
  diff,
  showDiff,
  preview,
  onPreview,
  prose,
  onProse,
  committed,
  onToggleDiff,
  onPreviousChange,
  onNextChange,
}: {
  doc: Doc | null
  cursor: Cursor
  diff: DiffCount | null
  showDiff: boolean
  /** Whether a CAD or EDA file shows as its drawing; null when the file is only code. */
  preview: boolean | null
  onPreview: (on: boolean) => void
  /** How a Markdown or LaTeX file shows; null for every other file. */
  prose: ProseMode | null
  onProse: (mode: ProseMode) => void
  committed: boolean
  onToggleDiff: () => void
  onPreviousChange: () => void
  onNextChange: () => void
}) {
  // A binary file is drawn from its bytes: there is no text to show, compare or save.
  const binary = doc?.bytes !== undefined
  let status: ReactNode = null
  if (binary && doc) status = <Spec>{readOnlyLabel(doc.path)}</Spec>
  else if (doc?.status === 'ready') {
    status = doc.saving ? (
      <SpecStatus tone="working">SAVING</SpecStatus>
    ) : doc.saveError ? (
      <span role="alert" className="flex min-w-0 items-center gap-3">
        <SpecStatus tone="danger">SAVE FAILED</SpecStatus>
        <span className="truncate text-body-sm text-ink-muted" title={doc.saveError}>
          {doc.saveError}
        </span>
      </span>
    ) : isDirty(doc) ? (
      <SpecStatus tone="needsYou">UNSAVED</SpecStatus>
    ) : doc.model?.readOnly ? (
      <SpecStatus tone="idle">READ ONLY</SpecStatus>
    ) : (
      <SpecStatus tone="success">SAVED</SpecStatus>
    )
  }
  return (
    <footer className="flex h-8 shrink-0 items-center gap-4 border-t border-line bg-surface-alt px-4">
      {doc ? (
        <>
          <Data className="min-w-0 truncate text-ink-muted" title={doc.path}>
            {doc.path}
          </Data>
          <span className="grow" />
          {doc.status === 'ready' ? (
            <>
              {hasChanges(diff) ? (
                <>
                  <span className="flex items-center">
                    <button
                      type="button"
                      aria-label="Previous change"
                      title="Previous change (Shift+Alt+F5)"
                      onClick={onPreviousChange}
                      className={stepClass}
                    >
                      <ChevronLeftIcon size={14} />
                    </button>
                    <button
                      type="button"
                      aria-label="Next change"
                      title="Next change (Alt+F5)"
                      onClick={onNextChange}
                      className={stepClass}
                    >
                      <ChevronLeftIcon size={14} className="rotate-180" />
                    </button>
                  </span>
                  <Spec>
                    {diff.current ? `CHANGE ${diff.current}/${diff.changes}` : `${diff.changes} CHANGES`}
                  </Spec>
                  <Data
                    className="text-ink-muted"
                    title={committed ? 'Changes since the last commit' : 'Changes since the last save'}
                  >
                    <span className="text-success">+{diff.added}</span>{' '}
                    <span className="text-danger">−{diff.removed}</span>
                  </Data>
                </>
              ) : null}
              {prose ? (
                <fieldset className="m-0 flex items-center border-0 p-0">
                  <legend className="sr-only">Show {baseName(doc.path)} as</legend>
                  {PROSE_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={mode === prose}
                      onClick={() => onProse(mode)}
                      className={buttonClass(
                        'text',
                        'sm',
                        cx('h-6 px-2', mode === prose ? 'text-ink' : 'text-ink-muted'),
                      )}
                    >
                      {mode.toUpperCase()}
                    </button>
                  ))}
                </fieldset>
              ) : null}
              {preview === null || binary ? null : (
                <fieldset className="m-0 flex items-center border-0 p-0">
                  <legend className="sr-only">Show {baseName(doc.path)} as</legend>
                  {(['PREVIEW', 'CODE'] as const).map((mode) => {
                    const on = (mode === 'PREVIEW') === preview
                    return (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={on}
                        onClick={() => onPreview(mode === 'PREVIEW')}
                        className={buttonClass(
                          'text',
                          'sm',
                          cx('h-6 px-2', on ? 'text-ink' : 'text-ink-muted'),
                        )}
                      >
                        {mode}
                      </button>
                    )
                  })}
                </fieldset>
              )}
              {preview || doc.model ? null : (
                <button
                  type="button"
                  aria-pressed={showDiff}
                  title={
                    committed ? 'Colour changes since the last commit' : 'Colour changes since the last save'
                  }
                  onClick={onToggleDiff}
                  className={buttonClass(
                    'text',
                    'sm',
                    cx('h-6 px-2', showDiff ? 'text-ink' : 'text-ink-muted'),
                  )}
                >
                  DIFF
                </button>
              )}
            </>
          ) : null}
          <Spec>
            {documentKind(doc.path)
              ? documentLabel(doc.path)
              : preview === null
                ? languageFor(doc.path).label
                : previewLabel(doc.path)}
          </Spec>
          {doc.status === 'ready' && !preview && !doc.model ? (
            <Spec>
              LN {cursor.line}, COL {cursor.col}
            </Spec>
          ) : null}
          {status}
        </>
      ) : (
        <Spec>NO FILE OPEN</Spec>
      )}
    </footer>
  )
}
