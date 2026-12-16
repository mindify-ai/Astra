import type { FilesHost, KernelHost } from '@astra/client'
import { ArrowUpIcon, CloseIcon, cx, Data, Eyebrow, Select, Spec, SpecStatus, type Tone } from '@astra/ui'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightSpecialChars, keymap } from '@codemirror/view'
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { astraHighlight, astraTheme, languageFor } from '../../shared/codeEditor'
import { externalHref, sanitizeHtml } from '../docs/html'
import { Rich } from '../docs/Rich'
import { PreviewError, PreviewFrame, Toggle, ToolButton } from '../frame'
import type { Pictures } from '../prose/LatexDocument'
import { MarkdownBody } from '../prose/MarkdownDocument'
import { markdownPictures } from '../prose/markdown'
import { usePictures } from '../prose/project'
import { parseAnsi } from './ansi'
import { highlightLines } from './highlight'
import { KERNEL_OFF, type KernelStatus, kernelFor, type NotebookKernel } from './kernel'
import {
  type Cell,
  type CellType,
  chooseMime,
  clearOutputs,
  deleteCells,
  headings,
  insertCell,
  joinText,
  languageExtension,
  type MimeBundle,
  moveCell,
  type Notebook,
  NotebookError,
  notebookStats,
  type Output,
  openNotebook,
  pasteCells,
  setExecution,
  setSource,
  setType,
  viewOf,
  writeNotebook,
} from './notebook'

type Written = ReturnType<typeof writeNotebook>

/**
 * A Jupyter notebook, drawn the way Jupyter draws it and edited the way Jupyter edits: cells with their
 * execution counts, Markdown typeset with math, code highlighted for the kernel's language, and the outputs
 * the notebook was saved with (text, tables, pictures, errors with their coloured tracebacks). Outputs are
 * shown, never run: HTML is rebuilt from an allowlist, and scripts and widgets show as what they are.
 *
 * The file stays text: an edit writes back only the cells it touches (see `notebook.ts`), and CODE shows the
 * same JSON. Without `onChange` the notebook is read only. With `files`, Markdown cells show pictures from
 * the repository.
 *
 * With `kernel` (the desktop app) the cells run: on the project's own environment or another Jupyter kernel
 * of this machine, started the first time a cell is run. What a run gives is written into the notebook like
 * any other edit. The kernel carries on while another tab shows (see `kernel.ts`).
 */
export default function NotebookView({
  path,
  text,
  onChange,
  files,
  root,
  epoch = 0,
  kernel,
}: {
  path: string
  text: string
  onChange?: (text: string) => void
  files?: FilesHost
  root?: string
  epoch?: number
  /** Runs the cells (the desktop app). A notebook that can't be edited isn't run: its outputs have nowhere to go. */
  kernel?: KernelHost
}) {
  const session = kernel && onChange && root !== undefined ? kernelFor(kernel, root, path) : null
  // The notebook this view last wrote: when the text coming back is that text, it isn't read again. A
  // notebook with a kernel keeps it there, so its cells are the same cells when its tab shows again.
  const emitted = useRef<Written | null>((session?.written as Written | undefined) ?? null)
  const parsed = useMemo(() => {
    if (emitted.current?.text === text) return { notebook: emitted.current.notebook, error: null }
    try {
      return { notebook: openNotebook(text), error: null }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { notebook: null, error: err instanceof NotebookError ? message : `${message}.` }
    }
  }, [text])
  if (!parsed.notebook) {
    return (
      <PreviewError title="This notebook couldn't be read.">
        {parsed.error} Switch to CODE to see the JSON.
      </PreviewError>
    )
  }
  const emit = onChange
    ? (written: Written) => {
        emitted.current = written
        if (session) session.written = written
        onChange(written.text)
      }
    : undefined
  const props = { path, notebook: parsed.notebook, onWrite: emit, kernel: session }
  return files && root !== undefined ? (
    <WithRepositoryPictures {...props} files={files} root={root} epoch={epoch} />
  ) : (
    <NotebookEditor {...props} pictures={NO_PICTURES} />
  )
}

const NO_PICTURES: Pictures = {}

function WithRepositoryPictures({
  files,
  root,
  epoch,
  ...props
}: EditorProps & { files: FilesHost; root: string; epoch: number }) {
  const names = useMemo(() => {
    const out = new Set<string>()
    for (const cell of props.notebook.cells) {
      const view = viewOf(cell)
      if (view.type === 'markdown') {
        for (const name of markdownPictures(view.source)) if (!name.startsWith('attachment:')) out.add(name)
      }
    }
    return [...out].sort()
  }, [props.notebook])
  const pictures = usePictures(files, root, props.path, names, NO_FOLDERS, epoch)
  return <NotebookEditor {...props} pictures={pictures} />
}
const NO_FOLDERS: readonly string[] = []

interface EditorProps {
  path: string
  notebook: Notebook
  onWrite?: (written: Written) => void
  /** The notebook's kernel, where cells can be run. */
  kernel: NotebookKernel | null
}

const noSubscribe = () => () => {}
const kernelOff = () => KERNEL_OFF

/** The kernel's state as a dot and a word. */
const KERNEL_STATUS: Record<KernelStatus, { tone: Tone; word: string }> = {
  off: { tone: 'idle', word: 'KERNEL OFF' },
  starting: { tone: 'working', word: 'KERNEL STARTING' },
  idle: { tone: 'success', word: 'KERNEL IDLE' },
  busy: { tone: 'working', word: 'KERNEL BUSY' },
  restarting: { tone: 'working', word: 'KERNEL RESTARTING' },
  dead: { tone: 'danger', word: 'KERNEL STOPPED' },
}

