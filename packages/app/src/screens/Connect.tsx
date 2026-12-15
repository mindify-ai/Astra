import {
  type Adapter,
  type AgentConnection,
  ANTHROPIC_API_KEY,
  agentSecretEnvVar,
  BUILTIN_AGENT_ID,
  type CommandOutcome,
  type CommandPolicy,
  connectAgent,
  creditSpendable,
  DEFAULT_CREDIT_MODELS,
  defaultRunner,
  disconnectAgent,
  formatCommandLine,
  type Id,
  isMember,
  missionsUsingAgent,
  parseCommandLine,
  type RunnerNode,
  runnerNodes,
  speaksAcp,
  testAgent,
  VIORANT_RUN_KEY,
  viorantEndpointProblem,
} from '@astra/client'
import {
  Badge,
  Button,
  buttonClass,
  cx,
  Eyebrow,
  Field,
  Fieldset,
  inlineLinkClass,
  Radio,
  Segmented,
  Select,
  Spec,
  Status,
  TextInput,
  UnderlineTabs,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { useAstraState, useClient, useHost } from '../context'
import { CreditMeter, offerWords, useCredit } from '../credit'
import { agentCatalog, personName, platformLabel } from '../select'
import { AppHeader, Page } from '../shell/AppHeader'
import { AgentTypesSection } from './AgentTypes'
import { McpServersSection } from './McpServers'
import { SkillsSection } from './Skills'

/** The tabs of the Agents screen; `?tab=` opens one. */
export type AgentsTab = 'agents' | 'types' | 'skills' | 'mcp'

export const AGENTS_TABS: { value: AgentsTab; label: string }[] = [
  { value: 'agents', label: 'Agents' },
  { value: 'types', label: 'Agent types' },
  { value: 'skills', label: 'Skills' },
  { value: 'mcp', label: 'MCP servers' },
]

export const agentsTab = (v: unknown): AgentsTab | undefined =>
  v === 'agents' || v === 'types' || v === 'skills' || v === 'mcp' ? v : undefined

type Kind = 'all' | AgentConnection['category']

const kinds: { value: Kind; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'codingAgent', label: 'Coding' },
  { value: 'harness', label: 'Frameworks' },
  { value: 'local', label: 'Local' },
  { value: 'protocol', label: 'Protocols' },
]

/** An agent that is set up somewhere: connected, being set up, or connected on a node that is offline. */
const isSetUp = (a: AgentConnection) => a.status !== 'notConnected'

const defaultAdapter = (a: AgentConnection): Adapter => {
  if (a.adapter?.type === 'acp' || a.adapter?.type === 'command') {
    // Read back through the parser, so empty arguments a stray space left are dropped when it is saved again,
    // and an ACP server saved as a plain command (`opencode acp`) is shown, and saved, as ACP.
    const { command, args } = parseCommandLine(formatCommandLine(a.adapter.command, a.adapter.args))
    return { type: speaksAcp(command, args) ? 'acp' : a.adapter.type, command, args }
  }
  if (a.adapter) return a.adapter
  if (a.category === 'local') return { type: 'builtin', provider: 'auto', model: null }
  if (a.transport.toLowerCase().includes('endpoint') || a.transport.toLowerCase().includes('url'))
    return { type: 'langgraph', endpoint: 'http://localhost:2024', graph: '' }
  return { type: 'command', command: '', args: [] }
}

function AgentStatus({ agent }: { agent: AgentConnection }) {
  if (agent.status === 'connected') return <Status tone="success">Connected</Status>
  if (agent.status === 'offline') return <Status tone="idle">Offline</Status>
  if (agent.status === 'settingUp') return <Status tone="working">Setting up</Status>
  return <Status tone="idle">Not connected</Status>
}

