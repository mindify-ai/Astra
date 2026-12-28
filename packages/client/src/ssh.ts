/**
 * Remote SSH hosts as runner nodes (the desktop app). You pick a host from `~/.ssh/config` or type
 * `user@host[:port]`; the Rust shell uses the system `ssh` to start `astrad` there and keeps it connected. The
 * host then shows as a runner node under **Runs on**. No secret crosses this interface: the shell keeps the
 * session token and uses your own SSH keys and agent.
 *
 * GitHub codespaces connect the same way, through your own `gh codespace ssh` and its sign-in: a codespace's
 * alias is `codespace:<name>` (see `codespaceAlias`), and `connect`, `disconnect` and statuses take it like any
 * other host's. It is never saved, so `hosts()` does not list it: `codespaces()` does.
 *
 * Once a host is connected, the code editor and the terminal work on it, like an editor's remote-SSH mode:
 * `files(alias)` reads and writes the files there (through one `ssh` session the shell keeps per host) and
 * the terminal opens its shells there (`TerminalOpenOptions.remote`), and `ports` forwards its ports here, so a
 * dev server on the host's `localhost` opens in this machine's browser.
 */
import { toBase64 } from './base64'
import { type FileEntry, type FilesHost, memoryFiles } from './files'
import type { Repository } from './types'

/** A host you can connect to. */
export interface SshHostEntry {
  /** A `Host` alias from `~/.ssh/config`, or a `user@host[:port]` you added. */
  alias: string
  /** `config`: read from `~/.ssh/config`; `saved`: added in Astra; `codespace`: a GitHub codespace. */
  source: 'config' | 'saved' | 'codespace'
  /** The runner node id the host gets in this workspace. */
  nodeId: string
}

/**
 * Where a connection is. `idle` means not connected (and not trying). `installing`: the host had no `astrad`
 * and Astra is building it there, with what the build is doing in `detail`.
 */
export type SshState = 'idle' | 'connecting' | 'installing' | 'starting' | 'connected' | 'error'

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

/** How a host is connected. */
export interface SshConnectOptions {
  /**
   * Install `astrad` on a host that has none, then connect: Astra installs Rust there when the host has none
   * and builds `astrad` from its public source, in your home directory on the host (about ten minutes on a
   * small machine). Without it, such a host ends in an error with `missing` set.
   */
  install?: boolean
}

/**
 * One of your GitHub codespaces, from `gh codespace list`. `state` is GitHub's: `Available` (running),
 * `Shutdown` (stopped), `Starting`, `ShuttingDown`, `Rebuilding`, `Failed`, … (see `codespaceStateLabel`).
 */
export interface Codespace {
  /** GitHub's name for it (what `gh codespace ssh -c` takes). */
  name: string
  /** The name it shows on GitHub; the name when it has none. */
  displayName: string
  /** `owner/repo`. */
  repository: string
  branch: string | null
  state: string
  /** The machine type, e.g. `basicLinux32gb`. */
  machine: string | null
  /** What it connects under: `codespace:<name>`. */
  alias: string
  /** The runner node id it gets in this workspace. */
  nodeId: string
}

/**
 * A port forwarded from a connected host (`ForwardedPort` in `astra-remote`): `localhost:<remotePort>` over
 * there, reached at `localhost:<localPort>` on this machine's loopback (the same number when it was free here).
 */
export interface ForwardedPort {
  alias: string
  remotePort: number
  localPort: number
  /** `http://localhost:<localPort>/`. */
  url: string
}

/** A TCP port listening on a connected host that a forward can reach (on its loopback or every address). */
export interface ListeningPort {
  port: number
  /** The program listening, when the host says; null otherwise. */
  process: string | null
}

/**
 * Port forwarding for connected hosts, like an editor's remote mode: forwards bind this machine's loopback only,
 * and close when stopped, when the host disconnects, or when the app quits. Every call but `forwarded` fails
 * while the host isn't connected (so none starts a stopped codespace).
 */
export interface SshPorts {
  /** What listens on the host that a forward can reach, by port. */
  listening(alias: string): Promise<ListeningPort[]>
  /** Every port forwarded now, across hosts. */
  forwarded(): Promise<ForwardedPort[]>
  /** Forwards a port (reusing an open forward); the same number here when it is free. */
  forward(alias: string, port: number): Promise<ForwardedPort>
  /** Stops forwarding a port; one already closed is not an error. */
  close(alias: string, port: number): Promise<void>
  /** Opens a forwarded port in this machine's default browser. */
  open(alias: string, port: number): Promise<void>
}

