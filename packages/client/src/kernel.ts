/** A kernel a notebook can run on: an environment's own Python, or a kernel installed for Jupyter. */
export interface KernelSpec {
  /** What `KernelHost.start` takes. */
  id: string
  label: string
  /** The language of its code, lower case (`python`, `r`, `julia`); empty when it doesn't say. */
  language: string
  /** For an installed kernel, the name notebooks record (`python3`, `ir`); null for an environment. */
  name: string | null
  /** Where it is: the interpreter or the kernel's folder. */
  detail: string
  /** An environment inside the repository, a Python on this machine, or a kernel installed for Jupyter. */
  source: 'project' | 'machine' | 'installed'
  /** It can be started. An environment without `ipykernel` is listed, with `hint` saying what to install. */
  available: boolean
  hint: string | null
}

/**
 * What a running kernel reports, in order. `iopub` carries the kernel's own messages (Jupyter's messaging
 * protocol: `status`, `execute_input`, `stream`, `display_data`, `execute_result`, `error`, `clear_output`,
 * `update_display_data`), with the request they belong to. `exit` is always the last event.
 */
export type KernelEvent =
  | { type: 'state'; state: 'starting' | 'restarting' | 'dead'; message?: string | null }
  | { type: 'ready'; language: string; version: string | null; displayName: string }
  | { type: 'iopub'; request: string | null; msgType: string; content: Record<string, unknown> }
  | { type: 'reply'; request: string; status: 'ok' | 'error' | 'aborted'; executionCount: number | null }
  | { type: 'failed'; reason: 'noClient' | 'noKernel' | 'spec' | 'start'; message: string }
  | { type: 'exit'; code: number | null; stderr: string }

/** One running kernel. */
export interface KernelSession {
  /** Runs `code`; its outputs and its reply arrive as events carrying `request`. Runs queue in order. */
  execute(request: string, code: string): void
  /** Interrupts what is running (Python raises `KeyboardInterrupt`). */
  interrupt(): void
  /** Starts the kernel afresh: its variables are gone and what was queued is dropped. */
  restart(): void
  /** Shuts the kernel down. */
  close(): void
}

export interface KernelStartOptions {
  /** The repository folder, and the notebook in it; the kernel starts in the notebook's own folder. */
  root: string
  path: string
  /** A `KernelSpec.id` from `kernels()`. */
  kernel: string
  onEvent: (event: KernelEvent) => void
}

/**
 * Runs notebooks on the Jupyter kernels of this machine, for the code editor. The desktop shell provides it:
 * looking for kernels runs nothing from the repository, and a kernel only starts when a person runs a cell
 * or starts it. Absent on the web and on phones, where a notebook shows the outputs it was saved with.
 */
export interface KernelHost {
  /** The kernels a notebook of the repository at `root` can run on, best first. */
  kernels(root: string): Promise<KernelSpec[]>
  /** Starts a kernel. Rejects (with a message a person can act on) when it can't be started at all. */
  start(options: KernelStartOptions): Promise<KernelSession>
}
