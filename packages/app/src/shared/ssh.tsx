import type {
  Codespace,
  SshAddOptions,
  SshConnectOptions,
  SshHost,
  SshHostEntry,
  SshState,
  SshStatus,
} from '@astra/client'
import type { Tone } from '@astra/ui'
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react'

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
}

const SshContext = createContext<SshApi | null>(null)

/** The SSH hosts, or null when this host has no SSH (the web app, phones). */
export const useSsh = () => useContext(SshContext)

/** A host's status, idle when nothing has been heard about it. */
export const sshStatusOf = (api: SshApi, alias: string): SshStatus => api.statuses[alias] ?? sshIdle(alias)

const NO_HOSTS: readonly SshHostEntry[] = []

export function SshProvider({ ssh, children }: { ssh: SshHost | undefined; children: ReactNode }) {
  const [load, setLoad] = useState<SshLoad>({ kind: 'loading' })
  const [statuses, setStatuses] = useState<Record<string, SshStatus>>({})
  const [busy, setBusy] = useState<Record<string, true>>({})

  const refresh = useCallback(async () => {
    if (!ssh) return
    try {
      setLoad({ kind: 'ready', hosts: await ssh.hosts() })
    } catch (e) {
      setLoad({ kind: 'error', message: message(e, 'Astra could not read your SSH hosts.') })
    }
  }, [ssh])

  useEffect(() => {
    if (!ssh) return
    let live = true
    setLoad({ kind: 'loading' })
    setStatuses({})
    setBusy({})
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
    }
  }, [ssh, load, statuses, busy, run, refresh, codespaces])

  return <SshContext.Provider value={api}>{children}</SshContext.Provider>
}
