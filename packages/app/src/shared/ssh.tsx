import {
  type Codespace,
  codespaceName,
  type FilesHost,
  type SshAddOptions,
  type SshConnectOptions,
  type SshHost,
  type SshHostEntry,
  type SshPorts,
  type SshState,
  type SshStatus,
} from '@astra/client'
import type { Tone } from '@astra/ui'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

/** How each connection state reads: a tone and a word (status is always a dot and a word). */
export const sshStateLabel: Record<SshState, { tone: Tone; label: string }> = {
  idle: { tone: 'idle', label: 'Not connected' },
  connecting: { tone: 'working', label: 'Connecting' },
  installing: { tone: 'working', label: 'Installing astrad' },
  starting: { tone: 'working', label: 'Starting astrad' },
  connected: { tone: 'success', label: 'Connected' },
  error: { tone: 'danger', label: 'Error' },
}

/**
 * How a codespace's GitHub state reads. `Available` is running (and billing for compute); `Shutdown` is
 * stopped. States Astra does not know read as GitHub names them.
 */
export function codespaceStateLabel(state: string): { tone: Tone; label: string } {
  switch (state) {
    case 'Available':
      return { tone: 'success', label: 'Running' }
    case 'Shutdown':
      return { tone: 'idle', label: 'Stopped' }
    case 'ShuttingDown':
      return { tone: 'working', label: 'Stopping' }
    case 'Starting':
    case 'Queued':
    case 'Provisioning':
    case 'Awaiting':
    case 'Created':
      return { tone: 'working', label: 'Starting' }
    case 'Rebuilding':
    case 'Updating':
    case 'Exporting':
      return { tone: 'working', label: state }
    case 'Failed':
    case 'Unavailable':
      return { tone: 'danger', label: state === 'Failed' ? 'Failed' : 'Unavailable' }
    default:
      return { tone: 'idle', label: state || 'Unknown' }
  }
}

/** How a host reads in the editor and the terminal: a codespace by its name, any other host by its alias. */
export const hostLabel = (alias: string) => codespaceName(alias) ?? alias

/** Connected, or on the way there: the host has a session to disconnect. */
export const sshLive = (s: SshState) =>
  s === 'connecting' || s === 'installing' || s === 'starting' || s === 'connected'

export const sshIdle = (alias: string): SshStatus => ({ alias, state: 'idle', detail: null, missing: null })

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

export type SshLoad =
  | { kind: 'loading' }
  | { kind: 'ready'; hosts: SshHostEntry[] }
  | { kind: 'error'; message: string }

/** The SSH hosts and their connections, shared by the Remote hosts screen, the palette and the header. */
export interface SshApi {
  /** Local-only workspace: one host connected at a time. */
  single: boolean
  load: SshLoad
  /** The hosts once loaded; empty before. */
  hosts: readonly SshHostEntry[]
  /** Every status heard so far, by alias (idle ones included). */
  statuses: Readonly<Record<string, SshStatus>>
  /** Aliases with a call in flight. */
  busy: Readonly<Record<string, true>>
  /** `install`: a host without astrad gets it built there first, then connects. */
  connect: (alias: string, options?: SshConnectOptions) => void
  disconnect: (alias: string, stopRemote: boolean) => void
  remove: (alias: string) => void
  /** Saves a destination and reloads the hosts; rejects with the shell's message. */
  add: (destination: string) => Promise<SshHostEntry>
  /** Saves a destination, then connects to it; a failure shows as that host's error. */
  addAndConnect: (destination: string, options?: SshAddOptions & SshConnectOptions) => void
  refresh: () => Promise<void>
  /** Your GitHub codespaces (through `gh`); rejects with what to do when `gh` can't list them. */
  codespaces: () => Promise<Codespace[]>
  /** Stops a codespace on GitHub (busy under its alias); `then` runs once it has stopped or failed. */
  stopCodespace: (codespace: Codespace, then?: () => void) => void
  /**
   * The connected host the code editor and the terminal work on, or null for this machine. Connecting a host
   * makes it the one; disconnecting it falls back to another connected host, else this machine.
   */
  target: string | null
  /** Works on a connected host (its alias), or on this machine (null). */
  setTarget: (alias: string | null) => void
  /** Connected hosts, by alias, that the editor and the terminal can work on. */
  connected: readonly string[]
  /** A host's files (null when this desktop can't reach them), the same object each time for an alias. */
  files: (alias: string) => FilesHost | null
  /** The folder to open on a host when none was picked; rejects with why. */
  home: (alias: string) => Promise<string>
  /** Forwarding connected hosts' ports to this machine; null when this desktop can't. */
  ports: SshPorts | null
}

