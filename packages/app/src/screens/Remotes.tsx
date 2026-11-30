import {
  astradInstallCommand,
  runnerNodes,
  type SshHost,
  type SshHostEntry,
  type SshState,
  type SshStatus,
  validDestination,
} from '@astra/client'
import { Button, Eyebrow, Field, Spec, Status, TextInput, type Tone } from '@astra/ui'
import { useEffect, useState } from 'react'
import { useAstraState, useClient, useHost } from '../context'
import { personName, platformLabel } from '../select'
import { AppHeader, Page } from '../shell/AppHeader'

const stateLabel: Record<SshState, { tone: Tone; label: string }> = {
  idle: { tone: 'idle', label: 'Not connected' },
  connecting: { tone: 'working', label: 'Connecting' },
  starting: { tone: 'working', label: 'Starting astrad' },
  connected: { tone: 'success', label: 'Connected' },
  error: { tone: 'danger', label: 'Error' },
}

const idle = (alias: string): SshStatus => ({ alias, state: 'idle', detail: null, missing: null })

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/** The install hint for a host without astrad: the command in a code well, with COPY when the host can. */
function InstallHint({ status }: { status: SshStatus }) {
  const host = useHost()
  const [copied, setCopied] = useState(false)
  const command = astradInstallCommand(status.missing)
  return (
    <div className="flex flex-col gap-2">
      <p className="m-0 text-ink-muted">
        astrad is not installed on {status.alias}. Install it there, then connect again:
      </p>
      <div className="flex items-center gap-3 border border-line bg-surface-sunken py-1 pr-3 pl-3">
        <code className="min-w-0 grow overflow-x-auto py-1 font-mono text-code whitespace-nowrap">
          {command}
        </code>
        {host.copy ? (
          <Button
            variant="text"
            size="sm"
            aria-label={`Copy the install command for ${status.alias}`}
            onClick={() =>
              void host.copy?.(command).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied ? 'Copied' : 'Copy'}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function HostRow({
  ssh,
  entry,
  status,
  busy,
  onAction,
}: {
  ssh: SshHost
  entry: SshHostEntry
  status: SshStatus
  busy: boolean
  onAction: (alias: string, run: () => Promise<void>, refreshAfter?: boolean) => void
}) {
  const state = useAstraState()
  const { tone, label } = stateLabel[status.state]
  const node = state.nodes[entry.nodeId]
  const live = status.state === 'connecting' || status.state === 'starting' || status.state === 'connected'
  const a = entry.alias
  return (
    <li className="flex flex-col gap-2 border-b border-line-subtle px-3 py-2">
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex-[1_1_200px] font-mono text-data">{a}</span>
        <Spec className="flex-[0_0_96px]">{entry.source === 'config' ? 'SSH CONFIG' : 'ADDED'}</Spec>
        <span className="flex-[1_1_140px]">
          <Status tone={tone}>{label}</Status>
        </span>
        <span className="flex flex-[0_0_auto] items-center justify-end gap-4">
          {live ? (
            <>
              {status.state === 'connected' ? (
                <Button
                  variant="text"
                  size="sm"
                  disabled={busy}
                  aria-label={`Stop astrad on ${a}`}
                  onClick={() => onAction(a, () => ssh.disconnect(a, true))}
                >
                  Stop astrad
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                aria-label={`Disconnect ${a}`}
                onClick={() => onAction(a, () => ssh.disconnect(a, false))}
              >
                Disconnect
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Connect ${a}`}
              onClick={() => onAction(a, () => ssh.connect(a))}
            >
              Connect
            </Button>
          )}
          {entry.source === 'saved' ? (
            <Button
              variant="text"
              size="sm"
              disabled={busy}
              aria-label={`Remove ${a}`}
              onClick={() => onAction(a, () => ssh.remove(a), true)}
            >
              Remove
            </Button>
          ) : null}
        </span>
      </div>
      {status.missing ? (
        <InstallHint status={status} />
      ) : status.detail ? (
        <p className={status.state === 'error' ? 'm-0 text-danger' : 'm-0 text-ink-muted'}>{status.detail}</p>
      ) : null}
      {status.state === 'connected' && node ? <Spec>RUNS ON · {node.name}</Spec> : null}
    </li>
  )
}

type Load =
  | { kind: 'loading' }
  | { kind: 'ready'; hosts: SshHostEntry[] }
  | { kind: 'error'; message: string }

/** Your SSH hosts: connect, disconnect, remove, and add one by hand. */
function SshHosts({ ssh }: { ssh: SshHost }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [statuses, setStatuses] = useState<Record<string, SshStatus>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [destination, setDestination] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  const refresh = () =>
    ssh.hosts().then(
      (hosts) => setLoad({ kind: 'ready', hosts }),
      (e: unknown) => setLoad({ kind: 'error', message: message(e, 'Astra could not read your SSH hosts.') }),
    )

  // biome-ignore lint/correctness/useExhaustiveDependencies: load again only for another host
  useEffect(() => {
    let live = true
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
  }, [ssh])

  const onAction = (alias: string, run: () => Promise<void>, refreshAfter = false) => {
    setBusy(alias)
    run()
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
      .finally(() => setBusy(null))
  }

  const add = async () => {
    const d = destination.trim()
    if (!validDestination(d)) {
      setAddError('Enter a destination like me@build.example.com or me@build.example.com:2222.')
      return
    }
    setAdding(true)
    setAddError(null)
    try {
      await ssh.add(d)
      setDestination('')
      await refresh()
    } catch (e) {
      setAddError(message(e, `Could not add ${d}.`))
    } finally {
      setAdding(false)
    }
  }

  return (
    <>
      <section aria-labelledby="ssh-hosts" className="flex flex-col gap-2">
        <Eyebrow as="h2" id="ssh-hosts" className="px-3">
          SSH hosts
        </Eyebrow>
        {load.kind === 'loading' ? (
          <span className="px-3">
            <Status tone="working">Reading your SSH hosts</Status>
          </span>
        ) : null}
        {load.kind === 'error' ? (
          <p role="alert" className="m-0 px-3">
            <Status tone="danger">{load.message}</Status>
          </p>
        ) : null}
        {load.kind === 'ready' ? (
          <ul aria-label="SSH hosts" className="m-0 list-none border-t border-line p-0">
            {load.hosts.map((entry) => (
              <HostRow
                key={entry.alias}
                ssh={ssh}
                entry={entry}
                status={statuses[entry.alias] ?? idle(entry.alias)}
                busy={busy === entry.alias}
                onAction={onAction}
              />
            ))}
            {load.hosts.length === 0 ? (
              <li className="border-b border-line-subtle p-3 text-ink-muted">
                No hosts in ~/.ssh/config yet. Add one below.
              </li>
            ) : null}
          </ul>
        ) : null}
        {ssh.single ? (
          <Spec as="p" className="m-0 px-3 pt-1">
            This workspace is local-only, so one SSH host can be connected at a time. Sign in to sync to
            connect several.
          </Spec>
        ) : null}
      </section>

      <form
        aria-labelledby="ssh-add"
        className="flex max-w-[640px] flex-col gap-3 px-3"
        onSubmit={(e) => {
          e.preventDefault()
          void add()
        }}
      >
        <Eyebrow as="h2" id="ssh-add">
          Add a host
        </Eyebrow>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="User and host (user@host or user@host:port)" className="flex-[1_1_320px]">
            {(id) => (
              <TextInput
                id={id}
                mono
                autoComplete="off"
                spellCheck={false}
                placeholder="me@build.example.com:22"
                value={destination}
                onChange={(e) => {
                  setDestination(e.target.value)
                  setAddError(null)
                }}
              />
            )}
          </Field>
          <Button type="submit" variant="outline" disabled={adding || !destination.trim()}>
            Add host
          </Button>
        </div>
        <div role="status" className="min-h-5 text-[13px]">
          {addError ? <Status tone="danger">{addError}</Status> : null}
        </div>
      </form>
    </>
  )
}

/** The workspace's runner nodes, read-only: where agents can run now. */
function RunnerNodeList() {
  const state = useAstraState()
  const client = useClient()
  const nodes = runnerNodes(state)
  return (
    <section aria-labelledby="runner-nodes" className="flex flex-col gap-2">
      <Eyebrow as="h2" id="runner-nodes" className="px-3">
        Runner nodes in this workspace
      </Eyebrow>
      <ul aria-label="Runner nodes" className="m-0 list-none border-t border-line p-0">
        {nodes.map((n) => {
          const owner = n.ownerId && n.ownerId !== state.me ? personName(state, n.ownerId) : ''
          const spec = [n.platform ? platformLabel(n.platform) : '', owner.toUpperCase()].filter(Boolean)
          return (
            <li
              key={n.id}
              className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-3 py-1"
            >
              <span className="flex-[1_1_200px]">
                {n.id === client.nodeId ? `${n.name} (this machine)` : n.name}
              </span>
              {spec.length > 0 ? <Spec>{spec.join(' · ')}</Spec> : null}
            </li>
          )
        })}
        {nodes.length === 0 ? (
          <li className="border-b border-line-subtle p-3 text-ink-muted">
            No runner node has joined this workspace yet.
          </li>
        ) : null}
      </ul>
    </section>
  )
}

/** Remote hosts (desktop app): run agents on a machine you reach over SSH. */
export function Remotes() {
  const { ssh } = useHost()
  return (
    <Page header={<AppHeader nav={null} />}>
      <main className="flex min-w-0 max-w-[960px] grow flex-col gap-8 p-8">
        <div className="flex max-w-[640px] flex-col gap-2">
          <Eyebrow>Remote hosts</Eyebrow>
          <h1 className="m-0 text-title">Run agents on a machine you reach over SSH</h1>
          <p className="m-0 text-ink-muted">
            Astra connects with your own ssh command, keys and agent, starts astrad on the host and keeps it
            connected. The host then shows under Runs on when you set up an agent.
          </p>
        </div>
        {ssh ? (
          <SshHosts ssh={ssh} />
        ) : (
          <p className="m-0 max-w-[640px]">
            SSH hosts are added from the desktop app. These runner nodes are already in this workspace.
          </p>
        )}
        <RunnerNodeList />
      </main>
    </Page>
  )
}