/** One agent: a single line to click, with what it is and where it runs under its name. */
function AgentRow({
  agent,
  selected,
  recommended,
  onSelect,
}: {
  agent: AgentConnection
  selected: boolean
  recommended?: boolean
  onSelect: () => void
}) {
  const state = useAstraState()
  const client = useClient()
  const where =
    isSetUp(agent) && agent.nodeId && agent.nodeId !== client.nodeId
      ? `on ${state.nodes[agent.nodeId]?.name ?? agent.nodeId}`
      : null
  return (
    <li className="border-b border-line-subtle">
      <button
        type="button"
        aria-label={agent.name}
        aria-pressed={selected}
        onClick={onSelect}
        className={cx(
          'flex min-h-14 w-full flex-wrap items-center gap-x-4 gap-y-1 border-0 px-3 py-2 text-left text-ink',
          selected ? 'bg-signal-soft' : 'bg-transparent hover:bg-surface-raised',
        )}
      >
        <span className="flex min-w-0 grow basis-60 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{agent.name}</span>
            {recommended ? <Badge>Recommended</Badge> : null}
          </span>
          <span className="text-[13px] leading-5 text-ink-muted">
            {[agent.vendor, agent.transport, where].filter(Boolean).join(' · ')}
          </span>
        </span>
        {isSetUp(agent) ? <AgentStatus agent={agent} /> : <Spec>Set up →</Spec>}
      </button>
    </li>
  )
}

type Note = { tone: 'working' | 'success' | 'danger'; text: string }

/**
 * The runner nodes an agent can run on: this machine (the desktop app) first, then the workspace's other
 * nodes (`astrad` on a server, teammates' desktops). An agent's node that never announced itself still shows.
 */
function useRunnerOptions(agentNodeId: Id | null): RunnerNode[] {
  const state = useAstraState()
  const client = useClient()
  return useMemo(() => {
    const nodes = runnerNodes(state)
    const local = nodes.filter((n) => n.id === client.nodeId)
    const rest = nodes.filter((n) => n.id !== client.nodeId)
    const known = agentNodeId === null || nodes.some((n) => n.id === agentNodeId)
    const unknown: RunnerNode[] = known
      ? []
      : [{ kind: 'node', id: agentNodeId, name: agentNodeId, ownerId: '', platform: '', startedAt: '' }]
    return [...local, ...rest, ...unknown]
  }, [state, client.nodeId, agentNodeId])
}

function RunnerChoice({ node, isLocal }: { node: RunnerNode; isLocal: boolean }) {
  const state = useAstraState()
  const owner = node.ownerId && node.ownerId !== state.me ? personName(state, node.ownerId) : ''
  const spec = [node.platform ? platformLabel(node.platform) : '', owner.toUpperCase()].filter(Boolean)
  return (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span>{isLocal ? 'This machine' : node.name}</span>
      {spec.length > 0 ? <Spec>{spec.join(' · ')}</Spec> : null}
    </span>
  )
}

