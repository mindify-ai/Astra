import type { RedirectDriver, Session } from './auth'
import { toBase64 } from './base64'
import { BillingError, type BillingErrorCode } from './billing'
import { type Credit, creditErrorFrom, parseCreditBalance } from './credit'
import type { FileEntry, FilesHost } from './files'
import { type GitHost, gitError } from './git'
import { HlcClock } from './hlc'
import type { KernelEvent, KernelHost, KernelSpec } from './kernel'
import type { LatexBuild, LatexEngine, LatexHost } from './latex'
import { Store } from './store'
import type { TerminalHost } from './terminal'
import type { Connectivity, Op, Person, PlanLevel, Presence, Snapshot } from './types'
import {
  type Invite,
  inviteLink,
  WorkspaceError,
  type WorkspaceErrorCode,
  type WorkspaceList,
} from './workspaces'

/** The sync server this app signed in to, and as whom. */
export interface DesktopAccount {
  /** The relay's HTTP base URL. */
  server: string
  person: Person
  expiresAt: string
}

export interface NodeInfo {
  nodeId: string
  workspaceId: string
  me: string
  /** Null in a local-only workspace. */
  account: DesktopAccount | null
  /** The GitHub account signed in on this app directly (no sync server), or null. */
  github: { login: string; name: string } | null
  /** The computer this app is viewing through remote access (a phone on your laptop), or null. */
  viewing: {
    nodeId: string
    name: string
    fingerprint: string
    workspaceId: string
    personId: string
  } | null
}

/**
 * Client for the Tauri shell (desktop, iOS, Android). The Rust core owns storage, sync and (on
 * desktop) the agent runtime; this mirrors its state and forwards ops through Tauri commands.
 */
export class TauriClient extends Store {
  readonly kind = 'tauri' as const
  readonly ready: Promise<void>
  /** Set once `ready` resolves. */
  info: NodeInfo | null = null
  private invoke!: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

  constructor() {
    super('pending')
    this.ready = this.init()
  }

  private async init() {
    const [{ invoke }, { listen }] = await Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/event'),
    ])
    this.invoke = invoke
    const info = await invoke<NodeInfo>('node_info')
    this.info = info
    this.nodeId = info.nodeId
    this.clock = new HlcClock(info.nodeId)
    await listen<{ ops: Op[]; cursor: number }>('astra://ops', (e) => this.receive(e.payload.ops))
    await listen<Presence[]>('astra://presence', (e) => {
      this.state = { ...this.state, presence: e.payload }
      this.emit()
    })
    await listen<Connectivity>('astra://connectivity', (e) => this.setConnectivity(e.payload))
    const snap = await invoke<Snapshot>('snapshot')
    this.load(snap.state)
    this.setConnectivity(await invoke<Connectivity>('connectivity'))
  }

  protected async send(ops: Op[]): Promise<void> {
    await this.invoke('apply', { ops })
  }

  protected override sendPresence(presence: Presence[]): void {
    void this.invoke('set_presence', { presence: presence[0] ?? null })
  }

  /**
   * Signs this app in to a sync server with a session from its device flow. The shell saves it, then restarts
   * on that workspace (a separate local store, so the local-only workspace is never pushed to the server).
   */
  static async signIn(server: string, session: Session): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('sign_in', { server, session })
  }

  /** Signs out of the sync server and restarts on the local-only workspace. */
  static async signOut(): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('sign_out')
  }

  /** Desktop window controls for the frameless title bar. */
  static async windowAction(action: 'close' | 'minimize' | 'toggleMaximize') {
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    const w = getCurrentWindow()
    if (action === 'close') await w.close()
    else if (action === 'minimize') await w.minimize()
    else await w.toggleMaximize()
  }

  /** Scales the whole page in the window, as a browser's zoom does; 1 is actual size. */
  static async setZoom(level: number) {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview')
    await getCurrentWebview().setZoom(level)
  }
}

/** True when running inside a Tauri webview. */
export const isTauri = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/**
 * The desktop app's one-click sign-in to a sync server: GitHub opens in the system browser (`openUrl`), and the
 * relay sends the browser back to a loopback port the Rust shell listens on (RFC 8252), which hands the result
 * to the webview and brings the window to the front.
 */
