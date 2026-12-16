/**
 * The kernel of one open notebook: which kernels there are, the one chosen, whether it is running, and the
 * cells waiting on it. It lives outside the view, so a kernel (and what it has in memory) carries on while
 * another tab shows; the editor shuts it down when the notebook's tab closes.
 *
 * Runs are queued by the kernel itself, in the order they are sent: an error stops the ones behind it, as in
 * Jupyter. What each run prints arrives as the kernel's messages and is handed to the view as whole-cell
 * updates (an execution count and outputs), a few times a second at most. While no view is showing, the
 * latest update of each cell is kept for the next one.
 */
import type { KernelEvent, KernelHost, KernelSession, KernelSpec } from '@astra/client'
import { addMessage, emptyOutputs, outputsJson, type RunOutputs } from './execution'
import type { Json } from './notebook'

export type KernelStatus = 'off' | 'starting' | 'idle' | 'busy' | 'restarting' | 'dead'

/** What a run has given a cell so far. */
export interface CellUpdate {
  /** The cell's key in the open notebook, and its id in the file when it has one. */
  key: string
  id: string | null
  executionCount: number | null
  outputs: readonly Json[]
}

export interface KernelSnapshot {
  status: KernelStatus
  /** The kernels found; null until they have been looked for. */
  kernels: readonly KernelSpec[] | null
  looking: boolean
  /** The id of the kernel chosen for this notebook. */
  choice: string | null
  /** What the running kernel says it is. */
  info: { language: string; version: string | null; displayName: string } | null
  /** Why the kernel stopped or couldn't start. */
  error: string | null
  /** The cells waiting to run or running, by key. */
  runs: ReadonlyMap<string, 'queued' | 'running'>
}

/** The kernel a notebook records that it was last run with. */
export interface RecordedKernel {
  name: string | null
  language: string
}

const NO_RUNS: ReadonlyMap<string, 'queued' | 'running'> = new Map()

export const KERNEL_OFF: KernelSnapshot = {
  status: 'off',
  kernels: null,
  looking: false,
  choice: null,
  info: null,
  error: null,
  runs: NO_RUNS,
}

/** How often, at most, a running cell's outputs are handed to the view. */
const FLUSH_MS = 30
/** How long a run that was answered waits for the kernel to say it is idle, before it counts as over. */
const SETTLE_MS = 1500

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * The kernel to offer first. A Python notebook runs on the project's own environment when it has one, then
 * on this machine's Python (the host lists them in that order), unless it records a kernel of its own that
 * is installed. A notebook in another language runs on the kernel it names, or one for its language.
 */
export function pickKernel(kernels: readonly KernelSpec[], recorded: RecordedKernel | null): string | null {
  const usable = kernels.filter((k) => k.available)
  const name = recorded?.name?.toLowerCase() ?? null
  const language = recorded?.language.toLowerCase() || 'python'
  const named = name === null ? undefined : usable.find((k) => k.name === name)
  if (language !== 'python') return (named ?? usable.find((k) => k.language === language))?.id ?? null
  // "python3" is every environment's own name for itself: it says nothing about which one.
  if (named && name !== 'python3' && name !== 'python') return named.id
  return (usable.find((k) => k.language === 'python') ?? named)?.id ?? null
}

const FAILED: Record<Extract<KernelEvent, { type: 'failed' }>['reason'], (detail: string) => string> = {
  noClient: () =>
    'This environment has no jupyter_client. Install ipykernel in it (pip install ipykernel), then start the kernel again.',
  noKernel: () =>
    'This environment has no ipykernel. Install it there (pip install ipykernel), then start the kernel again.',
  spec: (detail) => `This kernel's kernel.json couldn't be read: ${detail}`,
  start: (detail) => `The kernel couldn't be started: ${detail}`,
}

/** The last thing the kernel wrote before it stopped, when it says anything about why. */
function lastLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const line = lines[lines.length - 1] ?? ''
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}

interface Run {
  request: string
  key: string
  id: string | null
  code: string
  sent: boolean
  state: 'queued' | 'running'
  executionCount: number | null
  outputs: RunOutputs
  /** The kernel answered the request, and said it was idle again after it: both mean the run is over. */
  replied: boolean
  idle: boolean
}

export class NotebookKernel {
  /** What the notebook's view last wrote, so the same cells are found when the notebook shows again. */
  written: unknown = null