/** Checks a port typed by hand: a whole number from 1 to 65535. */
export function parsePort(input: string): number | null {
  const t = input.trim().replace(/^:/, '')
  if (!/^\d{1,5}$/.test(t)) return null
  const n = Number(t)
  return n > 0 && n < 65536 ? n : null
}

/** The prefix of a codespace's alias. */
export const CODESPACE_PREFIX = 'codespace:'

/** Whether a codespace name is one Astra accepts (letters, digits and `-`; mirrors the Rust shell). */
export function validCodespaceName(name: string): boolean {
  return name.length > 0 && name.length <= 100 && !name.startsWith('-') && /^[A-Za-z0-9-]+$/.test(name)
}

/** The alias a codespace connects under. */
export const codespaceAlias = (name: string) => `${CODESPACE_PREFIX}${name}`

/** The codespace an alias names, or null when it is not a codespace's alias. */
export function codespaceName(alias: string): string | null {
  if (!alias.startsWith(CODESPACE_PREFIX)) return null
  const name = alias.slice(CODESPACE_PREFIX.length)
  return validCodespaceName(name) ? name : null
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
  connect(alias: string, options?: SshConnectOptions): Promise<void>
  /** Closes the connection; `stopRemote` also stops `astrad` on the host. */
  disconnect(alias: string, stopRemote: boolean): Promise<void>
  /** The status of every host that is not idle. */
  statuses(): Promise<SshStatus[]>
  /** Calls `listener` on every status change; returns an unsubscribe function. */
  subscribe(listener: (status: SshStatus) => void): () => void
  /**
   * Your GitHub codespaces, through `gh codespace list`. Rejects with what to do when `gh` is not installed or
   * not signed in with access to codespaces.
   */
  codespaces(): Promise<Codespace[]>
  /** Stops a codespace on GitHub (its compute stops billing; its disk is kept), disconnecting it first. */
  stopCodespace(name: string): Promise<void>
  /**
   * The folder the editor opens on a connected host when none was picked: a codespace's repository
   * (`/workspaces/<repo>`), else the home folder there. Hosts that can't reach files leave it out.
   */
  home?(alias: string): Promise<string>
  /**
   * A connected host's files, for the code editor: `root` is an absolute folder on the host and every path is
   * confined to it there, as on this machine. Calls fail while the host isn't connected.
   */
  files?(alias: string): FilesHost
  /** A connected host's ports, forwarded to this machine. Hosts that can't forward leave it out. */
  ports?: SshPorts
}

/** Where `astrad` is built from on a host that has none (`ASTRAD_SOURCE` in `astra-remote`). */
export const ASTRAD_SOURCE = 'https://github.com/mindify-ai/Astra'

/**
 * The command that installs `astrad` by hand on a host that has none (until release builds publish binaries):
 * what connecting with `install` runs for you. It fetches Rust first, so it works on a bare machine.
 */
export function astradInstallCommand(_missing: SshMissing | null): string {
  return `command -v cargo >/dev/null || curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal; . "$HOME/.cargo/env"; cargo install --locked --git ${ASTRAD_SOURCE} astrad`
}

/** Whether `ssh` was refused for want of a key the host knows (its `Permission denied (publickey…)`). */
export function sshDenied(detail: string | null | undefined): boolean {
  return !!detail && /Permission denied/i.test(detail)
}

/**
 * The command that puts your SSH public key on a host, to run once in a terminal: it asks for the host's
 * password, and after it Astra can sign in with the key. `windows`: PowerShell, which has no `ssh-copy-id`.
 * Null when `destination` is not one (`validDestination`).
 */
export function sshKeyCopyCommand(destination: string, windows = false): string | null {
  const d = destination.trim()
  if (!validDestination(d)) return null
  // `user@host`, `host`, `user@host:port` or `[v6]:port`; ssh takes the address without its brackets.
  const m = /^((?:[^@]+@)?)(?:\[([^\]]+)\]|([^:]+))(?::(\d{1,5}))?$/.exec(d)
  if (!m) return null
  const target = `${m[1]}${m[2] ?? m[3]}`
  const p = m[4] ? `-p ${m[4]} ` : ''
  return windows
    ? `type $env:USERPROFILE\\.ssh\\id_ed25519.pub | ssh ${p}${target} "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"`
    : `ssh-copy-id ${p}${target}`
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
  // Over `alias\0workspace`.
  return `n-ssh-${shortHash(`${alias}\u0000${workspaceId}`)}`
}

