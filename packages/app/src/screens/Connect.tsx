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
  Button,
  buttonClass,
  cx,
  Eyebrow,
  Field,
  Fieldset,
  inlineLinkClass,
  Radio,
  Select,
  Spec,
  Status,
  TextInput,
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

const sections: { title: string; category: AgentConnection['category'][] }[] = [
  { title: 'Coding agents', category: ['codingAgent'] },
  { title: 'Harnesses and frameworks', category: ['harness'] },
  { title: 'Local models', category: ['local'] },
  { title: 'Open protocols and anything else', category: ['protocol'] },
]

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

function RowStatus({
  agent,
  selected,
  onConnect,
}: {
  agent: AgentConnection
  selected: boolean
  onConnect: () => void
}) {
  if (agent.status === 'connected') return <Status tone="success">Connected</Status>
  if (agent.status === 'offline') return <Status tone="idle">Offline</Status>
  if (agent.status === 'settingUp') return <Status tone="working">Setting up</Status>
  if (selected) return <Status tone="idle">Not connected</Status>
  return (
    <button
      type="button"
      className={buttonClass('outline', 'sm', 'px-3')}
      onClick={onConnect}
      aria-label={`Connect ${agent.name}`}
    >
      CONNECT
    </button>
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
    setNote({ tone: 'working', text: 'Connecting' })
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
    setNote({ tone: 'working', text: 'Testing' })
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
        <Eyebrow>Set up</Eyebrow>
        <h2 className="m-0 text-title">{agent.name}</h2>
        <Spec>
          {agent.vendor} ·{' '}
          {agent.id === BUILTIN_AGENT_ID || adapter.type === 'astraAgent'
            ? 'BUILT IN'
            : agent.category === 'codingAgent'
              ? 'CODING AGENT'
              : agent.category === 'local'
                ? 'BUILT IN'
                : agent.category.toUpperCase()}
        </Spec>
      </div>
      <Field label="Name in Astra">
        {(id) => <TextInput id={id} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>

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
        {nodes.map((n) => (
          <Radio key={n.id} name="runs-on" checked={nodeId === n.id} onChange={() => setNodeId(n.id)}>
            <RunnerChoice node={n} isLocal={n.id === client.nodeId} />
          </Radio>
        ))}
        {nodes.length === 0 ? (
          <p className="m-0 text-ink-muted">
            No runner node has joined this workspace yet. Open the desktop app signed in to it, or run astrad
            on your server.
          </p>
        ) : null}
        {host.ssh ? (
          <Link to="/remotes" className={buttonClass('text', 'sm', 'self-start')}>
            ADD SSH HOST
          </Link>
        ) : null}
      </Fieldset>
      {nodes.length > 0 && !hasServer ? (
        <Spec as="p" className="m-0">
          {host.ssh
            ? 'To run agents on your own server, add it as an SSH host, or start astrad there signed in to this workspace. It shows here.'
            : 'To run agents on your own server, start astrad there signed in to this workspace. It shows here.'}
        </Spec>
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
            Connect agent
          </Button>
          <Button variant="outline" onClick={test} disabled={!nodeId}>
            Test
          </Button>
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
      <Spec as="p" className="m-0 border-t border-line pt-4">
        Your keys stay on this machine. Astra never sees them.
      </Spec>
    </form>
  )
}

/** 3 · Connect agents. Astra Code, the built-in coding agent, is the one open when you arrive. */
export function Connect() {
  const state = useAstraState()
  const client = useClient()
  const agents = useMemo(() => agentCatalog(state.agents), [state.agents])
  const [selectedId, setSelectedId] = useState<string>(
    () => agents.find((a) => a.id === BUILTIN_AGENT_ID)?.id ?? agents[0]?.id ?? '',
  )
  const selected = agents.find((a) => a.id === selectedId)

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
            <h1 className="m-0 text-title">Connect a vendor or harness</h1>
            <p className="m-0 text-ink-muted">
              Astra comes with its own agents, and works with any other that runs in a terminal, behind an
              endpoint or over an open protocol. Each agent keeps its own keys and runs where you put it.
            </p>
          </div>
          {sections.map((sec) => {
            const rows = agents.filter((a) => sec.category.includes(a.category))
            if (rows.length === 0) return null
            return (
              <section key={sec.title} className="flex flex-col gap-2">
                <Eyebrow as="h2" className="px-3">
                  {sec.title}
                </Eyebrow>
                <ul className="m-0 list-none border-t border-line p-0">
                  {rows.map((a) => {
                    const isSel = a.id === selectedId
                    return (
                      <li
                        key={a.id}
                        aria-current={isSel ? 'true' : undefined}
                        className={cx(
                          'flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-3 py-1',
                          isSel && 'bg-signal-soft',
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedId(a.id)}
                          className="flex-[1_1_180px] border-0 bg-transparent p-0 text-left font-medium text-ink"
                        >
                          {a.name}
                        </button>
                        <Spec className="flex-[0_0_120px]">{a.vendor}</Spec>
                        <span className="flex-[1_1_180px] text-ink-muted">
                          {a.transport}
                          {a.status === 'connected' && a.nodeId && a.nodeId !== client.nodeId
                            ? ` · on ${state.nodes[a.nodeId]?.name ?? a.nodeId}`
                            : ''}
                        </span>
                        <span className="flex flex-[0_0_116px] justify-end">
                          <RowStatus agent={a} selected={isSel} onConnect={() => setSelectedId(a.id)} />
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </section>
            )
          })}
          <AgentTypesSection />
          <SkillsSection />
          <McpServersSection />
        </main>
        <aside className="box-border flex-[1_1_360px] border-l border-line bg-surface-alt px-6 py-8">
          {selected ? <SetupForm key={selected.id} agent={selected} /> : null}
        </aside>
      </div>
    </Page>
  )
}