export function tauriLoopback(openUrl: (url: string) => void): RedirectDriver {
  return {
    async prepare(signal) {
      const [{ invoke }, { listen }] = await Promise.all([
        import('@tauri-apps/api/core'),
        import('@tauri-apps/api/event'),
      ])
      let port: number | null = null
      const early: { port: number; query: string }[] = []
      let deliver: (q: URLSearchParams) => void = () => {}
      const wait = new Promise<URLSearchParams>((resolve) => {
        deliver = resolve
      })
      // Listen first; the result can only come after the browser opens, but a listener costs nothing.
      const unlisten = await listen<{ port: number; query: string }>('astra://oauth', (e) => {
        if (port === null) early.push(e.payload)
        else if (e.payload.port === port) {
          unlisten()
          deliver(new URLSearchParams(e.payload.query))
        }
      })
      signal?.addEventListener('abort', () => unlisten(), { once: true })
      try {
        port = await invoke<number>('oauth_loopback')
      } catch (err) {
        unlisten()
        throw err
      }
      const mine = early.find((x) => x.port === port)
      if (mine) {
        unlisten()
        deliver(new URLSearchParams(mine.query))
      }
      return { redirectUri: `http://127.0.0.1:${port}/callback`, wait }
    },
    open: openUrl,
  }
}

/** The desktop app's terminal: a login shell in a pseudo-terminal, run by the Rust shell. */
export const tauriTerminal: TerminalHost = {
  async open({ cwd, cols, rows, remote, onData, onExit }) {
    const [{ invoke }, { listen }] = await Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/event'),
    ])
    const id = crypto.randomUUID()
    // Listen first: the shell may print before `terminal_open` returns.
    const unlisten = await Promise.all([
      listen<string>(`astra://terminal/${id}/data`, (e) => onData(e.payload)),
      listen<number | null>(`astra://terminal/${id}/exit`, (e) => {
        for (const u of unlisten) u()
        onExit(e.payload)
      }),
    ])
    try {
      await invoke('terminal_open', { id, cwd, cols, rows, remote: remote ?? null })
    } catch (err) {
      for (const u of unlisten) u()
      throw err
    }
    return {
      write: (data) => void invoke('terminal_write', { id, data }).catch(() => {}),
      resize: (c, r) => void invoke('terminal_resize', { id, cols: c, rows: r }).catch(() => {}),
      close: () => void invoke('terminal_close', { id }).catch(() => {}),
    }
  },
}

/** The desktop app's file access for the code editor. The Rust shell confines every path to `root`. */
export const tauriFiles: FilesHost = {
  async list(root, dir) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<FileEntry[]>('files_list', { root, dir })
  },
  async read(root, path) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<string>('files_read', { root, path })
  },
  async readBytes(root, path) {
    const { invoke } = await import('@tauri-apps/api/core')
    // The shell answers with a raw payload; older builds of it would send a JSON array of numbers.
    const data = await invoke<ArrayBuffer | number[]>('files_read_bytes', { root, path })
    return data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data)
  },
  async write(root, path, text) {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('files_write', { root, path, text })
  },
  async base(root, path) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<string | null>('files_base', { root, path })
  },
  async writeBytes(root, path, bytes) {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('files_write_bytes', { root, path, data: toBase64(bytes) })
  },
  async mkdir(root, path) {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('files_mkdir', { root, path })
  },
  async rename(root, from, to) {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('files_rename', { root, from, to })
  },
  async remove(root, path) {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('files_remove', { root, path })
  },
}

/** The desktop app's TeX engines, run by the Rust shell in a build folder outside the repository. */
export const tauriLatex: LatexHost = {
  async engines() {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<LatexEngine[]>('latex_engines')
  },
  async compile(root, path, engine) {
    const { invoke } = await import('@tauri-apps/api/core')
    const build = await invoke<Omit<LatexBuild, 'pdf'> & { pdfBytes: number | null }>('latex_compile', {
      root,
      path,
      engine,
    })
    let pdf: Uint8Array | null = null
    if (build.ok) {
      const data = await invoke<ArrayBuffer | number[]>('latex_pdf', { root, path })
      pdf = data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data)
    }
    return {
      ok: build.ok && pdf !== null,
      engine: build.engine,
      program: build.program,
      durationMs: build.durationMs,
      pdf,
      diagnostics: build.diagnostics,
      log: build.log,
      timedOut: build.timedOut,
    }
  },
}

/**
 * The desktop app's notebook kernels: the Rust shell finds them, runs one per open notebook, and streams its
 * events here. A message a person can act on comes back as the rejection.
 */