/** How long RESTART stays armed: a restart loses what the kernel has in memory, so it takes two presses. */
const ARMED_MS = 3000

/** Cells copied with C or X, kept while the app is open so they can be pasted into another notebook. */
let clipboard: Cell['json'][] = []

const HISTORY_LIMIT = 200

function NotebookEditor({ notebook, onWrite, pictures, kernel }: EditorProps & { pictures: Pictures }) {
  const readOnly = !onWrite
  const live = useSyncExternalStore(
    kernel ? kernel.subscribe : noSubscribe,
    kernel ? kernel.getSnapshot : kernelOff,
  )
  const [armed, setArmed] = useState(false)
  const [selected, setSelected] = useState(0)
  const [editing, setEditing] = useState(false)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const [outline, setOutline] = useState(true)
  const container = useRef<HTMLDivElement>(null)
  const current = useRef(notebook)
  const past = useRef<Notebook[]>([])
  const future = useRef<Notebook[]>([])
  if (notebook !== current.current) {
    // The file changed under the view (edited as CODE, reverted, refreshed): the undo history no longer fits.
    current.current = notebook
    past.current = []
    future.current = []
  }
  const editRecorded = useRef(false)
  const lastD = useRef(0)
  const lastI = useRef(0)
  const lastZero = useRef(0)
  const [, setHistoryTick] = useState(0)

  const count = notebook.cells.length
  const at = Math.max(0, Math.min(selected, count - 1))
  const extension = languageExtension(notebook.language.name)

  const commit = useCallback(
    (next: Notebook, record = true) => {
      if (!onWrite || next === current.current) return
      if (record) {
        past.current.push(current.current)
        if (past.current.length > HISTORY_LIMIT) past.current.shift()
        future.current = []
      }
      const written = writeNotebook(next)
      current.current = written.notebook
      onWrite(written)
      setHistoryTick((n) => n + 1)
    },
    [onWrite],
  )

  const step = (direction: 'undo' | 'redo') => {
    const from = direction === 'undo' ? past.current : future.current
    const to = direction === 'undo' ? future.current : past.current
    const target = from.pop()
    if (!target) return
    to.push(current.current)
    setEditing(false)
    commit(target, false)
  }

  // The kernel's results are edits like any other, written into the cells they belong to.
  const commitLatest = useRef(commit)
  commitLatest.current = commit
  useEffect(
    () =>
      kernel?.attach((updates) => {
        let next = current.current
        for (const update of updates) {
          // The cell by its key; by its id when the notebook was read again since the run began.
          const cell =
            next.cells.find((c) => c.key === update.key) ??
            (update.id === null ? undefined : next.cells.find((c) => viewOf(c).id === update.id))
          if (cell) next = setExecution(next, cell.key, update.executionCount, update.outputs)
        }
        commitLatest.current(next, false)
      }),
    [kernel],
  )
  const recordedName = notebook.kernel.name
  const recordedLanguage = notebook.language.name
  useEffect(() => {
    kernel?.load({ name: recordedName, language: recordedLanguage })
  }, [kernel, recordedName, recordedLanguage])
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), ARMED_MS)
    return () => clearTimeout(timer)
  }, [armed])

  /** Runs the code cells at `indexes`, in order. A run is one step of undo: it brings the old outputs back. */
  const runCells = (indexes: readonly number[]) => {
    if (!kernel) return
    const cells = indexes
      .map((i) => current.current.cells[i])
      .filter((c): c is Cell => !!c && viewOf(c).type === 'code' && !live.runs.has(c.key))
    if (cells.length === 0) return
    past.current.push(current.current)
    if (past.current.length > HISTORY_LIMIT) past.current.shift()
    future.current = []
    commit(clearOutputs(current.current, new Set(cells.map((c) => c.key))), false)
    setHistoryTick((n) => n + 1)
    kernel.run(cells.map((c) => ({ key: c.key, id: viewOf(c).id, code: viewOf(c).source })))
  }
  const runAll = () => runCells(current.current.cells.map((_, i) => i))
  const restart = () => {
    if (!kernel) return
    setArmed(false)
    kernel.restart()
  }
  const restartAndRunAll = () => {
    restart()
    runAll()
  }

  const focusList = () => container.current?.focus({ preventScroll: true })

  const select = (index: number) => {
    setSelected(Math.max(0, Math.min(index, current.current.cells.length - 1)))
  }
  const startEditing = (index: number) => {
    if (readOnly) return
    select(index)
    editRecorded.current = false
    setEditing(true)
  }
  const stopEditing = () => {
    setEditing(false)
    focusList()
  }

  const insert = (index: number, type: CellType) => {
    const { notebook: next } = insertCell(current.current, index, type)
    commit(next)
    setSelected(index)
    editRecorded.current = true
    setEditing(true)
  }
  const remove = (index: number) => {
    const cell = current.current.cells[index]
    if (!cell) return
    commit(deleteCells(current.current, new Set([cell.key])))
    setSelected(Math.min(index, current.current.cells.length - 1))
    setEditing(false)
  }
  const move = (index: number, by: number) => {
    const cell = current.current.cells[index]
    if (!cell) return
    const next = moveCell(current.current, cell.key, by)
    if (next === current.current) return
    commit(next)
    setSelected(index + by)
  }
  const retype = (index: number, type: CellType) => {
    const cell = current.current.cells[index]
    if (cell) commit(setType(current.current, cell.key, type))
  }
  const copy = (index: number) => {
    const cell = current.current.cells[index]
    if (cell) clipboard = [cell.json]
  }
  const paste = (index: number) => {
    if (clipboard.length === 0) return
    commit(pasteCells(current.current, index, clipboard).notebook)
    setSelected(index)
  }
  const clear = (index: number | null) => {
    const cell = index === null ? null : current.current.cells[index]
    commit(clearOutputs(current.current, cell ? new Set([cell.key]) : null))
  }
  const toggleOutput = (key: string) =>
    setHidden((h) => {
      const next = new Set(h)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const edit = (key: string, source: string) => {
    commit(setSource(current.current, key, source), !editRecorded.current)
    editRecorded.current = true
  }

  const leave = (index: number, how: LeaveHow) => {
    if (how !== 'stay') runCells([index])
    if (how === 'stay' || how === 'run') return stopEditing()
    if (how === 'below') return insert(index + 1, 'code')
    // Shift+Enter: on to the next cell, as Jupyter does; past the last one, a new code cell to write in.
    if (index + 1 >= current.current.cells.length && !readOnly) {
      insert(index + 1, 'code')
      return
    }
    select(index + 1)
    stopEditing()
  }

  // The selected cell stays in view as the selection moves.
  useEffect(() => {
    const el = container.current?.querySelector(`[data-cell="${at}"]`)
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [at])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.closest('.cm-editor, input, select, textarea, button, a')) return
    const mod = e.metaKey || e.ctrlKey
    const key = e.key
    const handled = () => {
      e.preventDefault()
      e.stopPropagation()
    }
    if (mod && !e.altKey && (key.toLowerCase() === 'z' || key.toLowerCase() === 'y')) {
      if (readOnly) return
      handled()
      step(key.toLowerCase() === 'y' || e.shiftKey ? 'redo' : 'undo')
      return
    }
    if (kernel && key === 'Enter' && (mod || e.altKey || e.shiftKey)) {
      // Jupyter's three ways to run: and move on, in place, and with a new cell below.
      handled()
      runCells([at])
      if (e.altKey) insert(at + 1, 'code')
      else if (e.shiftKey) {
        if (at + 1 >= count) insert(at + 1, 'code')
        else select(at + 1)
      }
      return
    }
    if (mod) return
    if (e.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
      if (readOnly) return
      handled()
      move(at, key === 'ArrowUp' ? -1 : 1)
      return
    }
    if (e.altKey) return
    switch (key) {
      case 'ArrowUp':
      case 'k':
        handled()
        select(at - 1)
        return
      case 'ArrowDown':
      case 'j':
        handled()
        select(at + 1)
        return
      case 'Home':
        handled()
        select(0)
        return
      case 'End':
        handled()
        select(count - 1)
        return
      case 'Enter':
        handled()
        if (e.shiftKey) select(at + 1)
        else startEditing(at)
        return
      case 'o':
        handled()
        if (notebook.cells[at]) toggleOutput(notebook.cells[at].key)
        return
      case 'c':
        handled()
        copy(at)
        return
    }
    if (readOnly) return
    if (kernel && (key === 'i' || key === '0')) {
      // Pressed twice, as in Jupyter: I I interrupts, 0 0 restarts.
      handled()
      const last = key === 'i' ? lastI : lastZero
      const now = Date.now()
      if (now - last.current < 800) {
        last.current = 0
        if (key === 'i') kernel.interrupt()
        else restart()
      } else last.current = now
      return
    }
    switch (key) {
      case 'a':
        handled()
        insert(at, 'code')
        return
      case 'b':
        handled()
        insert(count === 0 ? 0 : at + 1, 'code')
        return
      case 'd': {
        handled()
        const now = Date.now()
        if (now - lastD.current < 800) {
          lastD.current = 0
          remove(at)
        } else lastD.current = now
        return
      }
      case 'x':
        handled()
        copy(at)
        remove(at)
        return
      case 'v':
        handled()
        paste(count === 0 ? 0 : at + 1)
        return
      case 'V':
        handled()
        paste(at)
        return
      case 'm':
        handled()
        retype(at, 'markdown')
        return
      case 'y':
        handled()
        retype(at, 'code')
        return
      case 'r':
        handled()
        retype(at, 'raw')
        return
      case 'z':
        handled()
        step('undo')
        return
      case 'Z':
        handled()
        step('redo')
        return
    }
  }

  // Callbacks for the cells, through one stable object so a cell redraws only when its own props change.
  const actions = useRef<CellActions>(null as unknown as CellActions)
  actions.current = {
    select: (index) => {
      if (editing && index === at) return
      setEditing(false)
      select(index)
    },
    edit: startEditing,
    change: edit,
    leave,
    toggleOutput,
    retype,
    move,
    remove,
    clear,
    run: (index) => runCells([index]),
  }
  const stable = useMemo<CellActions>(
    () => ({
      select: (i) => actions.current.select(i),
      edit: (i) => actions.current.edit(i),
      change: (k, s) => actions.current.change(k, s),
      leave: (i, h) => actions.current.leave(i, h),
      toggleOutput: (k) => actions.current.toggleOutput(k),
      retype: (i, t) => actions.current.retype(i, t),
      move: (i, b) => actions.current.move(i, b),
      remove: (i) => actions.current.remove(i),
      clear: (i) => actions.current.clear(i),
      run: (i) => actions.current.run(i),
    }),
    [],
  )

  const stats = useMemo(() => notebookStats(notebook), [notebook])
  const outlineItems = useMemo(() => headings(notebook), [notebook])
  const jumpTo = (key: string) => {
    const index = notebook.cells.findIndex((c) => c.key === key)
    if (index < 0) return
    setEditing(false)
    select(index)
    container.current
      ?.querySelector(`[data-cell="${index}"]`)
      ?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    focusList()
  }

  const language = notebook.language.name
  const languageLabel = language.charAt(0).toUpperCase() + language.slice(1)
  const selectedCell = notebook.cells[at]
  const selectedType = selectedCell ? viewOf(selectedCell).type : null
  const chosen = live.kernels?.find((k) => k.id === live.choice) ?? null
  const unready = live.kernels?.find((k) => !k.available && k.hint) ?? null
  const toolbar = (
    <>
      {readOnly ? (
        <Spec>READ ONLY</Spec>
      ) : (
        <>
          {kernel ? (
            <>
              <SpecStatus tone={KERNEL_STATUS[live.status].tone}>
                {KERNEL_STATUS[live.status].word}
              </SpecStatus>
              <ToolButton
                label="Run the selected cell (⇧ENTER)"
                onClick={() => runCells([at])}
                disabled={selectedType !== 'code'}
              >
                RUN
              </ToolButton>
              <ToolButton label="Run every cell" onClick={runAll} disabled={stats.code === 0}>
                RUN ALL
              </ToolButton>
              <ToolButton
                label="Interrupt the kernel (I I)"
                onClick={kernel.interrupt}
                disabled={live.status !== 'busy' && live.runs.size === 0}
              >
                INTERRUPT
              </ToolButton>
              {live.status === 'off' ? (
                <ToolButton label="Start the kernel" onClick={restart} disabled={live.choice === null}>
                  START
                </ToolButton>
              ) : (
                <ToolButton
                  label={
                    armed ? 'Restart the kernel now: its variables are lost' : 'Restart the kernel (0 0)'
                  }
                  onClick={() => (armed || live.status === 'dead' ? restart() : setArmed(true))}
                  disabled={live.status === 'starting' || live.status === 'restarting'}
                >
                  {armed ? 'CONFIRM RESTART' : 'RESTART'}
                </ToolButton>
              )}
            </>
          ) : null}
          <ToolButton label="Add a code cell below" onClick={() => insert(count === 0 ? 0 : at + 1, 'code')}>
            + CODE
          </ToolButton>
          <ToolButton
            label="Add a Markdown cell below"
            onClick={() => insert(count === 0 ? 0 : at + 1, 'markdown')}
          >
            + MARKDOWN
          </ToolButton>
          <ToolButton
            label="Clear every output"
            onClick={() => clear(null)}
            disabled={stats.run === 0 && !notebook.cells.some((c) => viewOf(c).outputs.length > 0)}
          >
            CLEAR OUTPUTS
          </ToolButton>
          <ToolButton label="Undo (Z)" onClick={() => step('undo')} disabled={past.current.length === 0}>
            UNDO
          </ToolButton>
        </>
      )}
      <Toggle pressed={outline} onChange={setOutline} title="Show the kernel, the cells and the outline">
        OUTLINE
      </Toggle>
    </>
  )

  const aside = outline ? (
    <>
      <section className="flex flex-col gap-2">
        <Eyebrow as="h4">Kernel</Eyebrow>
        {kernel ? (
          <>
            {live.kernels === null ? (
              <p className="m-0 text-body-sm text-ink-muted">Looking for kernels…</p>
            ) : live.kernels.length === 0 ? (
              <p className="m-0 text-body-sm text-ink-muted">
                No Jupyter kernel was found. Install ipykernel in the project's environment or in your Python
                (pip install ipykernel), then look again.
              </p>
            ) : (
              <Select
                size="sm"
                aria-label="Kernel"
                value={live.choice ?? ''}
                onChange={(e) => kernel.choose(e.target.value)}
              >
                {live.choice === null ? (
                  <option value="" disabled>
                    Choose a kernel
                  </option>
                ) : null}
                {live.kernels.map((k) => (
                  <option key={k.id} value={k.id} disabled={!k.available}>
                    {k.label}
                    {k.source === 'installed' ? ' · installed kernel' : ''}
                    {k.available ? '' : ' · not ready'}
                  </option>
                ))}
              </Select>
            )}
            <SpecStatus tone={KERNEL_STATUS[live.status].tone}>{KERNEL_STATUS[live.status].word}</SpecStatus>
            {chosen ? (
              <span className="break-all font-mono text-spec text-ink-muted" title="Where this kernel is">
                {chosen.detail}
              </span>
            ) : null}
            {live.info ? (
              <span className="text-body-sm text-ink-muted">
                Running {live.info.language.charAt(0).toUpperCase() + live.info.language.slice(1)}
                {live.info.version ? ` ${live.info.version}` : ''}, in the notebook's folder.
              </span>
            ) : null}
            {live.error ? (
              <p role="alert" className="m-0 break-words text-body-sm text-danger">
                {live.error}
              </p>
            ) : null}
            {unready ? <p className="m-0 text-body-sm text-ink-muted">{unready.hint}</p> : null}
            <div className="-ml-2 flex flex-wrap items-center gap-x-1">
              {live.status === 'off' ? (
                <ToolButton label="Start the chosen kernel" onClick={restart} disabled={live.choice === null}>
                  START
                </ToolButton>
              ) : (
                <>
                  <ToolButton label="Shut the kernel down" onClick={kernel.shutdown}>
                    SHUT DOWN
                  </ToolButton>
                  <ToolButton
                    label="Restart the kernel and run every cell"
                    onClick={restartAndRunAll}
                    disabled={live.status === 'starting' || live.status === 'restarting' || stats.code === 0}
                  >
                    RESTART AND RUN ALL
                  </ToolButton>
                </>
              )}
              <ToolButton label="Look for kernels again" onClick={kernel.refresh} disabled={live.looking}>
                {live.looking ? 'LOOKING…' : 'REFRESH'}
              </ToolButton>
            </div>
          </>
        ) : (
          <Data>{notebook.kernel.displayName ?? notebook.kernel.name ?? 'Not recorded'}</Data>
        )}
        <span className="text-body-sm text-ink-muted">
          {kernel
            ? `Saved with ${notebook.kernel.displayName ?? notebook.kernel.name ?? 'no kernel recorded'} · `
            : ''}
          {languageLabel}
          {notebook.language.version ? ` ${notebook.language.version}` : ''} · nbformat {notebook.nbformat}.
          {notebook.minor}
        </span>
      </section>
      <section className="flex flex-col gap-2">
        <Eyebrow as="h4">Cells</Eyebrow>
        <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-body-sm">
          <dt className="text-ink-muted">Code</dt>
          <dd className="m-0 text-right font-mono text-data">{stats.code}</dd>
          <dt className="text-ink-muted">Markdown</dt>
          <dd className="m-0 text-right font-mono text-data">{stats.markdown}</dd>
          {stats.raw > 0 ? (
            <>
              <dt className="text-ink-muted">Raw</dt>
              <dd className="m-0 text-right font-mono text-data">{stats.raw}</dd>
            </>
          ) : null}
          <dt className="text-ink-muted">Run</dt>
          <dd className="m-0 text-right font-mono text-data">
            {stats.run}/{stats.code}
          </dd>
        </dl>
        <div className="flex flex-col items-start gap-1">
          {stats.run === 0 ? (
            <SpecStatus tone="idle">NOT RUN</SpecStatus>
          ) : stats.outOfOrder ? (
            <SpecStatus tone="needsYou">RUN OUT OF ORDER</SpecStatus>
          ) : (
            <SpecStatus tone="success">RUN IN ORDER</SpecStatus>
          )}
          {stats.errors.length > 0 ? (
            <button
              type="button"
              onClick={() => jumpTo(stats.errors[0] as string)}
              className="m-0 cursor-pointer border-0 bg-transparent p-0"
              title="Go to the first cell with an error"
            >
              <SpecStatus tone="danger">
                {stats.errors.length === 1 ? '1 ERROR' : `${stats.errors.length} ERRORS`}
              </SpecStatus>
            </button>
          ) : null}
        </div>
      </section>
      <nav aria-label="Notebook outline" className="flex flex-col gap-2">
        <Eyebrow as="h4">Outline</Eyebrow>
        {outlineItems.length === 0 ? (
          <p className="m-0 text-body-sm text-ink-muted">No headings in the Markdown cells.</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {outlineItems.map((h) => (
              <li key={h.id} style={{ paddingLeft: `${(h.level - 1) * 12}px` }}>
                <button
                  type="button"
                  onClick={() => jumpTo(h.key)}
                  className={cx(
                    'w-full cursor-pointer truncate rounded-sm border-0 bg-transparent px-1 py-0.5 text-left text-body-sm hover:bg-surface-raised',
                    notebook.cells[at]?.key === h.key ? 'text-ink' : 'text-ink-muted',
                  )}
                  title={h.text}
                >
                  {h.text}
                </button>
              </li>
            ))}
          </ul>
        )}
      </nav>
      <p className="m-0 text-body-sm text-ink-muted">
        {kernel
          ? "Cells run on this machine, as you. What they give is saved in the notebook; scripts and widgets in an output never run here, and input() isn't answered."
          : 'Outputs show as the notebook was saved. Cells run in the desktop app, on the Jupyter kernels of that machine; scripts and widgets in an output never run.'}
      </p>
      <Spec className="leading-relaxed">
        {readOnly
          ? '↑ ↓ MOVE · O HIDES OUTPUT · C COPIES'
          : kernel
            ? 'ENTER EDITS · ESC LEAVES · ⇧ENTER RUNS · ⌘ENTER RUNS IN PLACE · ⌥ENTER RUNS AND ADDS · I I INTERRUPTS · 0 0 RESTARTS · A B ADD · D D DELETES · M Y R TYPE · X C V CUT COPY PASTE · Z ⇧Z UNDO REDO · ⌥↑ ⌥↓ MOVE'
            : 'ENTER EDITS · ESC LEAVES · ⇧ENTER NEXT · A B ADD · D D DELETES · M Y R TYPE · X C V CUT COPY PASTE · Z ⇧Z UNDO REDO · ⌥↑ ⌥↓ MOVE'}
      </Spec>
    </>
  ) : undefined

  return (
    <PreviewFrame
      label={`NOTEBOOK · ${language.toUpperCase()}`}
      toolbar={toolbar}
      aside={aside}
      asideLabel="Notebook"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: command mode reads Jupyter's keys from here */}
      <div
        ref={container}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: command mode needs the focus to read its keys
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="min-h-0 grow overflow-auto bg-surface outline-none"
      >
        <div className="mx-auto box-border w-full max-w-[1040px] px-4 py-6">
          <ol aria-label="Cells" className="m-0 flex list-none flex-col gap-2 p-0">
            {notebook.cells.map((cell, index) => (
              <CellRow
                key={cell.key}
                cell={cell}
                index={index}
                selected={index === at}
                editing={editing && index === at}
                outputHidden={hidden.has(cell.key)}
                extension={extension}
                readOnly={readOnly}
                pictures={pictures}
                actions={stable}
                runnable={kernel !== null}
                run={live.runs.get(cell.key) ?? null}
              />
            ))}
          </ol>
          {readOnly ? null : (
            <div className="mt-2 flex items-center gap-2 pl-16">
              <ToolButton label="Add a code cell at the end" onClick={() => insert(count, 'code')}>
                + CODE
              </ToolButton>
              <ToolButton label="Add a Markdown cell at the end" onClick={() => insert(count, 'markdown')}>
                + MARKDOWN
              </ToolButton>
            </div>
          )}
          {count === 0 ? <p className="m-0 pl-16 text-ink-muted">This notebook has no cells.</p> : null}
        </div>
      </div>
    </PreviewFrame>
  )
}

