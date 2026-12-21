import {
  type Adapter,
  type AgentConnection,
  type AgentSecretName,
  ANTHROPIC_API_KEY,
  type AstraAgentProvider,
  acpServerFor,
  agentSecretEnvVar,
  type CommandOutcome,
  type CommandPolicy,
  connectAgent,
  DEFAULT_CREDIT_MODELS,
  defaultRunner,
  disconnectAgent,
  formatCommandLine,
  formatCredit,
  type Id,
  isMember,
  missionsUsingAgent,
  OPENAI_API_KEY,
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
import { useCredit } from '../credit'
import { ASTRA_CLOUD_AGENT_ID, agentCatalog, personName, platformLabel } from '../select'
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
  // A row from before Astra Agent's provider choice has neither field: it ran on `auto`.
  if (a.adapter?.type === 'astraAgent')
    return { type: 'astraAgent', provider: a.adapter.provider ?? 'auto', model: a.adapter.model ?? null }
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
            {recommended ? <Badge>Default</Badge> : null}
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

/** A key an agent's setup takes: typed here, it goes to this machine's keychain and never into an op. */
interface KeyField {
  name: AgentSecretName
  label: string
  placeholder: string
}

const RUN_KEY: KeyField = {
  name: VIORANT_RUN_KEY,
  label: 'Run key',
  placeholder: 'Shown in Hub or vio when you deployed',
}
/** Astra Agent's own keys, in the order it uses them. Both are optional: without either, Astra credit pays. */
const ASTRA_AGENT_KEYS: KeyField[] = [
  { name: ANTHROPIC_API_KEY, label: 'Anthropic API key', placeholder: 'Optional · sk-ant-…' },
  { name: OPENAI_API_KEY, label: 'OpenAI API key', placeholder: 'Optional · sk-…' },
]

/** The keys a setup takes: Astra Agent's are those of its provider (both on automatic). */
function keyFieldsFor(adapter: Adapter): KeyField[] {
  if (adapter.type === 'viorant') return [RUN_KEY]
  if (adapter.type !== 'astraAgent') return []
  return ASTRA_AGENT_KEYS.filter(
    (f) =>
      adapter.provider === 'auto' ||
      (adapter.provider === 'anthropic' && f.name === ANTHROPIC_API_KEY) ||
      (adapter.provider === 'openai' && f.name === OPENAI_API_KEY),
  )
}

/** Astra Agent's providers, as the PROVIDER menu offers them. */
const ASTRA_AGENT_PROVIDERS: { value: AstraAgentProvider; label: string }[] = [
  { value: 'auto', label: 'Automatic: your key, else Astra credit' },
  { value: 'anthropic', label: 'Anthropic, with your API key' },
  { value: 'openai', label: 'OpenAI, with your API key' },
  { value: 'credit', label: 'Astra credit' },
  { value: 'cloud', label: 'Astra Cloud (hosted, works off this machine)' },
]

/** What the MODEL field suggests for OpenAI: its default. */
const MODEL_HINT = { openai: 'gpt-5' } as const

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
  // Keys typed here go to this machine's keychain, never into an op. Cleared once saved.
  const [typedKeys, setTypedKeys] = useState<Partial<Record<AgentSecretName, string>>>({})
  const [savedKeys, setSavedKeys] = useState<Partial<Record<AgentSecretName, boolean>>>({})
  // Disconnecting asks first: it stops what the agent is doing.
  const [confirming, setConfirming] = useState(false)
  const using = useMemo(() => missionsUsingAgent(state, agent.id).length, [state, agent.id])
  const canDisconnect = agent.status === 'connected' || agent.status === 'settingUp'
  const secrets = host.agentSecrets
  // `codex`, `claude` or `gemini` on its own opens a terminal app: offer its ACP server instead.
  const terminalApp =
    adapter.type === 'acp' || adapter.type === 'command' ? acpServerFor(adapter.command, adapter.args) : null
  const terminalLine = terminalApp ? formatCommandLine(terminalApp.command, terminalApp.args) : ''
  const keyFields = keyFieldsFor(adapter)
  // The runner node refuses these too; this only says why before anything is sent.
  const endpointProblem = adapter.type === 'viorant' ? viorantEndpointProblem(adapter.endpoint) : null
  /** A key can be typed here only for an agent that runs on this machine (the desktop app). */
  const keyHere = keyFields.length > 0 && !!secrets && !!nodeId && nodeId === client.nodeId
  useEffect(() => {
    if (!secrets) return
    let live = true
    // Every key the agent type can take, so switching Astra Agent's provider needs no new read.
    const all = adapter.type === 'viorant' ? [RUN_KEY] : adapter.type === 'astraAgent' ? ASTRA_AGENT_KEYS : []
    for (const f of all) {
      secrets
        .has(f.name)
        .then((has) => live && setSavedKeys((k) => ({ ...k, [f.name]: has })))
        .catch(() => {})
    }
    return () => {
      live = false
    }
  }, [adapter.type, secrets])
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
    if (keyHere && secrets) {
      for (const f of keyFields) {
        const value = typedKeys[f.name]?.trim()
        if (!value) continue
        try {
          await secrets.set(f.name, value)
        } catch (e) {
          setNote({
            tone: 'danger',
            text: `Could not save the key: ${e instanceof Error ? e.message : String(e)}`,
          })
          return
        }
        setTypedKeys((k) => ({ ...k, [f.name]: '' }))
        setSavedKeys((k) => ({ ...k, [f.name]: true }))
      }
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
            <KeyInput
              field={RUN_KEY}
              value={typedKeys[RUN_KEY.name] ?? ''}
              saved={!!savedKeys[RUN_KEY.name]}
              onChange={(v) => setTypedKeys((k) => ({ ...k, [RUN_KEY.name]: v }))}
            />
          ) : (
            <Spec as="p" className="m-0">
              Set {agentSecretEnvVar(VIORANT_RUN_KEY)} on {remoteName(nodeId) ?? 'the runner node'}, then
              restart it. The key never leaves that machine.
            </Spec>
          )}
        </>
      ) : null}
      {adapter.type === 'astraAgent' ? (
        <AstraAgentSetup
          adapter={adapter}
          onChange={setAdapter}
          where={remoteName(nodeId) ?? 'this machine'}
          member={isMember(state)}
          keyHere={keyHere}
          keys={keyFields}
          typedKeys={typedKeys}
          savedKeys={savedKeys}
          onKey={(name, v) => setTypedKeys((k) => ({ ...k, [name]: v }))}
          remote={remoteName(nodeId) ?? 'the runner node'}
        />
      ) : null}
      {adapter.type === 'acp' || adapter.type === 'command' ? (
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
      ) : null}
      {terminalApp ? (
        <div className="flex flex-col items-start gap-1.5">
          <p className="m-0 text-body-sm text-ink-muted">
            <code className="font-mono">{commandLine.trim()}</code> opens {terminalApp.app}'s terminal app,
            which can't run without a terminal. Agents talk to Astra over the Agent Client Protocol instead,
            so Astra runs <code className="font-mono">{terminalLine}</code> in its place (with npx when it
            isn't installed).
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setCommandLine(terminalLine)
              setAdapter({ type: 'acp', command: terminalApp.command, args: terminalApp.args })
            }}
          >
            USE {terminalLine}
          </Button>
        </div>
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
    case 'astraAgent':
      return 'Checking which model Astra Agent can use'
    default:
      return 'Checking'
  }
}

