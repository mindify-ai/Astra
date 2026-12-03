/**
 * Remote SSH hosts as runner nodes (the desktop app). You pick a host from `~/.ssh/config` or type
 * `user@host[:port]`; the Rust shell uses the system `ssh` to start `astrad` there and keeps it connected. The
 * host then shows as a runner node under **Runs on**. No secret crosses this interface: the shell keeps the
 * session token and uses your own SSH keys and agent.
 */

/** A host you can connect to. */
export interface SshHostEntry {
  /** A `Host` alias from `~/.ssh/config`, or a `user@host[:port]` you added. */
  alias: string
  /** `config`: read from `~/.ssh/config`; `saved`: added in Astra. */
  source: 'config' | 'saved'
  /** The runner node id the host gets in this workspace. */
  nodeId: string
}

/** Where a connection is. `idle` means not connected (and not trying). */
export type SshState = 'idle' | 'connecting' | 'starting' | 'connected' | 'error'

/** `astrad` is not installed on the host: what it runs, for the install hint. */
export interface SshMissing {
  os: string
  arch: string
}

export interface SshStatus {
  alias: string
  state: SshState
  /** Why it failed, or what it is waiting on; null when there is nothing to say. */
  detail: string | null
  /** Set when the host has no `astrad`. */
  missing: SshMissing | null
}

/** How a host you add is treated. */
export interface SshAddOptions {
  /**
   * Accept the host's key the first time Astra connects, instead of failing until you have run `ssh` by hand.
   * For a machine Astra has just rented, whose address came from the provider's API. A key that later changes
   * is still refused.
   */
  acceptNewHostKey?: boolean
}

export interface SshHost {
  /**
   * True in a local-only workspace: the desktop syncs through the one host it is connected to, so only one
   * SSH host can be connected at a time. False when signed in to a sync server (each host syncs with it).
   */
  readonly single: boolean
  /** Hosts from `~/.ssh/config` and the ones you added, by alias. */
  hosts(): Promise<SshHostEntry[]>
  /** Saves `user@host[:port]` (or an alias). Rejects with a message when it is not a valid destination. */
  add(destination: string, options?: SshAddOptions): Promise<SshHostEntry>
  /** Forgets a host you added (disconnecting it first). Hosts from `~/.ssh/config` stay. */
  remove(alias: string): Promise<void>
  /** Starts connecting; progress arrives through `subscribe`. */
  connect(alias: string): Promise<void>
  /** Closes the connection; `stopRemote` also stops `astrad` on the host. */
  disconnect(alias: string, stopRemote: boolean): Promise<void>
  /** The status of every host that is not idle. */
  statuses(): Promise<SshStatus[]>
  /** Calls `listener` on every status change; returns an unsubscribe function. */
  subscribe(listener: (status: SshStatus) => void): () => void
}

/** The command that installs `astrad` on a host that has none (until release builds publish binaries). */
export function astradInstallCommand(_missing: SshMissing | null): string {
  return 'cargo install --locked --git https://github.com/mindify-ai/Astra astrad'
}