/** How an edit ends: ESC; ⇧ENTER (run, on to the next cell); ⌘ENTER (run, stay); ⌥ENTER (run, new cell below). */
type LeaveHow = 'stay' | 'next' | 'run' | 'below'

interface CellActions {
  select(index: number): void
  edit(index: number): void
  change(key: string, source: string): void
  leave(index: number, how: LeaveHow): void
  toggleOutput(key: string): void
  retype(index: number, type: CellType): void
  move(index: number, by: number): void
  remove(index: number): void
  clear(index: number): void
  run(index: number): void
}

const TYPE_LABEL: Record<CellType, string> = { code: 'Code', markdown: 'Markdown', raw: 'Raw' }

const CellRow = memo(function CellRow({
  cell,
  index,
  selected,
  editing,
  outputHidden,
  extension,
  readOnly,
  pictures,
  actions,
  runnable,
  run,
}: {
  cell: Cell
  index: number
  selected: boolean
  editing: boolean
  outputHidden: boolean
  extension: string
  readOnly: boolean
  pictures: Pictures
  actions: CellActions
  /** There is a kernel to run code cells on. */
  runnable: boolean
  /** The cell is waiting for the kernel, or running on it. */
  run: 'queued' | 'running' | null
}) {
  const view = viewOf(cell)
  const cellPictures = useMemo(() => {
    const names = Object.keys(view.attachments)
    if (names.length === 0) return pictures
    const out: Record<string, string | null | undefined> = { ...pictures }
    for (const name of names) out[`attachment:${name}`] = attachmentUrl(view.attachments[name] as MimeBundle)
    return out
  }, [pictures, view.attachments])
  const prompt = view.type === 'code' ? (run ? '[*]:' : `[${view.executionCount ?? ' '}]:`) : ''
  const hasOutputs = view.type === 'code' && view.outputs.length > 0

  let input: ReactNode
  if (editing) {
    input = (
      <CellEditor
        source={view.source}
        extension={view.type === 'code' ? extension : view.type === 'markdown' ? 'md' : 'txt'}
        wrap={view.type !== 'code'}
        label={`Cell ${index + 1} (${TYPE_LABEL[view.type]})`}
        onChange={(source) => actions.change(cell.key, source)}
        onExit={(how) => actions.leave(index, how)}
      />
    )
  } else if (view.type === 'markdown') {
    input = view.source.trim() ? (
      // biome-ignore lint/a11y/noStaticElementInteractions: double-click edits, as in Jupyter; ENTER does too
      <div
        className="astra-md min-w-0 break-words px-3 py-1 text-body text-ink"
        onDoubleClick={() => actions.edit(index)}
      >
        <MarkdownBody source={view.source} pictures={cellPictures} />
      </div>
    ) : (
      <p className="m-0 px-3 py-2 text-body-sm text-ink-muted" onDoubleClick={() => actions.edit(index)}>
        Empty Markdown cell. {readOnly ? '' : 'Double-click or press ENTER to write in it.'}
      </p>
    )
  } else {
    input = (
      <CodeBlock
        source={view.source}
        extension={view.type === 'code' ? extension : 'txt'}
        raw={view.type === 'raw'}
        onClick={readOnly ? undefined : () => actions.edit(index)}
      />
    )
  }

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the list's own keys move and act on the selection
    <li
      data-cell={index}
      aria-label={`Cell ${index + 1}, ${TYPE_LABEL[view.type]}${run ? `, ${run}` : view.executionCount !== null ? `, run ${view.executionCount}` : ''}`}
      aria-current={selected || undefined}
      onClick={() => actions.select(index)}
      className={cx(
        'relative grid grid-cols-[4rem_minmax(0,1fr)] gap-y-1 border-l-2 py-3 pr-3',
        selected
          ? editing
            ? 'border-signal bg-surface-alt'
            : 'border-line-strong bg-surface-alt'
          : 'border-transparent',
      )}
    >
      <div className="pt-2 pr-2 text-right font-mono text-code text-ink-muted select-none" aria-hidden="true">
        {prompt}
      </div>
      <div className="min-w-0">{input}</div>
      {selected && !readOnly ? (
        // Rendered after the cell so it paints above it, at the top right.
        // biome-ignore lint/a11y/noStaticElementInteractions: stops a click on the toolbar from reselecting
        <div
          className="absolute -top-3.5 right-3 z-10 flex h-7 items-center gap-0.5 rounded-sm border border-line bg-surface-raised px-0.5"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {runnable && view.type === 'code' ? (
            <ToolButton
              label={`Run cell ${index + 1}`}
              onClick={() => actions.run(index)}
              disabled={run !== null}
            >
              {run === 'running' ? 'RUNNING' : run === 'queued' ? 'QUEUED' : 'RUN'}
            </ToolButton>
          ) : null}
          <Select
            size="sm"
            aria-label="Cell type"
            value={view.type}
            onChange={(e) => actions.retype(index, e.target.value as CellType)}
            className="h-6 w-auto py-0"
          >
            <option value="code">Code</option>
            <option value="markdown">Markdown</option>
            <option value="raw">Raw</option>
          </Select>
          <IconButton label="Move cell up (⌥↑)" onClick={() => actions.move(index, -1)}>
            <ArrowUpIcon size={14} />
          </IconButton>
          <IconButton label="Move cell down (⌥↓)" onClick={() => actions.move(index, 1)}>
            <ArrowUpIcon size={14} className="rotate-180" />
          </IconButton>
          {hasOutputs ? (
            <ToolButton label="Clear this cell's output" onClick={() => actions.clear(index)}>
              CLEAR
            </ToolButton>
          ) : null}
          <IconButton label="Delete cell (D D)" onClick={() => actions.remove(index)}>
            <CloseIcon size={14} />
          </IconButton>
        </div>
      ) : null}
      {hasOutputs ? (
        outputHidden ? (
          <>
            <span />
            <button
              type="button"
              onClick={() => actions.toggleOutput(cell.key)}
              className="cursor-pointer justify-self-start border-0 bg-transparent px-3 py-1 text-left"
              aria-label={`Show the output of cell ${index + 1}`}
            >
              <Spec>
                OUTPUT HIDDEN · {view.outputs.length === 1 ? '1 ITEM' : `${view.outputs.length} ITEMS`} · SHOW
              </Spec>
            </button>
          </>
        ) : (
          view.outputs.map((output, i) => (
            <OutputRow
              // biome-ignore lint/suspicious/noArrayIndexKey: outputs have no identity of their own
              key={i}
              output={output}
              onToggle={() => actions.toggleOutput(cell.key)}
            />
          ))
        )
      ) : null}
    </li>
  )
})