/** FNV-1a, 64 bit, as 12 hex digits: short and stable, not a security boundary. */
export function shortHash(text: string): string {
  let h = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte)
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, '0').slice(0, 12)
}

/**
 * A folder on a connected host (an SSH host or a codespace) as a repository, so a mission can run there: its
 * `path` is the folder on the host, which only that host's runner node can open. The id is stable for the same
 * host and folder, so another mission there reuses it.
 */
export function hostRepository(alias: string, path: string, defaultBranch: string): Repository {
  const folder = path.replace(/\/+$/, '').split('/').pop() || '/'
  return {
    kind: 'repository',
    id: `r-host-${shortHash(`${alias}\u0000${path}`)}`,
    name: `${folder} on ${codespaceName(alias) ?? alias}`,
    source: 'local',
    defaultBranch,
    path,
    remoteUrl: null,
  }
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
    connect: (alias, options) => invoke<void>('ssh_connect', { alias, install: options?.install ?? false }),
    disconnect: (alias, stopRemote) => invoke<void>('ssh_disconnect', { alias, stopRemote }),
    statuses: () => invoke<SshStatus[]>('ssh_statuses'),
    codespaces: () => invoke<Codespace[]>('codespaces_list'),
    stopCodespace: (name) => invoke<void>('codespace_stop', { name }),
    home: (alias) => invoke<string>('remote_files_home', { alias }),
    files: (alias) => ({
      list: (root, dir) => invoke<FileEntry[]>('remote_files_list', { alias, root, dir }),
      read: (root, path) => invoke<string>('remote_files_read', { alias, root, path }),
      async readBytes(root, path) {
        const data = await invoke<ArrayBuffer | number[]>('remote_files_read_bytes', { alias, root, path })
        return data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data)
      },
      write: (root, path, text) => invoke<void>('remote_files_write', { alias, root, path, text }),
      writeBytes: (root, path, bytes) =>
        invoke<void>('remote_files_write_bytes', { alias, root, path, data: toBase64(bytes) }),
      base: (root, path) => invoke<string | null>('remote_files_base', { alias, root, path }),
      mkdir: (root, path) => invoke<void>('remote_files_mkdir', { alias, root, path }),
      rename: (root, from, to) => invoke<void>('remote_files_rename', { alias, root, from, to }),
      remove: (root, path) => invoke<void>('remote_files_remove', { alias, root, path }),
    }),
    ports: {
      listening: (alias) => invoke<ListeningPort[]>('ports_listening', { alias }),
      forwarded: () => invoke<ForwardedPort[]>('ports_forwarded'),
      forward: (alias, port) => invoke<ForwardedPort>('port_forward', { alias, port }),
      close: (alias, port) => invoke<void>('port_close', { alias, port }),
      open: (alias, port) => invoke<void>('port_open', { alias, port }),
    },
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

/** Whether a mock host's name starts with `prefix`, with or without a `user@` before it. */
const named = (alias: string, prefix: string) => alias.startsWith(prefix) || alias.includes(`@${prefix}`)

/**
 * SSH hosts for tests and the demo: two hosts from `~/.ssh/config`. Connecting walks through `connecting` and
 * `starting` to `connected`; a host named `bare*` has no `astrad` (connecting with `install` builds it, and it
 * stays installed), one named `down*` cannot be reached, and one named `locked*` refuses your key.
 *
 * Codespaces: two by default (one running, one stopped). Connecting a stopped one starts it; one named
 * `nossh*` has no SSH server. `codespaceError` makes listing fail (as `gh` does when it is not signed in).
 *
 * Each host has a small file tree in memory (a README and a script), which the editor reads while it is
 * connected; a codespace's opens at `/workspaces/<repo>`, any other host's at `/home/dev`.
 *
 * Ports: every host has a dev server on 5173 (`node`) and 8000 (`python3`) listening. Forwarding takes the same
 * port here unless a number in `takenLocal` (or another forward) has it, then the next free one from 49152.
 * `opened` records what `ports.open` opened.
 */
