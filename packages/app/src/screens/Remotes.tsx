import {
  astradInstallCommand,
  runnerNodes,
  type SshHostEntry,
  type SshState,
  type SshStatus,
  sshDenied,
  validDestination,
} from '@astra/client'
import { Button, cx, Eyebrow, Field, Spec, SpecStatus, Status, TextInput } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useAstraState, useClient, usePlatform } from '../context'
import { personName, platformLabel } from '../select'
import { type SshApi, sshLive, sshStateLabel, sshStatusOf, useSsh } from '../shared/ssh'
import { CommandWell, SshDeniedHelp } from '../shared/sshHelp'
import { AppHeader, Page } from '../shell/AppHeader'
import { paletteShortcut } from '../shell/CommandPalette'

/** How long building astrad takes, said wherever an install is offered or running. */
export const INSTALL_TIME = 'It builds on the host, which takes about ten minutes the first time.'

/**
 * For a host without astrad: INSTALL ASTRAD, which builds it there and then connects, and the command to do
 * the same by hand. When an install was tried and failed, why comes first.
 */
function InstallHint({ ssh, status }: { ssh: SshApi; status: SshStatus }) {
  const command = astradInstallCommand(status.missing)
  const a = status.alias
  const failed = status.detail && status.detail !== `astrad is not installed on ${a}` ? status.detail : null
  return (
    <div className="flex flex-col gap-2">
      {failed ? <p className="m-0 text-danger">{failed}</p> : null}
      <p className="m-0 text-ink-muted">
        astrad is not installed on {a}. Astra can install it for you, in your home directory there.{' '}
        {INSTALL_TIME}
      </p>
      <div>
        <Button
          variant="outline"
          size="sm"
          disabled={!!ssh.busy[a]}
          aria-label={`Install astrad on ${a}`}
          onClick={() => ssh.connect(a, { install: true })}
        >
          {failed ? 'Try the install again' : 'Install astrad'}
        </Button>
      </div>
      <p className="m-0 text-ink-muted">Or install it there yourself, then connect again:</p>
      <CommandWell command={command} what={`the install command for ${a}`} />
    </div>
  )
}

const STEPS: { state: SshState; label: string }[] = [
  { state: 'connecting', label: 'CONNECTING' },
  { state: 'starting', label: 'STARTING ASTRAD' },
  { state: 'connected', label: 'CONNECTED' },
]

/** Connecting → Starting astrad → Connected, with the current step lit and the ones before it done. */
function Steps({ alias, state }: { alias: string; state: SshState }) {
  const at = STEPS.findIndex((s) => s.state === state)
  return (
    <ol aria-label={`Progress for ${alias}`} className="m-0 flex list-none flex-wrap items-center gap-2 p-0">
      {STEPS.map((step, i) => (
        <li key={step.state} className="flex items-center gap-2" aria-current={i === at ? 'step' : undefined}>
          {i > 0 ? (
            <span aria-hidden="true" className="font-mono text-spec text-ink-muted">
              →
            </span>
          ) : null}
          <SpecStatus tone={i < at ? 'success' : i === at ? 'working' : 'idle'}>{step.label}</SpecStatus>
        </li>
      ))}
    </ol>
  )
}