/** A picture a Markdown cell embeds, as a `data:` URL. */
function attachmentUrl(bundle: MimeBundle): string | null {
  for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    const value = joinText(bundle[mime])
    if (value) return `data:${mime};base64,${value.replace(/\s/g, '')}`
  }
  const svg = joinText(bundle['image/svg+xml'])
  return svg ? svgUrl(svg) : null
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex size-6 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-surface-alt hover:text-ink"
    >
      {children}
    </button>
  )
}

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

/** Code shown, not edited: highlighted for the kernel's language. A click starts editing it. */
const CodeBlock = memo(function CodeBlock({
  source,
  extension,
  raw,
  onClick,
}: {
  source: string
  extension: string
  raw: boolean
  onClick?: () => void
}) {
  const lines = useMemo(() => highlightLines(source, extension), [source, extension])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: ENTER on the selected cell edits it
    <pre
      onClick={
        onClick
          ? (e) => {
              // The click edits the cell; the row's own click would select it and stop the editing.
              e.stopPropagation()
              onClick()
            }
          : undefined
      }
      className={cx(
        'm-0 min-h-9 overflow-x-auto rounded-sm border border-line bg-surface-sunken px-3 py-2 font-mono text-code',
        raw ? 'text-ink-muted' : 'text-ink',
        onClick && 'cursor-text',
      )}
    >
      <code>
        {source === '' ? (
          <span className="text-ink-muted">{raw ? 'Empty raw cell' : 'Empty code cell'}</span>
        ) : (
          lines.map((tokens, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines of one piece of code
            <span key={i}>
              {tokens.map((t, j) =>
                t.className ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: runs of one line
                  <span key={j} className={t.className}>
                    {t.text}
                  </span>
                ) : (
                  t.text
                ),
              )}
              {i < lines.length - 1 ? '\n' : null}
            </span>
          ))
        )}
      </code>
    </pre>
  )
})