  private snapshot: KernelSnapshot = KERNEL_OFF
  private listeners = new Set<() => void>()
  private session: KernelSession | null = null
  private opening: Promise<void> | null = null
  /** Goes up whenever the session is replaced or let go: events of an earlier one are not this one's. */
  private generation = 0
  private counter = 0
  private runs = new Map<string, Run>()
  private cells = new Map<string, Run>()
  private dirty = new Set<Run>()
  private unapplied = new Map<string, CellUpdate>()
  private sink: ((updates: CellUpdate[]) => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private recorded: RecordedKernel | null = null
  private failure: string | null = null

  constructor(
    readonly host: KernelHost,
    private readonly root: string,
    private readonly path: string,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): KernelSnapshot => this.snapshot

  private set(patch: Partial<KernelSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  private publishRuns() {
    const runs = new Map<string, 'queued' | 'running'>()
    for (const [key, run] of this.cells) runs.set(key, run.state)
    this.set({ runs: runs.size === 0 ? NO_RUNS : runs })
  }

  /** Looks for kernels the first time a notebook asks; `recorded` is the kernel the notebook names. */
  load(recorded: RecordedKernel): void {
    this.recorded = recorded
    if (this.snapshot.kernels === null && !this.snapshot.looking) this.refresh()
  }

  /** Looks for kernels again (after installing one). */
  refresh = (): void => {
    if (this.snapshot.looking) return
    this.set({ looking: true })
    this.host.kernels(this.root).then(
      (kernels) => {
        const choice = this.snapshot.choice
        const keep =
          choice !== null && (this.session !== null || kernels.some((k) => k.id === choice && k.available))
        this.set({ kernels, looking: false, choice: keep ? choice : pickKernel(kernels, this.recorded) })
      },
      (err: unknown) => this.set({ kernels: [], looking: false, error: message(err) }),
    )
  }

  /** Chooses the kernel to run on. A running kernel is shut down and the chosen one started in its place. */
  choose(id: string): void {
    if (id === this.snapshot.choice) return
    const running = this.session !== null || this.opening !== null
    if (running) this.shutdown()
    this.set({ choice: id, error: null })
    if (running) void this.start()
  }

  /** Starts the chosen kernel, unless one is running or starting. */
  start(): Promise<void> {
    if (this.session) return Promise.resolve()
    if (this.opening) return this.opening
    const kernel = this.snapshot.choice
    if (kernel === null) {
      this.abortRuns()
      this.set({
        status: 'off',
        error:
          this.snapshot.kernels?.length === 0
            ? 'No Jupyter kernel was found to run this notebook on.'
            : 'Choose a kernel to run this notebook on.',
      })
      return Promise.resolve()
    }
    const generation = ++this.generation
    this.failure = null
    this.set({ status: 'starting', error: null, info: null })
    const opening = this.host
      .start({
        root: this.root,
        path: this.path,
        kernel,
        onEvent: (event) => {
          if (generation === this.generation) this.handle(event)
        },
      })
      .then(
        (session) => {
          // Shut down, or replaced, while it was starting.
          if (generation !== this.generation) return session.close()
          this.session = session
          this.opening = null
          for (const run of this.runs.values()) this.send(run)
        },
        (err: unknown) => {
          if (generation !== this.generation) return
          this.generation++
          this.opening = null
          this.abortRuns()
          this.set({ status: 'off', error: message(err) })
        },
      )
    this.opening = opening
    return opening
  }

  private send(run: Run) {
    if (run.sent || !this.session) return
    run.sent = true
    this.session.execute(run.request, run.code)
  }

  /**
   * Runs cells in order, starting the kernel if it isn't running. Each cell's outputs are cleared first. A
   * cell already waiting or running isn't queued twice, and an empty one has nothing to run.
   */
  run(cells: readonly { key: string; id: string | null; code: string }[]): void {
    const fresh = cells.filter((c) => !this.cells.has(c.key))
    if (fresh.length === 0) return
    // A kernel that died is started afresh by the next run.
    if (this.session && this.snapshot.status === 'dead') this.restart()
    let queued = false
    for (const cell of fresh) {
      this.unapplied.set(cell.key, { key: cell.key, id: cell.id, executionCount: null, outputs: [] })
      if (cell.code.trim() === '') continue
      const run: Run = {
        request: `run-${this.generation}-${++this.counter}`,
        key: cell.key,
        id: cell.id,
        code: cell.code,
        sent: false,
        state: 'queued',
        executionCount: null,
        outputs: emptyOutputs(),
        replied: false,
        idle: false,
      }
      this.runs.set(run.request, run)
      this.cells.set(run.key, run)
      queued = true
    }
    this.schedule()
    if (!queued) return
    this.publishRuns()
    if (this.session) for (const run of this.runs.values()) this.send(run)
    else void this.start()
  }

  /** Interrupts what the kernel is running. */
  interrupt = (): void => this.session?.interrupt()

  /** Starts the kernel afresh (or starts it, when it isn't running). What was queued is dropped. */
  restart = (): void => {
    if (!this.session) {
      void this.start()
      return
    }
    this.abortRuns()
    this.set({ status: 'restarting', error: null })
    this.session.restart()
  }

  /** Shuts the kernel down. */
  shutdown = (): void => {
    this.generation++
    const session = this.session
    this.session = null
    this.opening = null
    session?.close()
    this.abortRuns()
    this.set({ status: 'off', info: null, error: null })
  }

  /**
   * Hands cell updates to `sink` as they come, starting with what arrived while nothing was listening.
   * Returns how to stop.
   */
  attach(sink: (updates: CellUpdate[]) => void): () => void {
    this.sink = sink
    if (this.unapplied.size > 0 || this.dirty.size > 0) this.schedule()
    return () => {
      if (this.sink === sink) this.sink = null
    }
  }

  /** Shuts the kernel down and lets go of everything; for when the notebook is closed. */
  dispose(): void {
    this.shutdown()
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.sink = null
    this.unapplied.clear()
    this.dirty.clear()
    this.written = null
  }

  private touch(run: Run) {
    this.dirty.add(run)
    this.schedule()
  }

  private schedule() {
    if (this.timer === null) this.timer = setTimeout(() => this.flush(), FLUSH_MS)
  }

  private flush() {
    this.timer = null
    for (const run of this.dirty) {
      this.unapplied.set(run.key, {
        key: run.key,
        id: run.id,
        executionCount: run.executionCount,
        outputs: outputsJson(run.outputs),
      })
    }
    this.dirty.clear()
    if (!this.sink || this.unapplied.size === 0) return
    const updates = [...this.unapplied.values()]
    this.unapplied.clear()
    this.sink(updates)
  }

  private finish(run: Run) {
    if (this.runs.get(run.request) !== run) return
    this.runs.delete(run.request)
    if (this.cells.get(run.key) === run) this.cells.delete(run.key)
    this.touch(run)
    this.publishRuns()
  }

  /** Ends every run where it stands: what it printed so far stays. */
  private abortRuns() {
    if (this.runs.size === 0) return
    for (const run of this.runs.values()) this.touch(run)
    this.runs.clear()
    this.cells.clear()
    this.publishRuns()
  }

  private handle(event: KernelEvent) {
    switch (event.type) {
      case 'state':
        if (event.state === 'dead') {
          this.abortRuns()
          this.set({ status: 'dead', error: event.message ?? 'The kernel stopped.' })
        } else this.set({ status: event.state })
        return
      case 'ready':
        this.set({
          status: 'idle',
          error: null,
          info: { language: event.language, version: event.version, displayName: event.displayName },
        })
        return
      case 'failed':
        // The session ends right after: its `exit` says so, with this as the reason.
        this.failure = FAILED[event.reason]?.(event.message) ?? event.message
        return
      case 'exit': {
        this.generation++
        this.session = null
        this.opening = null
        this.abortRuns()
        const why = lastLine(event.stderr)
        const error =
          this.failure ??
          (this.snapshot.status === 'dead' ? this.snapshot.error : null) ??
          `The kernel stopped unexpectedly.${why ? ` ${why}` : ''}`
        this.failure = null
        this.set({ status: 'off', info: null, error })
        return
      }
      case 'reply': {
        const run = this.runs.get(event.request)
        if (!run) return
        if (typeof event.executionCount === 'number') run.executionCount = event.executionCount
        run.replied = true
        if (event.status === 'aborted' || run.idle) this.finish(run)
        else {
          // The outputs travel on another channel: the kernel's "idle" is what says they have all arrived.
          this.touch(run)
          setTimeout(() => this.finish(run), SETTLE_MS)
        }
        return
      }
      case 'iopub': {
        const run = event.request === null ? undefined : this.runs.get(event.request)
        if (event.msgType === 'status') {
          const state = event.content.execution_state
          const status = this.snapshot.status
          if ((state === 'busy' || state === 'idle') && (status === 'busy' || status === 'idle')) {
            if (state !== status) this.set({ status: state })
          }
          if (!run) return
          if (state === 'idle') {
            run.idle = true
            if (run.replied) this.finish(run)
          }
          return
        }
        if (!run) return
        if (event.msgType === 'execute_input') {
          if (typeof event.content.execution_count === 'number') {
            run.executionCount = event.content.execution_count
          }
          if (run.state !== 'running') {
            run.state = 'running'
            this.publishRuns()
          }
          this.touch(run)
          return
        }
        if (addMessage(run.outputs, event.msgType, event.content)) this.touch(run)
        return
      }
    }
  }
}

// ── The kernels of the open notebooks ──────────────────────────────────────

const open = new Map<string, NotebookKernel>()
const keyOf = (root: string, path: string) => `${root}\u0000${path}`

/** The kernel of the notebook at `path` in the repository at `root`; made (not started) on first use. */
export function kernelFor(host: KernelHost, root: string, path: string): NotebookKernel {
  const key = keyOf(root, path)
  const existing = open.get(key)
  if (existing?.host === host) return existing
  existing?.dispose()
  const kernel = new NotebookKernel(host, root, path)
  open.set(key, kernel)
  return kernel
}

/** Shuts down the kernel of a notebook that was closed. */
export function closeKernel(root: string, path: string): void {
  const key = keyOf(root, path)
  open.get(key)?.dispose()
  open.delete(key)
}

/** Shuts down the kernels of every notebook of the repository at `root` (the editor is going away). */
export function closeKernels(root: string): void {
  const prefix = `${root}\u0000`
  for (const [key, kernel] of open) {
    if (!key.startsWith(prefix)) continue
    kernel.dispose()
    open.delete(key)
  }
}