function HostRow({
  ssh,
  entry,
  status,
  focused,
}: {
  ssh: SshApi
  entry: SshHostEntry
  status: SshStatus
  focused: boolean
}) {
  const state = useAstraState()
  const ref = useRef<HTMLLIElement>(null)
  const { tone, label } = sshStateLabel[status.state]
  const node = state.nodes[entry.nodeId]
  const live = sshLive(status.state)
  const busy = !!ssh.busy[entry.alias]
  const a = entry.alias
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'center' })
  }, [focused])
  return (
    <li
      ref={ref}
      aria-current={focused ? 'true' : undefined}
      className={cx(
        'flex flex-col gap-2 border-b border-line-subtle px-3 py-2',
        focused && 'border-l-2 border-l-signal bg-signal-soft',
      )}
    >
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
                  onClick={() => ssh.disconnect(a, true)}
                >
                  Stop astrad
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                aria-label={`Disconnect ${a}`}
                onClick={() => ssh.disconnect(a, false)}
              >
                Disconnect
              </Button>
            </>
          ) : status.state === 'error' ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Retry ${a}`}
              onClick={() => ssh.connect(a)}
            >
              Retry
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Connect ${a}`}
              onClick={() => ssh.connect(a)}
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
              onClick={() => ssh.remove(a)}
            >
              Remove
            </Button>
          ) : null}
        </span>
      </div>
      {status.state === 'connecting' || status.state === 'starting' ? (
        <Steps alias={a} state={status.state} />
      ) : null}
      {status.state === 'installing' ? <p className="m-0 text-ink-muted">{INSTALL_TIME}</p> : null}
      {status.missing ? (
        <InstallHint ssh={ssh} status={status} />
      ) : status.state === 'error' && sshDenied(status.detail) ? (
        <>
          <p className="m-0 text-danger">{status.detail}</p>
          <SshDeniedHelp destination={a} />
        </>
      ) : status.detail ? (
        <p className={status.state === 'error' ? 'm-0 text-danger' : 'm-0 text-ink-muted'}>{status.detail}</p>
      ) : null}
      {status.state === 'connected' && node ? (
        <Link
          to="/setup/agents"
          title="Set up an agent that runs on this host"
          className="self-start font-mono text-spec uppercase text-signal no-underline hover:underline"
        >
          RUNS ON · {node.name}
        </Link>
      ) : null}
    </li>
  )
}

/** Above this many hosts, a filter box shows over the list. */
const FILTER_FROM = 7

/** Your SSH hosts: connect, disconnect, remove, and add one by hand. */
function SshHosts({ ssh, focus }: { ssh: SshApi; focus?: string }) {
  const [destination, setDestination] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [filter, setFilter] = useState('')
  const { load } = ssh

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
    } catch (e) {
      setAddError(e instanceof Error && e.message ? e.message : `Could not add ${d}.`)
    } finally {
      setAdding(false)
    }
  }

  // Hosts with a session (or a failure to look at) first; the rest keep their order. One keyed array in one
  // list, so a row keeps its element when it moves between the two groups.
  const hosts = load.kind === 'ready' ? load.hosts : []
  const active = hosts.filter((h) => sshStatusOf(ssh, h.alias).state !== 'idle')
  const needle = filter.trim().toLowerCase()
  const rest = hosts.filter(
    (h) => sshStatusOf(ssh, h.alias).state === 'idle' && (!needle || h.alias.toLowerCase().includes(needle)),
  )
  const heading = (key: string, text: string) => (
    <li key={key} role="presentation" className="border-b border-line-subtle px-3 pt-3 pb-1">
      <Spec>{text}</Spec>
    </li>
  )
  const row = (entry: SshHostEntry) => (
    <HostRow
      key={entry.alias}
      ssh={ssh}
      entry={entry}
      status={sshStatusOf(ssh, entry.alias)}
      focused={entry.alias === focus}
    />
  )

  return (
    <>
      <section aria-labelledby="ssh-hosts" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-end justify-between gap-3 px-3">
          <Eyebrow as="h2" id="ssh-hosts">
            SSH hosts
          </Eyebrow>
          {hosts.length >= FILTER_FROM ? (
            <TextInput
              aria-label="Filter hosts"
              mono
              autoComplete="off"
              spellCheck={false}
              placeholder="Filter hosts"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="w-[240px]"
            />
          ) : null}
        </div>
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
            {[
              ...(active.length > 0 ? [heading('h-active', `Active · ${active.length}`)] : []),
              ...active.map(row),
              ...(active.length > 0 && rest.length > 0 ? [heading('h-rest', 'Available')] : []),
              ...rest.map(row),
            ]}
            {hosts.length === 0 ? (
              <li className="border-b border-line-subtle p-3 text-ink-muted">
                No hosts in ~/.ssh/config yet. Add one below.
              </li>
            ) : needle && rest.length === 0 ? (
              <li className="border-b border-line-subtle p-3 text-ink-muted">
                No host matches {filter.trim()}.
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
export function Remotes({ focus }: { focus?: string } = {}) {
  const ssh = useSsh()
  const { platform } = usePlatform()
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
          {ssh ? (
            <Spec as="p" className="m-0">
              From any screen: {paletteShortcut(platform === 'mac' || platform === 'ios')}, then type ssh to
              connect, switch or disconnect a host.
            </Spec>
          ) : null}
        </div>
        {ssh ? (
          <SshHosts ssh={ssh} focus={focus} />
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