const SshContext = createContext<SshApi | null>(null)

/** The SSH hosts, or null when this host has no SSH (the web app, phones). */
export const useSsh = () => useContext(SshContext)

/** A host's status, idle when nothing has been heard about it. */
export const sshStatusOf = (api: SshApi, alias: string): SshStatus => api.statuses[alias] ?? sshIdle(alias)

const NO_HOSTS: readonly SshHostEntry[] = []

/**
 * Which host to work on: the one chosen (`local` for this machine) while it is still connected, else the
 * first connected host, else this machine.
 */
export function workTarget(chosen: string | null, connected: readonly string[]): string | null {
  if (chosen === LOCAL) return null
  if (chosen && connected.includes(chosen)) return chosen
  return connected[0] ?? null
}

/** `chosen` when you picked this machine over a connected host. */
const LOCAL = '\u0000local'

export function SshProvider({ ssh, children }: { ssh: SshHost | undefined; children: ReactNode }) {
  const [load, setLoad] = useState<SshLoad>({ kind: 'loading' })
  const [statuses, setStatuses] = useState<Record<string, SshStatus>>({})
  const [busy, setBusy] = useState<Record<string, true>>({})
  const [chosen, setChosen] = useState<string | null>(null)
  const fileHosts = useRef(new Map<string, FilesHost | null>())

  const refresh = useCallback(async () => {
    if (!ssh) return
    try {
      setLoad({ kind: 'ready', hosts: await ssh.hosts() })
    } catch (e) {
      setLoad({ kind: 'error', message: message(e, 'Astra could not read your SSH hosts.') })
    }
  }, [ssh])

  // A host that has just connected becomes the one the editor and the terminal work on.
  const wasConnected = useRef<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const now = new Set(
      Object.values(statuses)
        .filter((s) => s.state === 'connected')
        .map((s) => s.alias),
    )
    const fresh = [...now].filter((a) => !wasConnected.current.has(a))
    wasConnected.current = now
    if (fresh.length > 0) setChosen(fresh.sort()[0] ?? null)
  }, [statuses])

  useEffect(() => {
    if (!ssh) return
    let live = true
    setLoad({ kind: 'loading' })
    setStatuses({})
    setBusy({})
    setChosen(null)
    fileHosts.current = new Map()
    const stop = ssh.subscribe((s) => {
      if (live) setStatuses((prev) => ({ ...prev, [s.alias]: s }))
    })
    // Live updates that arrived first win over the snapshot.
    ssh.statuses().then(
      (list) =>
        live && setStatuses((prev) => ({ ...Object.fromEntries(list.map((s) => [s.alias, s])), ...prev })),
      () => {},
    )
    void refresh()
    return () => {
      live = false
      stop()
    }
  }, [ssh, refresh])

  const run = useCallback(
    (alias: string, call: () => Promise<unknown>, refreshAfter = false) => {
      setBusy((b) => ({ ...b, [alias]: true }))
      call()
        .then(
          () => {
            if (refreshAfter) void refresh()
          },
          (e: unknown) =>
            setStatuses((prev) => ({
              ...prev,
              [alias]: { alias, state: 'error', detail: message(e, 'Something went wrong.'), missing: null },
            })),
        )
        .finally(() =>
          setBusy((b) => {
            const { [alias]: _, ...rest } = b
            return rest
          }),
        )
    },
    [refresh],
  )

  // Stable, so a screen that lists codespaces reads them once, not on every status change.
  const codespaces = useCallback(
    () => (ssh ? ssh.codespaces() : Promise.reject(new Error('Codespaces connect from the desktop app.'))),
    [ssh],
  )

  const connected = useMemo(
    () =>
      Object.values(statuses)
        .filter((s) => s.state === 'connected')
        .map((s) => s.alias)
        .sort(),
    [statuses],
  )
  const files = useCallback(
    (alias: string) => {
      const known = fileHosts.current.get(alias)
      if (known !== undefined) return known
      const host = ssh?.files ? ssh.files(alias) : null
      fileHosts.current.set(alias, host)
      return host
    },
    [ssh],
  )
  const home = useCallback(
    (alias: string) =>
      ssh?.home ? ssh.home(alias) : Promise.reject(new Error('This desktop can’t open files on hosts.')),
    [ssh],
  )

  const api = useMemo<SshApi | null>(() => {
    if (!ssh) return null
    return {
      single: ssh.single,
      load,
      hosts: load.kind === 'ready' ? load.hosts : NO_HOSTS,
      statuses,
      busy,
      connect: (alias, options) => run(alias, () => ssh.connect(alias, options)),
      disconnect: (alias, stopRemote) => run(alias, () => ssh.disconnect(alias, stopRemote)),
      remove: (alias) => run(alias, () => ssh.remove(alias), true),
      add: async (destination) => {
        const entry = await ssh.add(destination)
        await refresh()
        return entry
      },
      addAndConnect: (destination, options) =>
        run(destination, async () => {
          const entry = await ssh.add(destination, options)
          await refresh()
          await ssh.connect(entry.alias, options)
        }),
      refresh,
      codespaces,
      stopCodespace: (codespace, then) =>
        run(codespace.alias, () => ssh.stopCodespace(codespace.name).finally(() => then?.())),
      target: workTarget(chosen, connected),
      setTarget: (alias) => setChosen(alias ?? LOCAL),
      connected,
      files,
      home,
      ports: ssh.ports ?? null,
    }
  }, [ssh, load, statuses, busy, run, refresh, codespaces, chosen, connected, files, home])

  return <SshContext.Provider value={api}>{children}</SshContext.Provider>
}

