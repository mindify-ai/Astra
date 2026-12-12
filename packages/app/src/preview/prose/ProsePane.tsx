import type { FilesHost, LatexBuild, LatexDiagnostic, LatexEngine, LatexHost } from '@astra/client'
import { cx, Data, Eyebrow, Select, Spec, SpecStatus } from '@astra/ui'
import {
  lazy,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { PreviewError, PreviewFrame, Toggle, ToolButton } from '../frame'
import { latexToHtml, printHtml } from './exportHtml'
import { followLink, LatexDocument } from './LatexDocument'
import { type Block, type Inline, parseLatex, type TexDoc, texRoot } from './latex'
import { MarkdownDocument } from './MarkdownDocument'
import { markdownPictures } from './markdown'
import { markdownToHtml } from './markdownHtml'
import { mathError } from './math'
import { loadMathStyles } from './mathStyles'
import { baseName, folderOf, resolvePath, useLatexSources, usePictures, withoutExtension } from './project'

const CompiledPdf = lazy(() => import('./CompiledPdf'))

/** A file the pane made for the person to keep: where it would go in the repository, and what is in it. */
export interface ProseExport {
  path: string
  data: string | Uint8Array
  type: string
}

export type ExportResult =
  /** Written to the repository at `where`, or handed to the browser as a download. */
  | { status: 'saved'; where: string; downloaded: boolean }
  /** A file is already there: ask before replacing it. */
  | { status: 'exists' }
  | { status: 'failed'; error: string }

export interface ProsePaneProps {
  kind: 'markdown' | 'latex'
  path: string
  /** The file as it is in the editor, saved or not. */
  text: string
  dirty: boolean
  files: FilesHost
  root: string
  /** A TeX engine on this machine, where there is one to ask (the desktop app). */
  latex?: LatexHost
  /** Moves each time a file is saved: included files and pictures are read again, and AUTO compiles. */
  epoch: number
  /** The line the editor's cursor is on; the preview keeps that part of the document in view. */
  line: number
  /** Show a line in the editor; `file` is another file in the repository, or null for this one. */
  onJump: (line: number, file: string | null) => void
  /** Saves the file; resolves false when it couldn't be. */
  onSave: () => Promise<boolean>
  onExport: (file: ProseExport, replace: boolean) => Promise<ExportResult>
  onOpen: (path: string) => void
  /** What the document defines, for the editor's completion. */
  onHints?: (hints: { labels: string[]; citeKeys: string[] }) => void
}

const readPref = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function usePref<T extends string>(key: string, initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => (readPref(key) as T | null) ?? initial)
  const set = useCallback(
    (next: T) => {
      setValue(next)
      try {
        localStorage.setItem(key, next)
      } catch {
        // Private windows and blocked storage: the choice just isn't remembered.
      }
    },
    [key],
  )
  return [value, set]
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

interface Problem {
  severity: 'error' | 'warning'
  message: string
  file: string | null
  line: number | null
}

// ── Keeping the editor and the page together ───────────────────────────────

/** Keeps the block the editor's cursor is in on screen, and sends a double-click back to its source line. */
function useSourceSync(
  scroller: RefObject<HTMLDivElement | null>,
  line: number,
  onJump: (line: number, file: string | null) => void,
) {
  useEffect(() => {
    const el = scroller.current
    if (!el || typeof el.scrollTo !== 'function') return
    let best: HTMLElement | null = null
    let bestLine = 0
    for (const block of el.querySelectorAll<HTMLElement>('[data-line]')) {
      const at = Number(block.dataset.line)
      if (at <= line && at >= bestLine) {
        best = block
        bestLine = at
      }
    }
    if (!best) return
    const frame = el.getBoundingClientRect()
    const box = best.getBoundingClientRect()
    if (frame.height === 0) return
    const inView = box.top >= frame.top && box.bottom <= frame.bottom
    const fills = box.top <= frame.top && box.bottom >= frame.bottom
    if (inView || fills) return
    el.scrollTo({ top: Math.max(0, el.scrollTop + box.top - frame.top - frame.height * 0.25) })
  }, [line, scroller])

  return useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const block = (event.target as HTMLElement).closest?.<HTMLElement>('[data-line]')
      const at = Number(block?.dataset.line)
      if (Number.isFinite(at) && at > 0) onJump(at, null)
    },
    [onJump],
  )
}