export class MockSshHost implements SshHost {
  private saved: string[] = []
  private status = new Map<string, SshStatus>()
  private listeners = new Set<(s: SshStatus) => void>()
  /** Hosts `astrad` was installed on. */
  private installed = new Set<string>()
  /** Calls made, for assertions. */
  readonly calls: string[] = []
  /** Set to make `codespaces()` fail with this message. */
  codespaceError: string | null = null
  private spaces: Omit<Codespace, 'alias' | 'nodeId'>[] = [
    {
      name: 'fuzzy-train-4j7q9w',
      displayName: 'fuzzy train',
      repository: 'mindify-ai/astra',
      branch: 'main',
      state: 'Available',
      machine: 'standardLinux32gb',
    },
    {
      name: 'zany-fish-x2v4',
      displayName: 'zany fish',
      repository: 'mindify-ai/site',
      branch: 'redesign',
      state: 'Shutdown',
      machine: 'basicLinux32gb',
    },
  ]

  constructor(
    readonly single = true,
    private readonly config: string[] = ['build-box', 'gpu-01'],
    private readonly workspaceId = 'ws-local',
    /** Milliseconds per step; 0 resolves each step on the next microtask. */
    private readonly latency = 0,
  ) {}

  /** How many times the codespaces were listed (not in `calls`: listing is not an action). */
  codespaceLists = 0

  /** Local ports already in use on "this machine", for forwarding. */
  readonly takenLocal = new Set<number>()
  /** The URLs `ports.open` opened. */
  readonly opened: string[] = []
  private forwards = new Map<string, ForwardedPort>()
  private extraListening = new Map<string, ListeningPort[]>()

  /** Makes a host list another listening port (a server that has just started). */
  listen(alias: string, port: number, process: string | null = null) {
    this.extraListening.set(alias, [...(this.extraListening.get(alias) ?? []), { port, process }])
  }