/** Keyed by agent id, so a status update from the node does not reset what you are typing. */
function SetupForm({ agent }: { agent: AgentConnection }) {
  const client = useClient()
  const state = useAstraState()
  const host = useHost()
  const nodes = useRunnerOptions(agent.nodeId)
  const [name, setName] = useState(agent.name)
  const [adapter, setAdapter] = useState<Adapter>(() => defaultAdapter(agent))
  // The command line as typed (spaces and all); the adapter holds it parsed.
  const [commandLine, setCommandLine] = useState(() =>
    adapter.type === 'acp' || adapter.type === 'command'
      ? formatCommandLine(adapter.command, adapter.args)
      : '',
  )
  // Until you pick one: where it runs now, else the default (nodes may arrive after the form opens).
  const [picked, setNodeId] = useState<Id | null>(null)
  const nodeId = picked ?? (nodes.length === 0 ? null : (agent.nodeId ?? defaultRunner(state, client.nodeId)))
  const [policy, setPolicy] = useState<CommandPolicy>(agent.commandPolicy)
  const [note, setNote] = useState<Note | null>(null)
  // A Viorant run key typed here goes to this machine's keychain, never into an op. Cleared once saved.
  const [runKey, setRunKey] = useState('')
  const [keySaved, setKeySaved] = useState(false)
  // Your own Anthropic key for the built-in agent goes the same way: this machine's keychain, never an op.
  const [ownKeyText, setOwnKeyText] = useState('')
  const credit = useCredit()
  // Disconnecting asks first: it stops what the agent is doing.
  const [confirming, setConfirming] = useState(false)
  const using = useMemo(() => missionsUsingAgent(state, agent.id).length, [state, agent.id])
  const canDisconnect = agent.status === 'connected' || agent.status === 'settingUp'
  const secrets = host.agentSecrets
  const needsKey = adapter.type === 'viorant'
  // The runner node refuses these too; this only says why before anything is sent.
  const endpointProblem = adapter.type === 'viorant' ? viorantEndpointProblem(adapter.endpoint) : null
  /** A key can be typed here only for an agent that runs on this machine (the desktop app). */
  const keyHere = needsKey && !!secrets && !!nodeId && nodeId === client.nodeId
  /** The built-in agent's key field: the same rule, on this machine only. */
  const ownKeyHere = adapter.type === 'opencode' && !!secrets && !!nodeId && nodeId === client.nodeId
  const models = credit.balance?.models.length
    ? credit.balance.models
    : credit.offer?.models.length
      ? credit.offer.models
      : DEFAULT_CREDIT_MODELS
  const defaultModel = models.find((m) => m.default)?.id ?? models[0]?.id ?? ''
  const forgetOwnKey = async () => {
    if (!secrets) return
    try {
      await secrets.set(ANTHROPIC_API_KEY, '')
      credit.refresh()
      setNote({ tone: 'success', text: 'Key forgotten. The agent uses Astra credit from its next session.' })
    } catch (e) {
      setNote({
        tone: 'danger',
        text: `Could not forget the key: ${e instanceof Error ? e.message : String(e)}`,
      })
    }
  }
  useEffect(() => {
    if (!needsKey || !secrets) return
    let live = true
    secrets
      .has(VIORANT_RUN_KEY)
      .then((has) => live && setKeySaved(has))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [needsKey, secrets])
  const hasServer = nodes.some((n) => n.id !== client.nodeId)
  /** A node's name for messages; null for this machine. */
  const remoteName = (id: Id | null) =>
    !id || id === client.nodeId ? null : (nodes.find((n) => n.id === id)?.name ?? id)

  const report = (o: CommandOutcome | null, node: Id | null, okText: string) => {
    const remote = remoteName(node)
    setNote(
      o === null
        ? {
            tone: 'danger',
            text: remote
              ? `${remote} did not answer. Is it running and online?`
              : 'This machine did not answer. Is Astra running here?',
          }
        : o.ok
          ? { tone: 'success', text: okText }
          : { tone: 'danger', text: o.error ?? 'Could not connect.' },
    )
  }
  const save = async () => {
    if (!nodeId || endpointProblem) return
    const remote = remoteName(nodeId)
    if (keyHere && secrets && runKey.trim()) {
      try {
        await secrets.set(VIORANT_RUN_KEY, runKey)
      } catch (e) {
        setNote({
          tone: 'danger',
          text: `Could not save the key: ${e instanceof Error ? e.message : String(e)}`,
        })
        return
      }
      setRunKey('')
      setKeySaved(true)
    }
    if (ownKeyHere && secrets && ownKeyText.trim()) {
      try {
        await secrets.set(ANTHROPIC_API_KEY, ownKeyText)
      } catch (e) {
        setNote({
          tone: 'danger',
          text: `Could not save the key: ${e instanceof Error ? e.message : String(e)}`,
        })
        return
      }
      setOwnKeyText('')
      credit.refresh()
    }
    setNote({ tone: 'working', text: checkingText(adapter, name) })
    report(
      await connectAgent(
        client,
        agent.id,
        // The vendor and transport go along, so an earlier Astra Agent row is saved as it is shown.
        { name, adapter, nodeId, commandPolicy: policy, vendor: agent.vendor, transport: agent.transport },
        agent,
      ),
      nodeId,
      remote ? `Connected on ${remote}` : 'Connected',
    )
  }
  // Tests the agent where it runs now (as last connected), not where the form would move it.
  const test = async () => {
    const node = agent.nodeId ?? nodeId
    const remote = remoteName(node)
    setNote({ tone: 'working', text: checkingText(adapter, name) })
    report(
      await testAgent(client, agent.id),
      node,
      remote ? `Reachable from ${remote}` : 'Reachable from this machine',
    )
  }

  const disconnect = async () => {
    setConfirming(false)
    const remote = remoteName(agent.nodeId ?? nodeId)
    setNote({ tone: 'working', text: 'Disconnecting' })
    const o = await disconnectAgent(client, agent.id)
    setNote(
      o === null
        ? {
            tone: 'danger',
            text: `${remote ?? 'This machine'} did not answer. ${agent.name} is marked not connected; its sessions there stop when it is back.`,
          }
        : o.ok
          ? { tone: 'success', text: 'Disconnected' }
          : { tone: 'danger', text: o.error ?? 'Could not disconnect.' },
    )
  }

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Spec>{kindLabel(agent)}</Spec>
          <AgentStatus agent={agent} />
        </div>
        <h2 className="m-0 text-title">{agent.name}</h2>
        {intro(agent, adapter.type) ? (
          <p className="m-0 text-[13px] text-ink-muted">{intro(agent, adapter.type)}</p>
        ) : null}
      </div>

      {adapter.type === 'langgraph' ? (
        <>
          <Field label="Endpoint">
            {(id) => (
              <TextInput
                id={id}
                mono
                value={adapter.endpoint}
                onChange={(e) => setAdapter({ ...adapter, endpoint: e.target.value })}
              />
            )}
          </Field>
          <Field label="Graph">
            {(id) => (
              <TextInput
                id={id}
                mono
                value={adapter.graph}
                onChange={(e) => setAdapter({ ...adapter, graph: e.target.value })}
              />
            )}
          </Field>
        </>
      ) : null}
      {adapter.type === 'viorant' ? (
        <>
          <Field label="Endpoint">
            {(id) => (
              <TextInput
                id={id}
                mono
                value={adapter.endpoint}
                aria-invalid={endpointProblem ? true : undefined}
                onChange={(e) => setAdapter({ ...adapter, endpoint: e.target.value })}
              />
            )}
          </Field>
          {endpointProblem ? <Status tone="danger">{endpointProblem}</Status> : null}
          {keyHere ? (
            <div className="flex flex-col gap-1.5">
              <Field label="Run key">
                {(id) => (
                  <TextInput
                    id={id}
                    mono
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      keySaved
                        ? 'Saved. Type a new key to replace it'
                        : 'Shown in Hub or vio when you deployed'
                    }
                    value={runKey}
                    onChange={(e) => setRunKey(e.target.value)}
                  />
                )}
              </Field>
              {keySaved ? <Status tone="success">Key saved on this machine</Status> : null}
            </div>
          ) : (
            <Spec as="p" className="m-0">
              Set {agentSecretEnvVar(VIORANT_RUN_KEY)} on {remoteName(nodeId) ?? 'the runner node'}, then
              restart it. The key never leaves that machine.
            </Spec>
          )}
        </>
      ) : null}
      {adapter.type === 'astraAgent' ? (
        <div className="flex flex-col gap-1.5">
          <p className="m-0 text-ink-muted">
            Astra Agent runs on Astra Cloud. Mindify AI hosts it and keeps its key, so there is nothing to set
            up. It comes with Astra Member and its free trial, for the Astra account{' '}
            {remoteName(nodeId) ?? 'this machine'} is signed in to.
          </p>
          {isMember(state) ? null : (
            <Link to="/settings" className={inlineLinkClass}>
              Start the free trial in Settings →
            </Link>
          )}
        </div>
      ) : null}
      {adapter.type === 'acp' || adapter.type === 'command' ? (
        <>
          <Field label="Command">
            {(id) => (
              <TextInput
                id={id}
                mono
                value={commandLine}
                placeholder={adapter.type === 'acp' ? 'opencode acp' : 'my-agent --once'}
                onChange={(e) => {
                  setCommandLine(e.target.value)
                  const { command, args } = parseCommandLine(e.target.value)
                  // An ACP server can only be spoken to over ACP.
                  const type = speaksAcp(command, args) ? 'acp' : adapter.type
                  setAdapter({ type, command, args })
                }}
              />
            )}
          </Field>
        </>
      ) : null}
      {adapter.type === 'opencode' ? (
        <>
          <Field label="Model">
            {(id) => (
              <Select
                id={id}
                value={adapter.model ?? defaultModel}
                onChange={(e) =>
                  setAdapter({ ...adapter, model: e.target.value === defaultModel ? null : e.target.value })
                }
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Fieldset legend="Paid by">
            {ownKeyHere && credit.ownKey ? (
              <>
                <Status tone="success">Your Anthropic key, saved on this machine</Status>
                <p className="m-0 text-[13px] text-ink-muted">
                  Anthropic bills you directly. Astra credit is not used while a key is saved.
                </p>
              </>
            ) : credit.balance ? (
              <>
                <CreditMeter balance={credit.balance} className="pb-2" />
                {creditSpendable(credit.balance) ? null : credit.balance.paused ? null : (
                  <Status tone="needsYou">
                    Astra credit is used up. Add your own Anthropic key, or become an Astra Member.
                  </Status>
                )}
              </>
            ) : host.account && host.account.person === null ? (
              <p className="m-0 text-[13px] text-ink-muted">
                {credit.offer ? (
                  <>
                    <Link to="/signin" className={inlineLinkClass}>
                      Sign in with an Astra account
                    </Link>{' '}
                    for {offerWords(credit.offer)}, no card. Or use your own Anthropic key.
                  </>
                ) : (
                  'Your own Anthropic key. Astra credit is not offered on this sync server.'
                )}
              </p>
            ) : (
              <p className="m-0 text-[13px] text-ink-muted">
                {ownKeyHere
                  ? 'Your own Anthropic key.'
                  : 'Astra credit of the account its runner node is signed in with.'}
              </p>
            )}
            {ownKeyHere ? (
              <>
                <Field label="Your Anthropic API key (optional)">
                  {(id) => (
                    <TextInput
                      id={id}
                      mono
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={credit.ownKey ? 'Saved. Type a new key to replace it' : 'sk-ant-…'}
                      value={ownKeyText}
                      onChange={(e) => setOwnKeyText(e.target.value)}
                    />
                  )}
                </Field>
                <Spec as="p" className="m-0">
                  Kept in this machine’s keychain. It goes to Anthropic only, never to Astra.
                </Spec>
                {credit.ownKey ? (
                  <Button variant="text" size="sm" className="self-start" onClick={() => void forgetOwnKey()}>
                    Forget the key
                  </Button>
                ) : null}
              </>
            ) : (
              <Spec as="p" className="m-0">
                To pay with your own key there, set {agentSecretEnvVar(ANTHROPIC_API_KEY)} on{' '}
                {remoteName(nodeId) ?? 'the runner node'}, then restart it.
              </Spec>
            )}
          </Fieldset>
        </>
      ) : null}
      {adapter.type === 'builtin' ? (
        <>
          <Field label="Model">
            {(id) => (
              <Select
                id={id}
                value={adapter.provider}
                onChange={(e) =>
                  setAdapter({ ...adapter, provider: e.target.value as 'auto' | 'cloud' | 'local' })
                }
              >
                <option value="auto">Claude online, local model offline</option>
                <option value="cloud">Claude only</option>
                <option value="local">Local model only</option>
              </Select>
            )}
          </Field>
          <Field label="Local model (Ollama, LM Studio or llama.cpp)">
            {(id) => (
              <TextInput
                id={id}
                mono
                placeholder="Detected automatically"
                value={adapter.model ?? ''}
                onChange={(e) => setAdapter({ ...adapter, model: e.target.value || null })}
              />
            )}
          </Field>
        </>
      ) : null}

      <Fieldset legend="Runs on">
        {nodes.length > 1
          ? nodes.map((n) => (
              <Radio key={n.id} name="runs-on" checked={nodeId === n.id} onChange={() => setNodeId(n.id)}>
                <RunnerChoice node={n} isLocal={n.id === client.nodeId} />
              </Radio>
            ))
          : null}
        {nodes.length === 1 && nodes[0] ? (
          <p className="m-0">
            <RunnerChoice node={nodes[0]} isLocal={nodes[0].id === client.nodeId} />
          </p>
        ) : null}
        {nodes.length === 0 ? (
          <p className="m-0 text-ink-muted">
            No runner node has joined this workspace yet. Open the desktop app signed in to it, or run astrad
            on your server.
          </p>
        ) : null}
      </Fieldset>
      {confirming && canDisconnect ? (
        <div className="flex flex-col gap-3 border border-line bg-surface-raised p-4">
          <p className="m-0">
            {using > 0
              ? `${agent.name} is working in ${using} ${using === 1 ? 'mission' : 'missions'}. Its sessions stop and its pending approvals are denied. The missions stay: switch them to another agent, or connect it again, to carry on.`
              : `No mission is using ${agent.name}. Its setup stays, so you can connect it again.`}
          </p>
          <div className="flex flex-wrap gap-3">
            <Button variant="outline" onClick={disconnect}>
              Disconnect {agent.name}
            </Button>
            <Button variant="text" onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={!nodeId || !!endpointProblem}>
            {agent.status === 'connected' ? 'Save changes' : 'Connect agent'}
          </Button>
          {agent.status === 'connected' ? (
            <Button variant="outline" onClick={test} disabled={!nodeId}>
              Test
            </Button>
          ) : null}
          {canDisconnect ? (
            <Button variant="text" onClick={() => setConfirming(true)}>
              Disconnect
            </Button>
          ) : null}
        </div>
      )}
      <div role="status" className="min-h-5 text-[13px]">
        {note ? <Status tone={note.tone}>{note.text}</Status> : null}
      </div>
      <details className="group border-t border-line pt-4">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 text-label uppercase text-ink-muted hover:text-ink">
          <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">
            ›
          </span>
          More options
        </summary>
        <div className="flex flex-col gap-5 pt-4">
          <Field label="Name in Astra">
            {(id) => <TextInput id={id} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          {adapter.type === 'acp' || adapter.type === 'command' ? (
            <Field label="Speaks">
              {(id) => (
                <Select
                  id={id}
                  value={adapter.type}
                  onChange={(e) => setAdapter({ ...adapter, type: e.target.value as 'acp' | 'command' })}
                >
                  <option value="acp">Agent Client Protocol (a session over stdio)</option>
                  <option value="command">Plain command (the prompt on stdin, once per message)</option>
                </Select>
              )}
            </Field>
          ) : null}
          <Field label="Before it runs a command">
            {(id) => (
              <Select id={id} value={policy} onChange={(e) => setPolicy(e.target.value as CommandPolicy)}>
                <option value="askMe">Ask me</option>
                <option value="askSteerers">Ask anyone who can steer</option>
                <option value="auto">Run without asking</option>
              </Select>
            )}
          </Field>
          {!hasServer ? (
            <Spec as="p" className="m-0">
              {host.ssh
                ? 'To run agents on your own server, add it as an SSH host, or start astrad there signed in to this workspace.'
                : 'To run agents on your own server, start astrad there signed in to this workspace.'}
            </Spec>
          ) : null}
          {host.ssh ? (
            <Link to="/remotes" className={buttonClass('text', 'sm', 'self-start')}>
              ADD SSH HOST
            </Link>
          ) : null}
        </div>
      </details>
      <Spec as="p" className="m-0">
        Your keys stay on the machine the agent runs on. Astra never sees them.
      </Spec>
    </form>
  )
}

/** What CONNECT and TEST are checking while they run: the node does real work, which can take a while. */
function checkingText(adapter: Adapter, name: string): string {
  switch (adapter.type) {
    case 'acp':
      return `Starting ${name} to check it answers. The first run of an npx bridge can take a minute.`
    case 'langgraph':
      return 'Checking the server is up and has the graph'
    case 'viorant':
      return 'Checking the agent answers'
    case 'opencode':
      return 'Checking OpenCode and how it is paid for'
    case 'astraAgent':
      return 'Asking Astra Cloud whether Astra Agent is yours to run'
    default:
      return 'Checking'
  }
}

/** Where an agent sits in the list to add from: Astra Code, then Astra Agent, then the rest as they come. */
function firstness(agent: AgentConnection): number {
  return agent.id === BUILTIN_AGENT_ID ? 2 : agent.adapter?.type === 'astraAgent' ? 1 : 0
}

/** "CODING AGENT · ANTHROPIC". */
function kindLabel(agent: AgentConnection): string {
  const kind =
    agent.id === BUILTIN_AGENT_ID || agent.category === 'local' || agent.adapter?.type === 'astraAgent'
      ? 'BUILT IN'
      : agent.category === 'codingAgent'
        ? 'CODING AGENT'
        : agent.category === 'harness'
          ? 'FRAMEWORK'
          : 'PROTOCOL'
  return `${kind} · ${agent.vendor.toUpperCase()}`
}

/** One sentence on what connecting this agent takes. */
function intro(agent: AgentConnection, type: Adapter['type']): string {
  switch (type) {
    case 'opencode':
      return 'Astra’s own coding agent. Pick a model and connect: it runs on Astra credit, or your own Anthropic key.'
    case 'astraAgent':
      // The form says it all: nothing to set up.
      return ''
    case 'viorant':
      return 'A hosted agent. Give its endpoint and run key, then connect.'
    case 'langgraph':
      return 'An agent behind an endpoint. Give its address and graph, then connect.'
    case 'builtin':
      return 'Claude when you are online, a model on this machine when you are not. Nothing to install.'
    case 'acp':
    case 'command':
      return `${agent.name === 'Custom command' ? 'Any program' : agent.name} on the runner node. Check the command, then connect.`
    default:
      return 'Fill in what it needs, then connect.'
  }
}

/**
 * 3 · Agents. One tab at a time: the agents themselves (yours first, then a searchable list to add from, with the
 * built-in Astra Code and Astra Agent first), agent types, skills and MCP servers. Clicking an agent opens its setup beside the
 * list; only what connecting needs is shown, the rest is under MORE OPTIONS.
 */
export function Connect({ tab: initialTab }: { tab?: AgentsTab } = {}) {
  const state = useAstraState()
  const agents = useMemo(() => agentCatalog(state.agents), [state.agents])
  const [tab, setTab] = useState<AgentsTab>(initialTab ?? 'agents')
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<Kind>('all')
  const mine = agents.filter(isSetUp)
  const builtin = agents.find((a) => a.id === BUILTIN_AGENT_ID)
  // The built-in agent while it is not set up, else your first agent, else the first there is.
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      (builtin && !isSetUp(builtin) ? builtin.id : undefined) ??
      agents.find(isSetUp)?.id ??
      agents[0]?.id ??
      '',
  )
  const selected = agents.find((a) => a.id === selectedId)
  const words = query.trim().toLowerCase()
  const available = agents
    .filter((a) => !isSetUp(a))
    .filter((a) => kind === 'all' || a.category === kind)
    .filter((a) => !words || [a.name, a.vendor, a.transport].some((t) => t.toLowerCase().includes(words)))
    // Astra's own agents first: they need no key.
    .sort((a, b) => firstness(b) - firstness(a))
  const custom = agents.find((a) => a.id === 'a-custom')

  return (
    <Page
      header={
        <AppHeader
          repoSelect
          nav={null}
          actions={
            <Link to="/" className={buttonClass('primary', 'sm')}>
              CONTINUE →
            </Link>
          }
        />
      }
    >
      <div className="flex grow flex-wrap">
        <main className="flex min-w-0 flex-[999_1_560px] flex-col gap-6 p-8">
          <div className="flex max-w-[640px] flex-col gap-2">
            <Eyebrow>Agents</Eyebrow>
            <h1 className="m-0 text-title">Your agents</h1>
            <p className="m-0 text-ink-muted">
              Pick an agent, set it up on the right, and connect. Each one runs where you put it and keeps its
              keys there.
            </p>
          </div>
          <div className="max-w-[720px]">
            <UnderlineTabs options={AGENTS_TABS} value={tab} onChange={setTab} />
          </div>

          {tab === 'agents' ? (
            <>
              <section aria-labelledby="agents-mine" className="flex flex-col gap-2">
                <Eyebrow as="h2" id="agents-mine" className="px-3">
                  Connected · {mine.filter((a) => a.status === 'connected').length}
                </Eyebrow>
                {mine.length > 0 ? (
                  <ul className="m-0 list-none border-t border-line p-0">
                    {mine.map((a) => (
                      <AgentRow
                        key={a.id}
                        agent={a}
                        selected={a.id === selectedId}
                        onSelect={() => setSelectedId(a.id)}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="m-0 border-t border-line px-3 pt-3 text-ink-muted">
                    No agent yet. Astra Code and Astra Agent below need no key: pick one and connect.
                  </p>
                )}
              </section>

              <section aria-labelledby="agents-add" className="flex flex-col gap-3">
                <Eyebrow as="h2" id="agents-add" className="px-3">
                  Add an agent
                </Eyebrow>
                <div className="flex flex-wrap items-end gap-3 px-3">
                  <Field label="Find an agent" className="min-w-0 flex-[1_1_220px]">
                    {(id) => (
                      <TextInput
                        id={id}
                        type="search"
                        placeholder="Name, vendor or how it connects"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                      />
                    )}
                  </Field>
                  <fieldset className="m-0 min-w-0 flex-[1_1_360px] border-0 p-0">
                    <legend className="sr-only">Kind of agent</legend>
                    <Segmented options={kinds} value={kind} onChange={setKind} />
                  </fieldset>
                </div>
                {available.length > 0 ? (
                  <ul className="m-0 list-none border-t border-line p-0">
                    {available.map((a) => (
                      <AgentRow
                        key={a.id}
                        agent={a}
                        selected={a.id === selectedId}
                        recommended={a.id === BUILTIN_AGENT_ID}
                        onSelect={() => setSelectedId(a.id)}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="m-0 border-t border-line px-3 pt-3 text-ink-muted">
                    {words ? `No agent matches “${query.trim()}”.` : 'Every agent of this kind is set up.'}{' '}
                    {custom ? (
                      <button
                        type="button"
                        className={inlineLinkClass}
                        onClick={() => {
                          setQuery('')
                          setKind('all')
                          setSelectedId(custom.id)
                        }}
                      >
                        Run any program as a custom command →
                      </button>
                    ) : null}
                  </p>
                )}
              </section>
            </>
          ) : null}
          {tab === 'types' ? <AgentTypesSection /> : null}
          {tab === 'skills' ? <SkillsSection /> : null}
          {tab === 'mcp' ? <McpServersSection /> : null}
        </main>
        {tab === 'agents' ? (
          <aside
            aria-label={selected ? `Set up ${selected.name}` : 'Set up'}
            className="box-border flex-[1_1_360px] border-l border-line bg-surface-alt px-6 py-8"
          >
            {selected ? <SetupForm key={selected.id} agent={selected} /> : null}
          </aside>
        ) : null}
      </div>
    </Page>
  )
}