const cellTheme = EditorView.theme({
  '&': { height: 'auto', border: '1px solid var(--signal)', borderRadius: '2px' },
  '.cm-content': { padding: '8px 0' },
  '&.cm-editor .cm-line': { padding: '0 12px' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
})

/** One cell's source in CodeMirror, while it is being edited. Its text goes up on every change. */
function CellEditor({
  source,
  extension,
  wrap,
  label,
  onChange,
  onExit,
}: {
  source: string
  extension: string
  wrap: boolean
  label: string
  onChange: (source: string) => void
  onExit: (how: LeaveHow) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef({ onChange, onExit })
  callbacks.current = { onChange, onExit }

  // biome-ignore lint/correctness/useExhaustiveDependencies: one view per editing session; its text then comes from the view
  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const name = `cell.${extension}`
    const exit = (how: LeaveHow) => {
      callbacks.current.onExit(how)
      return true
    }
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: source,
        extensions: [
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          syntaxHighlighting(astraHighlight, { fallback: true }),
          EditorState.tabSize.of(4),
          keymap.of([
            { key: 'Escape', run: () => exit('stay') },
            { key: 'Shift-Enter', run: () => exit('next') },
            { key: 'Mod-Enter', run: () => exit('run') },
            { key: 'Alt-Enter', run: () => exit('below') },
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          languageFor(name).extension(name),
          wrap ? EditorView.lineWrapping : [],
          astraTheme,
          cellTheme,
          EditorView.contentAttributes.of({ 'aria-label': label }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) callbacks.current.onChange(u.state.doc.toString())
          }),
        ],
      }),
    })
    view.dispatch({ selection: { anchor: view.state.doc.length } })
    view.focus()
    return () => view.destroy()
  }, [])

  return <div ref={host} className="min-w-0" />
}