/** A write-only key field: a saved key is never shown, only that there is one. */
function KeyInput({
  field,
  value,
  saved,
  onChange,
}: {
  field: KeyField
  value: string
  saved: boolean
  onChange: (value: string) => void
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Field label={field.label}>
        {(id) => (
          <TextInput
            id={id}
            mono
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={saved ? 'Saved. Type a new key to replace it' : field.placeholder}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </Field>
      {saved ? <Status tone="success">Key saved on this machine</Status> : null}
    </div>
  )
}

/**
 * Astra Agent's setup: the provider it runs on, its model, and the keys that provider takes (typed here only for
 * this machine; a remote runner node reads them from its environment).
 */
function AstraAgentSetup({
  adapter,
  onChange,
  where,
  member,
  keyHere,
  keys,
  typedKeys,
  savedKeys,
  onKey,
  remote,
}: {
  adapter: Extract<Adapter, { type: 'astraAgent' }>
  onChange: (a: Adapter) => void
  where: string
  member: boolean
  keyHere: boolean
  keys: KeyField[]
  typedKeys: Partial<Record<AgentSecretName, string>>
  savedKeys: Partial<Record<AgentSecretName, boolean>>
  onKey: (name: AgentSecretName, value: string) => void
  remote: string
}) {
  const credit = useCredit()
  const provider = adapter.provider
  // Astra Cloud is offered where the sync server runs it, or when it is already the choice.
  const providers = ASTRA_AGENT_PROVIDERS.filter(
    (p) => p.value !== 'cloud' || credit.astraAgent || provider === 'cloud',
  )
  // The Claude models: the ones the credit covers, which are also what Jev routes between.
  const claudeModels = credit.offer?.models.length ? credit.offer.models : DEFAULT_CREDIT_MODELS
  const hasKey = (f: KeyField) => !!savedKeys[f.name] || !!typedKeys[f.name]?.trim()
  const lead =
    provider === 'cloud'
      ? `Astra's own coding agent, hosted by Mindify AI on Astra Cloud. Each task goes to Astra Cloud and the answer comes back to the thread; it does not edit the worktree on ${where}. It comes with Astra Member and its free trial.`
      : `Astra's own coding agent, built in. It works in each mission's worktree on ${where}, reading, editing and running commands as its command policy allows.`
  const runsOn =
    provider === 'auto'
      ? (() => {
          const key = ASTRA_AGENT_KEYS.find(hasKey)
          if (key) return `Runs on your ${key.label}`
          return credit.balance
            ? `Runs on Astra credit · ${formatCredit(credit.balance.balanceMicros)} left`
            : null
        })()
      : provider === 'credit' && credit.balance
        ? `${formatCredit(credit.balance.balanceMicros)} of Astra credit left`
        : null
  const setProvider = (next: AstraAgentProvider) =>
    // A model rarely fits another provider: start again from its default.
    onChange({ ...adapter, provider: next, model: next === provider ? adapter.model : null })
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <p className="m-0 text-ink-muted">{lead}</p>
        {runsOn ? (
          <Spec as="p" className="m-0">
            {runsOn}
          </Spec>
        ) : null}
        {member || (provider !== 'credit' && provider !== 'cloud' && provider !== 'auto') ? null : (
          <Link to="/settings" className={inlineLinkClass}>
            {provider === 'cloud'
              ? 'Start the free trial in Settings →'
              : 'Astra Member adds credit every month. See Settings →'}
          </Link>
        )}
      </div>
      <Field label="Provider">
        {(id) => (
          <Select
            id={id}
            value={provider}
            onChange={(e) => setProvider(e.target.value as AstraAgentProvider)}
          >
            {providers.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {provider === 'auto' || provider === 'anthropic' || provider === 'credit' ? (
        <div className="flex flex-col gap-1.5">
          <Field label="Model">
            {(id) => (
              <Select
                id={id}
                value={adapter.model ?? ''}
                onChange={(e) => onChange({ ...adapter, model: e.target.value || null })}
              >
                <option value="">Auto · Jev picks per step</option>
                {claudeModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {adapter.model ? null : (
            <Spec as="p" className="m-0">
              {member
                ? 'Jev picks the Claude model for each step, and when to compact the context'
                : 'Jev routing comes with Astra Member. Until then the default model runs'}
            </Spec>
          )}
        </div>
      ) : provider === 'openai' ? (
        <Field label="Model">
          {(id) => (
            <TextInput
              id={id}
              mono
              placeholder={MODEL_HINT.openai}
              value={adapter.model ?? ''}
              onChange={(e) => onChange({ ...adapter, model: e.target.value.trim() ? e.target.value : null })}
            />
          )}
        </Field>
      ) : null}
      {keys.length === 0 ? null : keyHere ? (
        keys.map((f) => (
          <KeyInput
            key={f.name}
            field={provider === 'auto' ? f : { ...f, placeholder: f.placeholder.replace('Optional · ', '') }}
            value={typedKeys[f.name] ?? ''}
            saved={!!savedKeys[f.name]}
            onChange={(v) => onKey(f.name, v)}
          />
        ))
      ) : (
        <Spec as="p" className="m-0">
          {provider === 'auto' ? 'To use your own key, set ' : 'Set '}
          {keys.map((f) => agentSecretEnvVar(f.name)).join(' or ')} on {remote}, then restart it. The key
          never leaves that machine.
        </Spec>
      )}
    </>
  )
}

/** Where an agent sits in the list to add from: Astra Agent, then the rest as they come. */
function firstness(agent: AgentConnection): number {
  return agent.adapter?.type === 'astraAgent' ? 1 : 0
}

/** "CODING AGENT · ANTHROPIC". */
function kindLabel(agent: AgentConnection): string {
  const kind =
    agent.category === 'local' || agent.adapter?.type === 'astraAgent'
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
 * built-in Astra Agent first), agent types, skills and MCP servers. Clicking an agent opens its setup beside the list;
 * only what connecting needs is shown, the rest is under MORE OPTIONS.
 */
export function Connect({ tab: initialTab }: { tab?: AgentsTab } = {}) {
  const state = useAstraState()
  const agents = useMemo(() => agentCatalog(state.agents), [state.agents])
  const [tab, setTab] = useState<AgentsTab>(initialTab ?? 'agents')
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<Kind>('all')
  const mine = agents.filter(isSetUp)
  const builtin = agents.find((a) => a.id === ASTRA_CLOUD_AGENT_ID)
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
                    No agent yet. Astra Agent below needs no key: pick it and connect.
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
                        recommended={a.id === ASTRA_CLOUD_AGENT_ID}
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