/** The page: scrolls on its own, follows links inside the document, and finds its way back to the source. */
function Page({
  label,
  line,
  onJump,
  children,
}: {
  label: string
  line: number
  onJump: (line: number, file: string | null) => void
  children: ReactNode
}) {
  const scroller = useRef<HTMLDivElement | null>(null)
  const toSource = useSourceSync(scroller, line, onJump)
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: links inside are real links; this only redirects them
    <div
      ref={scroller}
      role="document"
      aria-label={label}
      onClick={followLink}
      onDoubleClick={toSource}
      className="min-h-0 grow overflow-auto bg-surface"
    >
      {children}
    </div>
  )
}

// ── Problems ───────────────────────────────────────────────────────────────

const countOf = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 'S'}`

function Problems({
  problems,
  log,
  onJump,
}: {
  problems: readonly Problem[]
  /** The engine's own log, behind a LOG toggle. */
  log?: string | null
  onJump: (line: number, file: string | null) => void
}) {
  const [open, setOpen] = useState(true)
  const [showLog, setShowLog] = useState(false)
  const errors = problems.filter((p) => p.severity === 'error').length
  const warnings = problems.length - errors
  if (problems.length === 0 && !log) return null
  return (
    <section
      aria-label="Problems"
      className="flex max-h-[40%] shrink-0 flex-col border-t border-line bg-surface-alt"
    >
      <div className="flex min-h-8 shrink-0 items-center gap-4 px-4">
        <Eyebrow as="h4">Problems</Eyebrow>
        {problems.length === 0 ? (
          <SpecStatus tone="success">NONE</SpecStatus>
        ) : (
          <>
            {errors > 0 ? <SpecStatus tone="danger">{countOf(errors, 'ERROR')}</SpecStatus> : null}
            {warnings > 0 ? <SpecStatus tone="needsYou">{countOf(warnings, 'WARNING')}</SpecStatus> : null}
          </>
        )}
        <span className="grow" />
        {log ? (
          <Toggle
            pressed={showLog && open}
            onChange={(on) => {
              setShowLog(on)
              if (on) setOpen(true)
            }}
          >
            LOG
          </Toggle>
        ) : null}
        <Toggle pressed={open} onChange={setOpen}>
          {open ? 'HIDE' : 'SHOW'}
        </Toggle>
      </div>
      {open && showLog && log ? (
        <section
          aria-label="Engine log"
          className="min-h-0 overflow-auto border-t border-line bg-surface-sunken px-4 py-2"
        >
          <pre className="m-0 font-mono text-code text-ink-muted">{log}</pre>
        </section>
      ) : open && problems.length > 0 ? (
        <ul className="m-0 min-h-0 list-none overflow-auto border-t border-line p-0">
          {problems.map((p, i) => {
            const where = p.line === null ? p.file : `${p.file ? `${p.file}:` : 'LINE '}${p.line}`
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: problems have no identity beyond their place
              <li key={i} className="border-b border-line last:border-b-0">
                <button
                  type="button"
                  disabled={p.line === null}
                  onClick={() => p.line !== null && onJump(p.line, p.file)}
                  className="flex w-full items-baseline gap-3 border-0 bg-transparent px-4 py-1.5 text-left text-body-sm text-ink enabled:cursor-pointer enabled:hover:bg-surface-raised"
                >
                  <span className="w-20 shrink-0">
                    <SpecStatus tone={p.severity === 'error' ? 'danger' : 'needsYou'}>
                      {p.severity}
                    </SpecStatus>
                  </span>
                  <span className="min-w-0 grow break-words">{p.message}</span>
                  {where ? <Data className="shrink-0 text-ink-muted">{where}</Data> : null}
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}

// ── Exporting ──────────────────────────────────────────────────────────────

type Note =
  | { kind: 'saved'; where: string; downloaded: boolean }
  | { kind: 'confirm'; file: ProseExport }
  | { kind: 'failed'; error: string }

/** Runs an export, asks before replacing a file, and says where the result went. */
function useExports(onExport: ProsePaneProps['onExport'], onOpen: (path: string) => void) {
  const [note, setNote] = useState<Note | null>(null)
  const [busy, setBusy] = useState(false)

  const send = useCallback(
    async (make: () => ProseExport | Promise<ProseExport>, replace = false) => {
      setBusy(true)
      try {
        const file = await make()
        const result = await onExport(file, replace)
        if (result.status === 'saved') setNote({ kind: 'saved', ...result })
        else if (result.status === 'exists') setNote({ kind: 'confirm', file })
        else setNote({ kind: 'failed', error: result.error })
      } catch (err) {
        setNote({ kind: 'failed', error: message(err) })
      } finally {
        setBusy(false)
      }
    },
    [onExport],
  )

  const print = useCallback(async (make: () => Promise<string>) => {
    setBusy(true)
    try {
      await printHtml(await make())
      setNote(null)
    } catch (err) {
      setNote({ kind: 'failed', error: message(err) })
    } finally {
      setBusy(false)
    }
  }, [])

  const strip = note ? (
    <div
      role={note.kind === 'failed' ? 'alert' : 'status'}
      className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-alt px-4 py-1"
    >
      {note.kind === 'saved' ? (
        <>
          <SpecStatus tone="success">{note.downloaded ? 'DOWNLOADED' : 'EXPORTED'}</SpecStatus>
          <Data className="min-w-0 truncate text-ink-muted">{note.where}</Data>
          <span className="grow" />
          {note.downloaded ? null : <ToolButton onClick={() => onOpen(note.where)}>OPEN</ToolButton>}
        </>
      ) : note.kind === 'confirm' ? (
        <>
          <SpecStatus tone="needsYou">ALREADY THERE</SpecStatus>
          <Data className="min-w-0 truncate text-ink-muted">{note.file.path}</Data>
          <span className="grow" />
          <ToolButton onClick={() => void send(() => note.file, true)}>REPLACE</ToolButton>
        </>
      ) : (
        <>
          <SpecStatus tone="danger">EXPORT FAILED</SpecStatus>
          <span className="min-w-0 grow text-body-sm text-ink-muted">{note.error}</span>
        </>
      )}
      <ToolButton label="Dismiss" onClick={() => setNote(null)}>
        ×
      </ToolButton>
    </div>
  ) : null

  return { send, print, busy, strip }
}

const exportPath = (source: string, extension: string) => {
  const dir = folderOf(source)
  const name = `${withoutExtension(baseName(source))}.${extension}`
  return dir ? `${dir}/${name}` : name
}

// ── Markdown ───────────────────────────────────────────────────────────────

function MarkdownPane({ path, text, files, root, epoch, line, onJump, onExport, onOpen }: ProsePaneProps) {
  const source = useDeferredValue(text)
  const names = useMemo(() => markdownPictures(source), [source])
  const pictures = usePictures(files, root, path, names, NO_FOLDERS, epoch)
  const exports = useExports(onExport, onOpen)
  const title = withoutExtension(baseName(path))
  const page = async () => markdownToHtml(text, { title, pictures, math: await loadMathStyles() })
  return (
    <PreviewFrame
      label={`${baseName(path)} · MARKDOWN`}
      toolbar={
        <ExportButtons busy={exports.busy}>
          <ToolButton
            disabled={exports.busy}
            onClick={() =>
              void exports.send(async () => ({
                path: exportPath(path, 'html'),
                data: await page(),
                type: 'text/html',
              }))
            }
          >
            HTML
          </ToolButton>
          <PrintButton disabled={exports.busy} onClick={() => void exports.print(page)} />
        </ExportButtons>
      }
    >
      {exports.strip}
      <Page label={`${baseName(path)}, rendered`} line={line} onJump={onJump}>
        <MarkdownDocument source={source} pictures={pictures} />
      </Page>
    </PreviewFrame>
  )
}

const NO_FOLDERS: readonly string[] = []

function ExportButtons({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <fieldset aria-busy={busy} className="m-0 flex items-center gap-1 border-0 p-0">
      <legend className="sr-only">Export</legend>
      <Spec aria-hidden="true">EXPORT</Spec>
      {children}
    </fieldset>
  )
}

function PrintButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <span title="Opens the print dialog, which can also save a PDF">
      <ToolButton disabled={disabled} onClick={onClick}>
        PRINT
      </ToolButton>
    </span>
  )
}

// ── LaTeX ──────────────────────────────────────────────────────────────────

const TODAY = () => new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })

/** Formulas KaTeX can't typeset, as problems on the line of the block they are in. */
function mathProblems(doc: TexDoc): Problem[] {
  const out: Problem[] = []
  const seen = new Set<string>()
  const macrosKey = JSON.stringify(doc.macros)
  const check = (tex: string, display: boolean, line: number | null) => {
    if (out.length >= 50) return
    const error = mathError(tex, display, doc.macros, macrosKey)
    const key = `${line}\n${tex}`
    if (error === null || seen.has(key)) return
    seen.add(key)
    const shown = tex.length > 60 ? `${tex.slice(0, 60).trim()}…` : tex.trim()
    out.push({ severity: 'error', message: `Math: ${error} — ${shown}`, file: null, line })
  }
  const inlines = (nodes: readonly Inline[] | null, line: number | null) => {
    for (const n of nodes ?? []) {
      if (n.type === 'math') check(n.tex, false, line)
      else if (n.type === 'styled' || n.type === 'link') inlines(n.children, line)
    }
  }
  const blocks = (list: readonly Block[]) => {
    for (const b of list) {
      switch (b.type) {
        case 'heading':
        case 'paragraph':
          inlines(b.children, b.line)
          break
        case 'math':
          check(b.tex, true, b.line)
          break
        case 'list':
          for (const item of b.items) {
            inlines(item.label, b.line)
            blocks(item.blocks)
          }
          break
        case 'float':
          inlines(b.caption, b.line)
          blocks(b.blocks)
          break
        case 'theorem':
          inlines(b.note, b.line)
          blocks(b.blocks)
          break
        case 'quote':
        case 'align':
        case 'abstract':
          blocks(b.blocks)
          break
        case 'table':
          for (const row of b.rows) for (const cell of row.cells) inlines(cell.children, b.line)
          break
        case 'bibliography':
          for (const entry of b.entries) inlines(entry.children, b.line)
          break
      }
    }
  }
  inlines(doc.title, null)
  blocks(doc.blocks)
  for (const note of doc.footnotes) inlines(note, null)
  return out
}

interface Build {
  running: boolean
  result: LatexBuild | null
  /** Why nothing could be built at all. */
  error: string | null
  /** The last PDF made, kept while a later build fails. */
  pdf: Uint8Array | null
  /** `pdf` is from before the last build, which made none. */
  stale: boolean
}

const NO_BUILD: Build = { running: false, result: null, error: null, pdf: null, stale: false }

/**
 * The last build of each document opened lately, per engine host, so coming back to a tab shows its PDF at
 * once while the engine runs again.
 */
const recentBuilds = new WeakMap<LatexHost, Map<string, Build>>()
const recall = (host: LatexHost | undefined, key: string) =>
  (host && recentBuilds.get(host)?.get(key)) ?? NO_BUILD
const remember = (host: LatexHost, key: string, build: Build) => {
  const builds = recentBuilds.get(host) ?? new Map<string, Build>()
  recentBuilds.set(host, builds)
  builds.delete(key)
  builds.set(key, { ...build, running: false })
  for (const old of builds.keys()) {
    if (builds.size <= 6) break
    builds.delete(old)
  }
}

const PROGRAMS: Record<string, string> = {
  pdflatex: 'PDFLATEX',
  xelatex: 'XELATEX',
  lualatex: 'LUALATEX',
  tectonic: 'TECTONIC',
}

function LatexPane({
  path,
  text,
  dirty,
  files,
  root,
  latex,
  epoch,
  line,
  onJump,
  onSave,
  onExport,
  onOpen,
  onHints,
}: ProsePaneProps) {
  const source = useDeferredValue(text)
  const sources = useLatexSources(files, root, path, source, epoch)
  const today = useMemo(TODAY, [])
  const parsed = useMemo((): { doc: TexDoc; error: null } | { doc: null; error: string } => {
    try {
      return { doc: parseLatex(source, { ...sources, today }), error: null }
    } catch (err) {
      return { doc: null, error: message(err) }
    }
  }, [source, sources, today])
  const doc = parsed.doc
  const pictures = usePictures(
    files,
    root,
    path,
    doc?.images ?? NO_FOLDERS,
    doc?.imageFolders ?? NO_FOLDERS,
    epoch,
  )
  const liveProblems = useMemo<Problem[]>(
    () => (doc ? [...doc.diagnostics, ...mathProblems(doc)] : []),
    [doc],
  )

  const hintsKey = doc ? `${doc.labels.join('\n')}\n\n${doc.citeKeys.join('\n')}` : ''
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the labels and keys
  useEffect(() => {
    if (doc) onHints?.({ labels: doc.labels, citeKeys: doc.citeKeys })
  }, [hintsKey, onHints])

  // ── The engine ──
  const [engines, setEngines] = useState<LatexEngine[] | null>(null)
  const [enginesError, setEnginesError] = useState<string | null>(null)
  const [asked, setAsked] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `asked` asks again
  useEffect(() => {
    if (!latex) return
    let stopped = false
    latex.engines().then(
      (found) => {
        if (stopped) return
        setEngines(found)
        setEnginesError(null)
      },
      (err: unknown) => {
        if (stopped) return
        setEngines([])
        setEnginesError(message(err))
      },
    )
    return () => {
      stopped = true
    }
  }, [latex, asked])

  const [choice, setChoice] = usePref<string>('astra.latex.engine', 'auto')
  const [auto, setAuto] = usePref<'on' | 'off'>('astra.latex.auto', 'on')
  const [view, setView] = usePref<'live' | 'pdf'>('astra.latex.view', 'live')
  const engine = engines?.some((e) => e.id === choice) ? choice : 'auto'
  const engineRef = useRef(engine)
  engineRef.current = engine

  // A part of a document names its main file on a `% !TEX root = …` line; that file is what compiles.
  const written = useMemo(() => texRoot(text), [text])
  const target = useMemo(() => {
    if (written === null) return path
    return resolvePath(folderOf(path), /\.[a-zA-Z0-9]+$/.test(written) ? written : `${written}.tex`)
  }, [written, path])
  const isPart = doc !== null && !doc.standalone && written === null
  const canCompile = !!latex && (engines?.length ?? 0) > 0 && target !== null && !isPart

  const buildKey = `${root}\n${target ?? ''}`
  const [build, setBuild] = useState<Build>(() => recall(latex, buildKey))
  const [buildFor, setBuildFor] = useState(buildKey)
  if (buildFor !== buildKey) {
    setBuildFor(buildKey)
    setBuild(recall(latex, buildKey))
  }
  const running = useRef(false)
  const again = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const compile = useCallback(async () => {
    if (!latex || target === null) return
    if (running.current) {
      // Something was saved while the engine ran: run once more when it is done.
      again.current = true
      return
    }
    running.current = true
    const key = `${root}\n${target}`
    const update = (change: (b: Build) => Build) => {
      remember(latex, key, change(recall(latex, key)))
      if (alive.current) setBuild((shown) => ({ ...change(shown), running: true }))
    }
    if (alive.current) setBuild((b) => ({ ...b, running: true }))
    try {
      do {
        again.current = false
        const chosen = engineRef.current
        try {
          const result = await latex.compile(root, target, chosen === 'auto' ? null : chosen)
          update((b) => ({
            ...b,
            result,
            error: null,
            pdf: result.pdf ?? b.pdf,
            stale: result.pdf === null && b.pdf !== null,
          }))
        } catch (err) {
          update((b) => ({ ...b, result: null, error: message(err), stale: b.pdf !== null }))
        }
      } while (again.current && alive.current)
    } finally {
      running.current = false
      if (alive.current) setBuild((b) => ({ ...b, running: false }))
    }
  }, [latex, root, target])

  // AUTO: compile when the document opens and each time something is saved.
  const seen = useRef<number | null>(null)
  useEffect(() => {
    if (!canCompile) return
    if (seen.current === epoch) return
    seen.current = epoch
    if (auto === 'on') void compile()
  }, [canCompile, epoch, auto, compile])

  const compileNow = async () => {
    if (dirty) {
      if (!(await onSave())) return
      // Saving moves `epoch`, and AUTO compiles on that.
      if (auto === 'on') return
    }
    void compile()
  }

  const exports = useExports(onExport, onOpen)
  const title = withoutExtension(baseName(path))
  const page = async () => latexToHtml(doc as TexDoc, { title, pictures, math: await loadMathStyles() })
  const [zoomSlot, setZoomSlot] = useState<HTMLSpanElement | null>(null)

  const showPdf = !!latex && view === 'pdf'
  const result = build.result
  const engineProblems = useMemo<Problem[]>(() => {
    const list: LatexDiagnostic[] = result?.diagnostics ?? []
    return list.map((d) => ({ ...d, file: d.file === target ? null : d.file }))
  }, [result, target])
  const errors = engineProblems.filter((p) => p.severity === 'error').length

  let status: ReactNode = null
  if (latex) {
    if (engines === null) status = <SpecStatus tone="idle">LOOKING FOR TEX</SpecStatus>
    else if (engines.length === 0) status = <SpecStatus tone="needsYou">NO TEX ENGINE</SpecStatus>
    else if (build.running) status = <SpecStatus tone="working">COMPILING</SpecStatus>
    else if (build.error || (result && !result.ok))
      status = <SpecStatus tone="danger">{result?.timedOut ? 'TIMED OUT' : 'COMPILE FAILED'}</SpecStatus>
    else if (result)
      status = (
        <SpecStatus tone={errors > 0 ? 'needsYou' : 'success'}>
          {errors > 0 ? `COMPILED · ${countOf(errors, 'ERROR')}` : 'COMPILED'} ·{' '}
          {(result.durationMs / 1000).toFixed(1)} S ·{' '}
          {PROGRAMS[result.program] ?? result.program.toUpperCase()}
        </SpecStatus>
      )
    else status = <SpecStatus tone="idle">NOT COMPILED</SpecStatus>
  }

  const jumpEngine = (at: number, file: string | null) => {
    // The engine names files from the repository's root; no file means the one that was compiled.
    const where = file ?? target
    onJump(at, where === path ? null : where)
  }
  const jumpLive = (at: number, file: string | null) => {
    const where = file === null ? null : resolvePath(folderOf(path), file)
    onJump(at, where)
  }

  const toolbar = (
    <>
      {latex ? (
        <fieldset className="m-0 flex items-center border-0 p-0">
          <legend className="sr-only">Show</legend>
          <Toggle pressed={!showPdf} onChange={() => setView('live')} title="Typeset as you type">
            LIVE
          </Toggle>
          <Toggle pressed={showPdf} onChange={() => setView('pdf')} title="The PDF the TeX engine made">
            PDF
          </Toggle>
        </fieldset>
      ) : null}
      <span ref={setZoomSlot} className={cx('items-center', showPdf && build.pdf ? 'flex' : 'hidden')} />
      {status ? (
        <span role="status" className="flex items-center">
          {status}
        </span>
      ) : null}
      {latex ? (
        <span className="flex items-center gap-1">
          <ToolButton disabled={!canCompile || build.running} onClick={() => void compileNow()}>
            {dirty ? 'SAVE & COMPILE' : 'COMPILE'}
          </ToolButton>
          <Toggle
            pressed={auto === 'on'}
            onChange={(on) => setAuto(on ? 'on' : 'off')}
            title="Compile when the file opens and each time it is saved"
          >
            AUTO
          </Toggle>
          {engines && engines.length > 0 ? (
            <Select
              size="sm"
              mono
              aria-label="TeX engine"
              value={engine}
              onChange={(e) => {
                setChoice(e.target.value)
                engineRef.current = e.target.value
                if (canCompile) void compile()
              }}
              className="h-6 py-0 text-spec uppercase"
            >
              <option value="auto">AUTO ENGINE</option>
              {engines.map((e) => (
                <option key={e.id} value={e.id} title={e.version ?? undefined}>
                  {e.label.toUpperCase()}
                </option>
              ))}
            </Select>
          ) : null}
        </span>
      ) : null}
      <ExportButtons busy={exports.busy}>
        <ToolButton
          disabled={exports.busy || !doc}
          onClick={() =>
            void exports.send(async () => ({
              path: exportPath(path, 'html'),
              data: await page(),
              type: 'text/html',
            }))
          }
        >
          HTML
        </ToolButton>
        {latex ? (
          <span
            title={build.pdf ? 'The PDF from the last compile' : 'Compile first: this saves the engine’s PDF'}
          >
            <ToolButton
              disabled={exports.busy || !build.pdf || target === null}
              onClick={() =>
                void exports.send(() => ({
                  path: exportPath(target as string, 'pdf'),
                  data: build.pdf as Uint8Array,
                  type: 'application/pdf',
                }))
              }
            >
              PDF
            </ToolButton>
          </span>
        ) : null}
        <PrintButton disabled={exports.busy || !doc} onClick={() => void exports.print(page)} />
      </ExportButtons>
    </>
  )

  let body: ReactNode
  if (showPdf) {
    const hint = (lead: string, rest: ReactNode, action?: ReactNode) => (
      <div className="flex grow flex-col items-start gap-3 bg-surface-sunken p-6">
        <p className="m-0 text-ink">{lead}</p>
        <p className="m-0 max-w-[60ch] text-body-sm text-ink-muted">{rest}</p>
        {action}
      </div>
    )
    if (build.pdf) {
      body = (
        <>
          {build.stale ? (
            <div
              role="status"
              className="flex min-h-8 shrink-0 items-center gap-4 border-b border-line bg-surface-alt px-4"
            >
              <SpecStatus tone="needsYou">SHOWING THE LAST PDF THAT COMPILED</SpecStatus>
            </div>
          ) : null}
          <Suspense
            fallback={<p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Opening the PDF…</p>}
          >
            <CompiledPdf bytes={build.pdf} label={`${baseName(target ?? path)}, compiled`} slot={zoomSlot} />
          </Suspense>
        </>
      )
    } else if (engines === null) {
      body = hint('Looking for a TeX engine…', 'Astra uses Latexmk, Tectonic, pdfLaTeX, XeLaTeX or LuaLaTeX.')
    } else if (engines.length === 0) {
      body = hint(
        'No TeX engine was found on this machine.',
        enginesError ??
          'Install TeX Live, MacTeX, MiKTeX or Tectonic to compile to PDF. The LIVE preview works without one.',
        <ToolButton onClick={() => setAsked((n) => n + 1)}>LOOK AGAIN</ToolButton>,
      )
    } else if (target === null) {
      body = hint(
        'The main file is outside this repository.',
        `The first lines name ${written} as the file to compile, and it can’t be reached from here.`,
      )
    } else if (isPart) {
      body = hint(
        'This file is part of a larger document.',
        'It has no \\documentclass of its own. To compile from here, name the main file on the first line: % !TEX root = main.tex',
      )
    } else if (build.running) {
      body = hint('Compiling…', `Running the TeX engine on ${target}.`)
    } else if (build.error) {
      body = <PreviewError title="The document couldn’t be compiled.">{build.error}</PreviewError>
    } else if (result) {
      body = hint(
        result.timedOut ? 'The compile ran out of time.' : 'The engine made no PDF.',
        'The problems below say what stopped it; LOG has the engine’s own account.',
      )
    } else {
      body = hint(
        'Not compiled yet.',
        'COMPILE runs the TeX engine on the saved file. With AUTO on, that happens each time you save.',
      )
    }
  } else if (!doc) {
    body = <PreviewError title="This file couldn’t be typeset.">{parsed.error}</PreviewError>
  } else {
    body = (
      <Page label={`${baseName(path)}, typeset`} line={line} onJump={onJump}>
        <LatexDocument doc={doc} pictures={pictures} />
      </Page>
    )
  }

  return (
    <PreviewFrame label={`${baseName(path)} · LATEX`} toolbar={toolbar}>
      {exports.strip}
      {body}
      {showPdf ? (
        <Problems problems={engineProblems} log={result?.log || null} onJump={jumpEngine} />
      ) : (
        <Problems problems={liveProblems} onJump={jumpLive} />
      )}
    </PreviewFrame>
  )
}

/** The live preview beside the code editor: a Markdown file as a page, or a LaTeX file typeset and compiled. */
export default function ProsePane(props: ProsePaneProps) {
  return props.kind === 'latex' ? <LatexPane {...props} /> : <MarkdownPane {...props} />
}