// ── Outputs ────────────────────────────────────────────────────────────────

/** Text with carriage returns applied the way a terminal shows it (progress bars redraw one line). */
export function terminalText(text: string): string {
  if (!text.includes('\r')) return text
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r')
      let out = ''
      for (const part of parts) out = part + out.slice(part.length)
      return out
    })
    .join('\n')
}

function Ansi({ text }: { text: string }) {
  const runs = useMemo(() => parseAnsi(text), [text])
  return (
    <>
      {runs.map((r, i) =>
        r.className ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: runs of one output
          <span key={i} className={r.className}>
            {r.text}
          </span>
        ) : (
          r.text
        ),
      )}
    </>
  )
}

const textOutputClass =
  'm-0 max-h-[32rem] overflow-auto whitespace-pre-wrap break-words px-3 py-1 font-mono text-code text-ink'

const OutputRow = memo(function OutputRow({ output, onToggle }: { output: Output; onToggle: () => void }) {
  const prompt =
    output.type === 'execute_result' && output.executionCount !== null ? `[${output.executionCount}]:` : ''
  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          onToggle()
        }}
        title="Hide this output (O)"
        className="cursor-pointer self-stretch border-0 bg-transparent pt-1 pr-2 text-right align-top font-mono text-code text-ink-muted hover:bg-surface-raised"
      >
        <span className="sr-only">Hide output</span>
        <span aria-hidden="true">{prompt}</span>
      </button>
      <div className="min-w-0">
        <OutputBody output={output} />
      </div>
    </>
  )
})