/** Checks a destination typed by hand: `user@host`, `host`, `user@host:port` or `[v6]:port`. */
export function validDestination(destination: string): boolean {
  const d = destination.trim()
  if (!d || d.startsWith('-') || /[\s'"`$;&|<>()\\]/.test(d)) return false
  const m = /^(?:([A-Za-z0-9._-]+)@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(d)
  if (!m) return false
  const port = m[3] === undefined ? null : Number(m[3])
  return port === null || (port > 0 && port < 65536)
}

/** The node id a host gets: stable for the same alias in the same workspace (mirrors the Rust shell). */
export function sshNodeId(alias: string, workspaceId: string): string {
  // FNV-1a, 64 bit, over `alias\0workspace`; short and stable, not a security boundary.
  let h = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(`${alias}\u0000${workspaceId}`)) {
    h ^= BigInt(byte)
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return `n-ssh-${h.toString(16).padStart(16, '0').slice(0, 12)}`
}

/** The desktop app's SSH hosts, through the Rust shell. */
export function tauriSsh(single: boolean): SshHost {
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const core = await import('@tauri-apps/api/core')
    try {
      return await core.invoke<T>(cmd, args)
    } catch (e) {
      throw new Error(typeof e === 'string' ? e : e instanceof Error ? e.message : String(e))
    }
  }
  return {
    single,
    hosts: () => invoke<SshHostEntry[]>('ssh_hosts'),
    add: (destination, options) =>
      invoke<SshHostEntry>('ssh_host_add', {
        destination,
        acceptNewHostKey: options?.acceptNewHostKey ?? false,
      }),
    remove: (alias) => invoke<void>('ssh_host_remove', { alias }),
    connect: (alias) => invoke<void>('ssh_connect', { alias }),
    disconnect: (alias, stopRemote) => invoke<void>('ssh_disconnect', { alias, stopRemote }),
    statuses: () => invoke<SshStatus[]>('ssh_statuses'),
    subscribe(listener) {
      let stop: (() => void) | null = null
      let cancelled = false
      void import('@tauri-apps/api/event').then(({ listen }) =>
        listen<SshStatus>('astra://ssh', (e) => listener(e.payload)).then((un) => {
          if (cancelled) un()
          else stop = un
        }),
      )
      return () => {
        cancelled = true
        stop?.()
      }
    },
  }
}

/**
 * SSH hosts for tests and the demo: two hosts from `~/.ssh/config`. Connecting walks through `connecting` and
 * `starting` to `connected`; a host named `bare*` has no `astrad`, and one named `down*` cannot be reached.
 */
export class MockSshHost implements SshHost {
  private saved: string[] = []
  private status = new Map<string, SshStatus>()
  private listeners = new Set<(s: SshStatus) => void>()
  /** Calls made, for assertions. */
  readonly calls: string[] = []

  constructor(
    readonly single = true,
    private readonly config: string[] = ['build-box', 'gpu-01'],
    private readonly workspaceId = 'ws-local',
    /** Milliseconds per step; 0 resolves each step on the next microtask. */
    private readonly latency = 0,
  ) {}

  private entry(alias: string, source: SshHostEntry['source']): SshHostEntry {
    return { alias, source, nodeId: sshNodeId(alias, this.workspaceId) }
  }

  async hosts() {
    return [
      ...this.config.map((a) => this.entry(a, 'config')),
      ...this.saved.filter((a) => !this.config.includes(a)).map((a) => this.entry(a, 'saved')),
    ]
  }

  async add(destination: string, options?: SshAddOptions) {
    const alias = destination.trim()
    this.calls.push(`add ${alias}${options?.acceptNewHostKey ? ' accept-new' : ''}`)
    if (!validDestination(alias)) throw new Error(`Not an SSH destination: ${alias || '(empty)'}`)
    if (!this.saved.includes(alias) && !this.config.includes(alias)) this.saved.push(alias)
    return this.entry(alias, this.config.includes(alias) ? 'config' : 'saved')
  }

  async remove(alias: string) {
    this.calls.push(`remove ${alias}`)
    this.set({ alias, state: 'idle', detail: null, missing: null })
    this.saved = this.saved.filter((a) => a !== alias)
  }

  async connect(alias: string) {
    this.calls.push(`connect ${alias}`)
    if (this.single)
      for (const s of this.status.values())
        if (s.alias !== alias && s.state !== 'idle')
          this.set({ alias: s.alias, state: 'idle', detail: null, missing: null })
    this.set({ alias, state: 'connecting', detail: null, missing: null })
    await this.wait()
    if (alias.startsWith('down')) {
      this.set({ alias, state: 'error', detail: `ssh: Could not resolve hostname ${alias}`, missing: null })
      return
    }
    this.set({ alias, state: 'starting', detail: null, missing: null })
    await this.wait()
    if (alias.startsWith('bare')) {
      this.set({
        alias,
        state: 'error',
        detail: `astrad is not installed on ${alias}`,
        missing: { os: 'linux', arch: 'x86_64' },
      })
      return
    }
    this.set({ alias, state: 'connected', detail: null, missing: null })
  }

  async disconnect(alias: string, stopRemote: boolean) {
    this.calls.push(`disconnect ${alias}${stopRemote ? ' stop' : ''}`)
    this.set({ alias, state: 'idle', detail: null, missing: null })
  }

  async statuses() {
    return [...this.status.values()].filter((s) => s.state !== 'idle')
  }

  subscribe(listener: (s: SshStatus) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private set(s: SshStatus) {
    this.status.set(s.alias, s)
    for (const l of this.listeners) l(s)
  }

  private wait() {
    return this.latency > 0 ? new Promise((r) => setTimeout(r, this.latency)) : Promise.resolve()
  }
}