const folderKey = (alias: string) => `astra.remote.folder.${alias}`

export type RemoteFolder =
  | { status: 'loading' }
  | { status: 'ready'; path: string }
  | { status: 'error'; error: string }

/**
 * The folder the editor and new shells open on a host: the one you picked last (kept on this computer), else
 * the host's own default (a codespace's repository, else the home folder there). `choose` picks another.
 */
export function useRemoteFolder(alias: string | null): {
  folder: RemoteFolder
  choose: (path: string) => void
} {
  const ssh = useSsh()
  const home = ssh?.home
  const [folder, setFolder] = useState<RemoteFolder>({ status: 'loading' })
  const [picked, setPicked] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `picked` reads the stored folder again
  useEffect(() => {
    if (!alias || !home) return
    let live = true
    const kept = readFolder(alias)
    if (kept) {
      setFolder({ status: 'ready', path: kept })
      return
    }
    setFolder({ status: 'loading' })
    home(alias).then(
      (path) => live && setFolder({ status: 'ready', path }),
      (e: unknown) =>
        live && setFolder({ status: 'error', error: message(e, 'Astra could not reach the host.') }),
    )
    return () => {
      live = false
    }
  }, [alias, home, picked])
  const choose = useCallback(
    (path: string) => {
      if (!alias) return
      writeFolder(alias, path)
      setPicked((n) => n + 1)
    },
    [alias],
  )
  return { folder, choose }
}

/** Folders picked this session, for when storage is off. */
const pickedFolders = new Map<string, string>()

function readFolder(alias: string): string | null {
  let kept: string | null = pickedFolders.get(alias) ?? null
  try {
    kept = localStorage.getItem(folderKey(alias)) ?? kept
  } catch {
    /* storage is off */
  }
  return kept?.startsWith('/') ? kept : null
}

/** Keeps the folder picked on a host; an empty path goes back to the host's default. */
function writeFolder(alias: string, path: string) {
  if (path) pickedFolders.set(alias, path)
  else pickedFolders.delete(alias)
  try {
    if (path) localStorage.setItem(folderKey(alias), path)
    else localStorage.removeItem(folderKey(alias))
  } catch {
    /* storage is off: the folder holds until the next launch */
  }
}