function OutputBody({ output }: { output: Output }) {
  switch (output.type) {
    case 'stream':
      return (
        <pre className={cx(textOutputClass, output.name === 'stderr' && 'bg-warning-soft')}>
          <Ansi text={terminalText(output.text)} />
        </pre>
      )
    case 'error':
      return (
        <pre
          className={cx(textOutputClass, 'bg-danger-soft')}
          role="note"
          aria-label={`Error: ${output.ename}`}
        >
          {output.traceback.length > 0 ? (
            <Ansi text={output.traceback.join('\n')} />
          ) : (
            <>
              <span className="font-semibold text-danger">{output.ename}</span>: {output.evalue}
            </>
          )}
        </pre>
      )
    case 'display_data':
    case 'execute_result':
      return <MimeOutput data={output.data} metadata={output.metadata} />
    default:
      return <Spec className="px-3">OUTPUT OF TYPE {output.outputType.toUpperCase()} · NOT SHOWN</Spec>
  }
}

function MimeOutput({ data, metadata }: { data: MimeBundle; metadata: Readonly<Record<string, unknown>> }) {
  const choice = useMemo(() => chooseMime(data), [data])
  if (!choice) return <Spec className="px-3">EMPTY OUTPUT</Spec>
  const note = choice.interactive ? (
    <Spec className="block px-3 py-1">INTERACTIVE OUTPUT · OPEN IN JUPYTER TO USE IT</Spec>
  ) : null
  const plain = joinText(data['text/plain'])
  let body: ReactNode
  switch (choice.mime) {
    case 'text/html':
      body = <HtmlOutput html={joinText(choice.value)} />
      break
    case 'image/svg+xml':
      body = <ImageOutput src={svgUrl(joinText(choice.value))} alt={plain} size={metadata[choice.mime]} />
      break
    case 'image/png':
    case 'image/jpeg':
    case 'image/gif':
    case 'image/webp':
      body = (
        <ImageOutput
          src={`data:${choice.mime};base64,${joinText(choice.value).replace(/\s/g, '')}`}
          alt={plain}
          size={metadata[choice.mime]}
        />
      )
      break
    case 'text/markdown':
      body = (
        <div className="astra-md px-3 py-1 text-body text-ink">
          <MarkdownBody source={joinText(choice.value)} pictures={NO_PICTURES} />
        </div>
      )
      break
    case 'text/latex': {
      const tex = joinText(choice.value).trim()
      body = (
        <div className="astra-md px-3 py-1 text-body text-ink">
          <MarkdownBody source={/^\$/.test(tex) ? tex : `$$\n${tex}\n$$`} pictures={NO_PICTURES} />
        </div>
      )
      break
    }
    case 'application/json':
      body = <pre className={textOutputClass}>{JSON.stringify(choice.value, null, 2)}</pre>
      break
    default:
      body =
        choice.interactive && !plain ? null : (
          <pre className={textOutputClass}>
            <Ansi text={plain || joinText(choice.value)} />
          </pre>
        )
  }
  return (
    <>
      {note}
      {body}
    </>
  )
}

function ImageOutput({ src, alt, size }: { src: string; alt: string; size: unknown }) {
  const s = typeof size === 'object' && size !== null ? (size as Record<string, unknown>) : {}
  const width = typeof s.width === 'number' ? s.width : undefined
  const height = typeof s.height === 'number' ? s.height : undefined
  return (
    <div className="overflow-x-auto px-3 py-1">
      <img src={src} alt={alt || 'Output'} width={width} height={height} className="h-auto max-w-full" />
    </div>
  )
}

const imageOnly = (src: string) => (/^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(src) ? src : null)

function HtmlOutput({ html }: { html: string }) {
  const nodes = useMemo(() => {
    try {
      return sanitizeHtml(html, {
        image: imageOnly,
        link: (href) => {
          const external = externalHref(href)
          return external ? { href: external } : null
        },
      })
    } catch {
      return null
    }
  }, [html])
  if (!nodes) return <pre className={textOutputClass}>{html}</pre>
  return (
    <div className="overflow-x-auto px-3 py-1 text-body-sm text-ink">
      <Rich nodes={nodes} />
    </div>
  )
}