  readonly ports: SshPorts = {
    listening: async (alias) => {
      await this.wait()
      this.connected(alias)
      const all = [
        { port: 5173, process: 'node' },
        { port: 8000, process: 'python3' },
        ...(this.extraListening.get(alias) ?? []),
      ]
      return all.sort((a, b) => a.port - b.port)
    },
    forwarded: async () =>
      [...this.forwards.values()].sort(
        (a, b) => a.alias.localeCompare(b.alias) || a.remotePort - b.remotePort,
      ),
    forward: async (alias, port) => {
      this.calls.push(`forward ${alias} ${port}`)
      await this.wait()
      this.connected(alias)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Not a port: ${port}`)
      const key = `${alias}|${port}`
      const open = this.forwards.get(key)
      if (open) return open
      const used = new Set([...this.takenLocal, ...[...this.forwards.values()].map((f) => f.localPort)])
      let local = port
      if (used.has(local)) {
        local = 49152
        while (used.has(local)) local += 1
      }
      const f: ForwardedPort = {
        alias,
        remotePort: port,
        localPort: local,
        url: `http://localhost:${local}/`,
      }
      this.forwards.set(key, f)
      return f
    },
    close: async (alias, port) => {
      this.calls.push(`close-port ${alias} ${port}`)
      this.forwards.delete(`${alias}|${port}`)
    },
    open: async (alias, port) => {
      const f = this.forwards.get(`${alias}|${port}`)
      if (!f) throw new Error(`Port ${port} on ${alias} is not forwarded.`)
      this.opened.push(f.url)
    },
  }

  /** Each host's files, made the first time the editor asks for them. */
  private trees = new Map<string, FilesHost>()

  async home(alias: string): Promise<string> {
    this.connected(alias)
    const space = codespaceName(alias)
    const repo = space ? this.spaces.find((c) => c.name === space)?.repository : null
    return repo ? `/workspaces/${repo.split('/').pop()}` : '/home/dev'
  }

  files(alias: string): FilesHost {
    let tree = this.trees.get(alias)
    if (!tree) {
      const name = codespaceName(alias) ?? alias
      tree = memoryFiles(
        {
          'README.md': `# ${name}\n\nFiles on ${alias}, opened over SSH.\n`,
          'src/train.py': 'import torch\n\nprint(torch.cuda.is_available())\n',
          '.bashrc': 'export PATH="$HOME/.cargo/bin:$PATH"\n',
        },
        { 'README.md': `# ${name}\n` },
      )
      this.trees.set(alias, tree)
    }
    const t = tree
    // Every call checks the host is still connected, as the desktop shell does.
    const guard =
      <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
      async (...a: A) => {
        this.connected(alias)
        return f(...a)
      }
    return {
      list: guard(t.list),
      read: guard(t.read),
      write: guard(t.write),
      ...(t.readBytes ? { readBytes: guard(t.readBytes) } : {}),
      ...(t.writeBytes ? { writeBytes: guard(t.writeBytes) } : {}),
      ...(t.base ? { base: guard(t.base) } : {}),
      ...(t.mkdir ? { mkdir: guard(t.mkdir) } : {}),
      ...(t.rename ? { rename: guard(t.rename) } : {}),
      ...(t.remove ? { remove: guard(t.remove) } : {}),
    }
  }

  private connected(alias: string) {
    if (this.status.get(alias)?.state !== 'connected')
      throw new Error(`${alias} is not connected. Connect it from Remote hosts first.`)
  }

  async codespaces(): Promise<Codespace[]> {
    this.codespaceLists += 1
    await this.wait()
    if (this.codespaceError) throw new Error(this.codespaceError)
    return this.spaces.map((c) => ({
      ...c,
      alias: codespaceAlias(c.name),
      nodeId: sshNodeId(codespaceAlias(c.name), this.workspaceId),
    }))
  }

  async stopCodespace(name: string) {
    this.calls.push(`stop-codespace ${name}`)
    if (!validCodespaceName(name)) throw new Error(`Not a codespace: ${name}`)
    this.set({ alias: codespaceAlias(name), state: 'idle', detail: null, missing: null })
    this.spaces = this.spaces.map((c) => (c.name === name ? { ...c, state: 'Shutdown' } : c))
  }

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
    if (codespaceName(alias)) return this.entry(alias, 'codespace')
    if (!validDestination(alias)) throw new Error(`Not an SSH destination: ${alias || '(empty)'}`)
    if (!this.saved.includes(alias) && !this.config.includes(alias)) this.saved.push(alias)
    return this.entry(alias, this.config.includes(alias) ? 'config' : 'saved')
  }

  async remove(alias: string) {
    this.calls.push(`remove ${alias}`)
    this.set({ alias, state: 'idle', detail: null, missing: null })
    this.saved = this.saved.filter((a) => a !== alias)
  }

  async connect(alias: string, options?: SshConnectOptions) {
    this.calls.push(`connect ${alias}${options?.install ? ' install' : ''}`)
    if (this.single)
      for (const s of this.status.values())
        if (s.alias !== alias && s.state !== 'idle')
          this.set({ alias: s.alias, state: 'idle', detail: null, missing: null })
    this.set({ alias, state: 'connecting', detail: null, missing: null })
    await this.wait()
    const space = codespaceName(alias)
    if (space) {
      if (space.startsWith('nossh')) {
        this.set({
          alias,
          state: 'error',
          detail: `${alias} has no SSH server. Add the feature "ghcr.io/devcontainers/features/sshd:1" to its devcontainer.json and rebuild it, then connect again.`,
          missing: null,
        })
        return
      }
      if (!this.spaces.some((c) => c.name === space)) {
        this.set({ alias, state: 'error', detail: `codespace not found: ${space}`, missing: null })
        return
      }
      // gh starts a stopped codespace before it connects.
      this.spaces = this.spaces.map((c) => (c.name === space ? { ...c, state: 'Available' } : c))
    }
    if (named(alias, 'down')) {
      this.set({ alias, state: 'error', detail: `ssh: Could not resolve hostname ${alias}`, missing: null })
      return
    }
    if (named(alias, 'locked')) {
      this.set({
        alias,
        state: 'error',
        detail: `${alias}: Permission denied (publickey,password). Astra signs in with your SSH keys and agent only: add your key (\`ssh-add\`) or set IdentityFile for ${alias} in ~/.ssh/config.`,
        missing: null,
      })
      return
    }
    this.set({ alias, state: 'starting', detail: null, missing: null })
    await this.wait()
    if (named(alias, 'bare') && !this.installed.has(alias)) {
      if (!options?.install) {
        this.set({
          alias,
          state: 'error',
          detail: `astrad is not installed on ${alias}`,
          missing: { os: 'linux', arch: 'x86_64' },
        })
        return
      }
      this.set({ alias, state: 'installing', detail: null, missing: null })
      await this.wait()
      this.set({ alias, state: 'installing', detail: 'Compiling astrad v0.2.8', missing: null })
      await this.wait()
      this.installed.add(alias)
      this.set({ alias, state: 'starting', detail: null, missing: null })
      await this.wait()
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
    // Forwards close with the connection, as the desktop shell's do.
    if (s.state !== 'connected')
      for (const [k, f] of this.forwards) if (f.alias === s.alias) this.forwards.delete(k)
    for (const l of this.listeners) l(s)
  }

  private wait() {
    return this.latency > 0 ? new Promise((r) => setTimeout(r, this.latency)) : Promise.resolve()
  }
}