export const tauriKernel: KernelHost = {
  async kernels(root) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<KernelSpec[]>('kernel_list', { root })
  },
  async start({ root, path, kernel, onEvent }) {
    const [{ invoke }, { listen }] = await Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/event'),
    ])
    const id = crypto.randomUUID()
    // Listen first: the kernel may report before `kernel_start` returns.
    const unlisten = await listen<KernelEvent>(`astra://kernel/${id}/event`, (e) => {
      if (e.payload.type === 'exit') unlisten()
      onEvent(e.payload)
    })
    try {
      await invoke('kernel_start', { id, root, path, kernel })
    } catch (err) {
      unlisten()
      throw new Error(typeof err === 'string' ? err : err instanceof Error ? err.message : String(err))
    }
    // A command to a kernel that has gone has nothing to do: its `exit` event has already said so.
    return {
      execute: (request, code) => void invoke('kernel_execute', { id, request, code }).catch(() => {}),
      interrupt: () => void invoke('kernel_interrupt', { id }).catch(() => {}),
      restart: () => void invoke('kernel_restart', { id }).catch(() => {}),
      close: () => void invoke('kernel_close', { id }).catch(() => {}),
    }
  },
}

const gitInvoke = async <T>(cmd: string, args: Record<string, unknown>): Promise<T> => {
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw gitError(e)
  }
}
export const tauriGit: GitHost = {
  status: (root) => gitInvoke('git_status', { root }),
  log: (root, limit) => gitInvoke('git_log', { root, limit }),
  branches: (root) => gitInvoke('git_branches', { root }),
  tags: (root) => gitInvoke('git_tags', { root }),
  commit: (root, message) => gitInvoke('git_commit', { root, message }),
  pull: (root) => gitInvoke('git_pull', { root }),
  push: (root) => gitInvoke('git_push', { root }),
  createTag: (root, name, message) => gitInvoke('git_create_tag', { root, name, message }),
  checkMerge: (root, branch, into) => gitInvoke('git_check_merge', { root, branch, into }),
  pullRequests: (root) => gitInvoke('git_pull_requests', { root }),
  createPullRequest: (root, draft) => gitInvoke('git_create_pull_request', { root, draft }),
}

/**
 * Astra credit from the desktop and phone apps. The shell reads the balance from the sync server with the session
 * token it keeps (`credit_get`), so the webview never holds that token. Rejects with a `CreditError`.
 */
export function tauriCredit(): Credit {
  return {
    async balance() {
      const { invoke } = await import('@tauri-apps/api/core')
      try {
        return parseCreditBalance(await invoke('credit_get'))
      } catch (e) {
        throw creditErrorFrom(String(e))
      }
    },
  }
}

/**
 * Astra Member from the desktop and phone apps. The shell asks the sync server for Stripe's page with the session
 * token it keeps and opens it in the default browser itself (`billing_open`): Checkout to become a member, the
 * billing portal to manage it. The webview never opens the page, so its allowlist of addresses cannot refuse one
 * Stripe serves from another domain. Stripe sends the browser back to the relay's own page (`/v1/billing/done`),
 * so nobody signs in to the web app on the way. Rejects with a `BillingError`, also when no browser opened.
 */
export function tauriBilling(): {
  upgrade(level?: PlanLevel): Promise<void>
  manage(level?: PlanLevel): Promise<void>
} {
  const open = async (action: 'upgrade' | 'manage', level?: PlanLevel) => {
    const { invoke } = await import('@tauri-apps/api/core')
    try {
      await invoke('billing_open', { action, level: level ?? null })
    } catch (e) {
      const code = String(e)
      const known: BillingErrorCode[] = [
        'notConfigured',
        'unauthorized',
        'badRedirect',
        'alreadyPro',
        'noSubscription',
        'notOpened',
        'network',
      ]
      throw new BillingError(known.find((k) => k === code) ?? 'server')
    }
  }
  return { upgrade: (level) => open('upgrade', level), manage: (level) => open('manage', level) }
}

const workspaceInvoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    const code = String(e)
    const known: WorkspaceErrorCode[] = [
      'unauthorized',
      'notMember',
      'ownerRequired',
      'invitesDisabled',
      'invalidInvite',
      'badAccess',
      'network',
    ]
    throw new WorkspaceError(known.find((k) => k === code) ?? 'server')
  }
}

/**
 * Shared workspaces on the sync server the desktop app is signed in to. The shell makes the relay calls with
 * the session token it keeps; switching and joining restart the app on that workspace.
 */
export const tauriWorkspaces = {
  list: () => workspaceInvoke<WorkspaceList>('workspaces_list'),
  switchTo: (workspaceId: string) => workspaceInvoke<void>('workspaces_switch', { workspaceId }),
  invite: async (missionId: string | null, access: 'steer' | 'watch' | null) =>
    inviteLink(await workspaceInvoke<Invite>('workspaces_invite', { missionId, access })),
  revokeInvites: () => workspaceInvoke<void>('workspaces_revoke_invites'),
  join: (link: string) => workspaceInvoke<void>('workspaces_join', { link }),
}
