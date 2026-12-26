import {
  decideByRules,
  decisionByPerson,
  decisionFrom,
  decisionInput,
  modeOf,
  pendingDecision,
  teamFor,
} from './decision'
import { ulid } from './hlc'
import { DEFAULT_NODE, defaultRunner, nodeForAgent } from './nodes'
import { guestOf, newShareId, noteComments, noteLink, roleAllows } from './noteSharing'
import {
  type BlockDraft,
  MAX_NOTE_BLOCK_CHARS,
  noteBlocks,
  noteTitle,
  planNoteWrites,
  posSpread,
} from './notes'
import {
  installedPlugins,
  type Plugin,
  pluginNeedsAgent,
  pluginParts,
  pluginProblem,
  pluginRecord,
  pluginRecordId,
} from './plugins'
import type { PresetSkill } from './skillCatalog'
import { parseMissionSpec } from './spec'
import type { AstraClient, CommandOutcome } from './store'
import type {
  Access,
  AgentConnection,
  AgentType,
  Command,
  Decision,
  Entity,
  Id,
  McpServer,
  McpTransport,
  MissionAgent,
  MissionMode,
  MissionSpec,
  Note,
  NoteComment,
  NoteRole,
  NoteShare,
  Op,
  OpBody,
  Repository,
  Role,
  Skill,
  State,
  Topology,
  WorkMode,
} from './types'
import { missionWorkMode, workModeOf } from './workMode'

export { DEFAULT_NODE, defaultRunner, nodeForAgent, runnerNodes } from './nodes'

/** Runner node that executes commands for a mission. Falls back to the local desktop node id. */
export function nodeForMission(state: State, missionId: Id): Id {
  return state.missions[missionId]?.nodeId ?? DEFAULT_NODE
}

const command = (node: Id, cmd: Command): OpBody => ({ type: 'command', node, command: cmd })

/** The outcome of the command op among `ops` (null if the node did not answer in time). */
async function outcomeOf(client: AstraClient, ops: Op[], timeoutMs?: number): Promise<CommandOutcome | null> {
  const cmd = ops.find((o) => o.body.type === 'command')
  return cmd ? client.commandResult(cmd.id, timeoutMs) : null
}

/**
 * How long CONNECT and TEST wait for the runner node's answer. Its check starts an ACP agent and waits up to
 * two minutes for the handshake (a bridge npx downloads on first use), and retries network checks; this is
 * longer, so the app does not report "did not answer" while the node is still checking.
 */
export const AGENT_CHECK_TIMEOUT_MS = 150_000

export function slugify(text: string, max = 32): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.slice(0, max).replace(/-+$/, '') || 'mission'
}

/**
 * `wanted`, or `wanted-2`, `wanted-3`, ... when another mission on the repository already uses it. Two missions
 * on one branch can't both have a worktree: git checks a branch out only once.
 */
export function uniqueBranch(state: State, repoId: Id, wanted: string): string {
  const taken = new Set(
    Object.values(state.missions)
      .filter((m) => m.repoId === repoId)
      .map((m) => m.branch),
  )
  let branch = wanted
  for (let n = 2; taken.has(branch); n++) branch = `${wanted}-${n}`
  return branch
}

export interface MissionDraft {
  /**
   * What to do. With `topology`, this is the prompt as typed: its "Done when" and "Constraints" sections become
   * the mission's spec (see `parseMissionSpec`) unless `spec` is given.
   */
  goal: string
  title?: string
  /**
   * How the agents are organised. `auto` leaves it to the runner node, which decides when the mission starts;
   * a topology names it. Without it the draft is one from before topologies: `mode` and `agents` say everything.
   */
  topology?: Topology | 'auto'
  /**
   * Who decides an `auto` topology: `jev` asks the decision model through the relay (the prompt leaves this
   * computer), `rules` keeps it on the runner node. Default `rules`.
   */
  decide?: 'jev' | 'rules'
  /** The spec, when the caller parsed it already. */
  spec?: MissionSpec | null
  /** Split or race. Not needed with `topology`. */
  mode?: MissionMode
  repoId: Id
  baseBranch: string
  branch?: string
  /** The team. Leave it out (or empty) with `topology` and the runner node seats one from its connected agents. */
  agents?: { agentId: Id; role: Role; enabled: boolean; agentTypeId?: Id | null; workMode?: WorkMode }[]
  /** Every agent's work mode, unless an agent names its own (default build). */
  workMode?: WorkMode
  people?: { personId: Id; access: Access }[]
  nodeId?: Id
  /**
   * Seat every role on these agents alone (with `topology` and no `agents`). The topology is decided here, by
   * the rules for `auto`, and the team is put with the mission, so the runner node seats no one else. The
   * agents must run on one node.
   */
  onlyAgentIds?: Id[]
}

/** The Claude Code CLI's adapter command (`claude-agent-acp`), as the catalog connects it. */
export const CLAUDE_CODE_COMMAND = 'claude-agent-acp'

/**
 * The connected Claude Code agent on `nodeId` (any node when omitted): the one whose ACP adapter runs
 * `claude-agent-acp`, else one named Claude Code. Null when none is connected.
 */
export function claudeCodeAgent(state: Pick<State, 'agents'>, nodeId?: Id | null): AgentConnection | null {
  const roster = rosterOf(state, nodeId)
  return (
    roster.find((a) => a.adapter?.type === 'acp' && a.adapter.command === CLAUDE_CODE_COMMAND) ??
    roster.find((a) => a.name === 'Claude Code') ??
    null
  )
}

/**
 * Connected agents that can take a role, in id order: who a runner node seats a team from. An agent whose
 * adapter no longer exists (a stored row from an earlier version) can take none.
 */
export function rosterOf(state: Pick<State, 'agents'>, nodeId?: Id | null): AgentConnection[] {
  return Object.values(state.agents)
    .filter(
      (a) =>
        a.adapter &&
        (a.adapter.type as string) !== 'opencode' &&
        a.status === 'connected' &&
        (!nodeId || !a.nodeId || a.nodeId === nodeId),
    )
    .sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * What a draft says about the topology, as it is put on the mission. An `auto` draft with no team is left for
 * the node (`pending`). An `auto` draft that names its team has had its shape set by hand: the team runs in
 * turn, as it did before topologies (solo for one agent, else a pipeline).
 */
function draftDecision(
  draft: MissionDraft,
  goal: string,
  spec: MissionSpec | null,
  roster: number,
  me: Id,
): { topology: Topology | null; decision: Decision | null; mode: MissionMode } {
  if (!draft.topology) return { topology: null, decision: null, mode: draft.mode ?? 'split' }
  const enabled = (draft.agents ?? []).filter((a) => a.enabled).length
  if (draft.topology === 'auto' && enabled === 0) {
    return { topology: null, decision: pendingDecision(draft.decide ?? 'rules'), mode: 'split' }
  }
  const topology = draft.topology === 'auto' ? (enabled <= 1 ? 'solo' : 'pipeline') : draft.topology
  const decision = decisionByPerson(
    topology,
    null,
    decisionInput(goal, spec, roster),
    me,
    new Date().toISOString(),
  )
  return { topology, decision, mode: modeOf(topology) }
}

/** Short title from a goal: the first sentence of its first line, without the punctuation that ends it. */
export function titleFromGoal(goal: string): string {
  const line = goal.trim().split('\n')[0] ?? goal
  const first = line.split(/(?<=[.!?])\s/)[0] ?? line
  let end = first.length
  while (end > 0 && '.!?:'.includes(first.charAt(end - 1))) end -= 1
  return first.slice(0, end).trim().slice(0, 80) || 'New mission'
}

/** Puts the mission, its agents and memberships, then asks the node to start it. Returns the mission id. */
export async function createMission(client: AstraClient, draft: MissionDraft): Promise<Id> {
  const state = client.getState()
  const number = Math.max(0, ...Object.values(state.missions).map((m) => m.number)) + 1
  const id = `m-${String(number).padStart(3, '0')}-${ulid().slice(-6).toLowerCase()}`
  // A draft from before topologies is taken as written; a new one may carry its spec in the prompt.
  const parsed = draft.topology ? parseMissionSpec(draft.goal) : { goal: draft.goal, spec: null }
  const goal = parsed.goal || draft.goal
  const spec = draft.spec === undefined ? parsed.spec : draft.spec
  const title = draft.title ?? titleFromGoal(goal)
  const branch = draft.branch?.trim() || uniqueBranch(state, draft.repoId, `astra/${slugify(title)}`)
  const only =
    draft.topology && !draft.agents?.length
      ? (draft.onlyAgentIds ?? []).flatMap((agentId) => state.agents[agentId] ?? [])
      : []
  let agents = draft.agents ?? []
  // A mission runs on one runner node: the one its first enabled agent runs on, unless the draft names one.
  // With no team, that is the node of the first connected agent, which then seats the team.
  const lead = agents.find((a) => a.enabled) ?? agents[0]
  const leadAgent =
    only.find((a) => a.nodeId) ?? only[0] ?? (lead ? state.agents[lead.agentId] : rosterOf(state)[0])
  const nodeId = draft.nodeId ?? nodeForAgent(state, leadAgent, client.nodeId)
  let shape = draftDecision(draft, goal, spec, rosterOf(state, nodeId).length, state.me)
  if (only.length > 0 && draft.topology) {
    // The named agents take every seat. The decision keeps who made it: the rules for Auto, the person for a named shape.
    const input = decisionInput(goal, spec, only.length)
    const at = new Date().toISOString()
    const decision =
      draft.topology === 'auto'
        ? decisionFrom(decideByRules(input), 'rules', at)
        : decisionByPerson(draft.topology, null, input, state.me, at)
    const topology = decision.topology as Topology
    shape = { topology, decision, mode: modeOf(topology) }
    agents = teamFor(decision, only).map((seat) => ({
      agentId: seat.agentId,
      role: seat.role,
      enabled: true,
    }))
  }
  const words = title.split(/\s+/)
  const entities: Entity[] = [
    {
      kind: 'mission',
      id,
      number,
      title,
      shortName: words.slice(-2).join(' ').toUpperCase(),
      goal,
      mode: shape.mode,
      repoId: draft.repoId,
      baseBranch: draft.baseBranch,
      branch,
      status: 'draft',
      approvalPolicy: 'owner',
      ownerId: state.me,
      nodeId,
      stats: null,
      createdAt: new Date().toISOString(),
      archivedAt: null,
      topology: shape.topology,
      decision: shape.decision,
      spec,
      workMode: draft.workMode ?? 'build',
    },
    ...agents.map(
      (a, i): MissionAgent => ({
        kind: 'missionAgent',
        id: `${id}-ma-${i}`,
        missionId: id,
        agentId: a.agentId,
        role: a.role,
        enabled: a.enabled,
        status: 'queued',
        statusDetail: null,
        steeredBy: null,
        task: null,
        startedAt: null,
        branch: null,
        latest: [],
        agentTypeId: a.agentTypeId ?? null,
        workMode: a.workMode ?? draft.workMode ?? 'build',
      }),
    ),
    { kind: 'membership', id: `${id}:${state.me}`, missionId: id, personId: state.me, access: 'owner' },
    ...(draft.people ?? [])
      .filter((p) => p.personId !== state.me)
      .map(
        (p): Entity => ({
          kind: 'membership',
          id: `${id}:${p.personId}`,
          missionId: id,
          personId: p.personId,
          access: p.access,
        }),
      ),
    {
      kind: 'message',
      id: `${id}-goal`,
      missionId: id,
      author: { type: 'person', personId: state.me },
      steering: null,
      to: null,
      body: draft.goal,
      plan: [],
      log: [],
      approvalId: null,
      side: null,
      at: new Date().toISOString(),
    },
  ]
  await client.submit([
    ...entities.map((entity): OpBody => ({ type: 'put', entity })),
    command(nodeId, { type: 'startMission', missionId: id }),
  ])
  return id
}

export function approve(client: AstraClient, approvalId: Id, allow: boolean) {
  const state = client.getState()
  const a = state.approvals[approvalId]
  if (!a) return Promise.resolve([])
  return client.submit([
    command(nodeForMission(state, a.missionId), { type: allow ? 'approve' : 'deny', approvalId }),
  ])
}

/** Writes the human message, then asks the node to deliver it (steering the target agent if `to` is set). */
/** Posts a message to the thread and delivers it; resolves with the node's answer (it may restart an agent). */
/**
 * Posts a message on a mission. With `side` set it goes to that side thread instead of the main one: the node
 * answers it from the mission's context without delivering it to the running agents or taking steering.
 */
export async function sendMessage(
  client: AstraClient,
  missionId: Id,
  to: Id | null,
  body: string,
  side: Id | null = null,
): Promise<CommandOutcome | null> {
  const state = client.getState()
  const text = body.trim()
  if (!text) return null
  const ops = await client.submit([
    {
      type: 'put',
      entity: {
        kind: 'message',
        id: `msg-${ulid().toLowerCase()}`,
        missionId,
        author: { type: 'person', personId: state.me },
        steering: side ? null : to,
        to,
        body: text,
        plan: [],
        log: [],
        approvalId: null,
        side,
        at: new Date().toISOString(),
      },
    },
    command(nodeForMission(state, missionId), { type: 'sendMessage', missionId, to, body: text, side }),
  ])
  return outcomeOf(client, ops)
}

/** A new side-thread id for `sendMessage`. */
export const newSideThreadId = () => `side-${ulid().toLowerCase()}`

export async function merge(client: AstraClient, resultId: Id): Promise<CommandOutcome | null> {
  const state = client.getState()
  const r = state.results[resultId]
  if (!r) return null
  return outcomeOf(
    client,
    await client.submit([command(nodeForMission(state, r.missionId), { type: 'merge', resultId })]),
  )
}

export function agentCommand(
  client: AstraClient,
  missionAgentId: Id,
  type: 'pause' | 'resume' | 'takeSteering' | 'releaseSteering',
) {
  const state = client.getState()
  const ma = state.missionAgents[missionAgentId]
  if (!ma) return Promise.resolve([])
  return client.submit([command(nodeForMission(state, ma.missionId), { type, missionAgentId })])
}

/** Runs a mission agent's role on another connected agent (vendor or harness); resolves with the node's answer. */
export async function switchAgent(
  client: AstraClient,
  missionAgentId: Id,
  agentId: Id,
): Promise<CommandOutcome | null> {
  const state = client.getState()
  const ma = state.missionAgents[missionAgentId]
  if (!ma) return null
  const ops = await client.submit([
    command(nodeForMission(state, ma.missionId), { type: 'switchAgent', missionAgentId, agentId }),
  ])
  return outcomeOf(client, ops)
}

/**
 * Lets mission agents build, or keeps them to planning or chat (read-only); resolves with the node's answer for
 * the last one that failed, else the last one. Agents already in that mode are skipped.
 */
export async function setWorkMode(
  client: AstraClient,
  missionAgentIds: Id[],
  workMode: WorkMode,
): Promise<CommandOutcome | null> {
  const state = client.getState()
  const ops: OpBody[] = []
  for (const id of missionAgentIds) {
    const ma = state.missionAgents[id]
    if (!ma || workModeOf(ma) === workMode) continue
    ops.push(
      command(nodeForMission(state, ma.missionId), { type: 'setWorkMode', missionAgentId: id, workMode }),
    )
  }
  if (ops.length === 0) return null
  const sent = await client.submit(ops)
  const outcomes = await Promise.all(sent.map((op) => outcomeOf(client, [op])))
  return outcomes.find((o) => o && !o.ok) ?? outcomes[outcomes.length - 1] ?? null
}

/**
 * Names the topology of a mission whose decision waits for a person (`decision.state: review`). The node seats
 * the team and starts the mission.
 */
export async function setTopology(
  client: AstraClient,
  missionId: Id,
  topology: Topology,
): Promise<CommandOutcome | null> {
  const state = client.getState()
  if (!state.missions[missionId]) return null
  const ops = await client.submit([
    command(nodeForMission(state, missionId), { type: 'setTopology', missionId, topology }),
  ])
  return outcomeOf(client, ops)
}

/** Puts a new agent on a mission in `role`, then asks the node to start it if the mission is under way. */
export async function addAgent(
  client: AstraClient,
  missionId: Id,
  role: Role,
  agentId: Id,
  agentTypeId: Id | null = null,
): Promise<{ missionAgentId: Id; outcome: CommandOutcome | null }> {
  const state = client.getState()
  const missionAgentId = `${missionId}-ma-${ulid().slice(-6).toLowerCase()}`
  const entity: MissionAgent = {
    kind: 'missionAgent',
    id: missionAgentId,
    missionId,
    agentId,
    role,
    enabled: true,
    status: 'queued',
    statusDetail: null,
    steeredBy: null,
    task: null,
    startedAt: null,
    branch: null,
    latest: [],
    agentTypeId,
    // A newcomer works the way the mission's agents do, when they agree.
    workMode: missionWorkMode(state, missionId) ?? 'build',
  }
  const ops = await client.submit([
    { type: 'put', entity },
    command(nodeForMission(state, missionId), { type: 'addAgent', missionAgentId }),
  ])
  return { missionAgentId, outcome: await outcomeOf(client, ops) }
}

/** Saves a custom agent type (a base role on a default agent, with its own instructions). Returns its id. */
export async function saveAgentType(
  client: AstraClient,
  draft: { id?: Id; name: string; role: Role; agentId: Id; instructions: string },
): Promise<Id> {
  const id = draft.id ?? `at-${slugify(draft.name, 24) || 'type'}-${ulid().slice(-6).toLowerCase()}`
  const entity: AgentType = {
    kind: 'agentType',
    id,
    name: draft.name.trim(),
    role: draft.role,
    agentId: draft.agentId,
    instructions: draft.instructions.trim(),
  }
  await client.submit([{ type: 'put', entity }])
  return id
}

/** Deletes a custom agent type. Agents already added as this type keep their role and agent. */
export function deleteAgentType(client: AstraClient, agentTypeId: Id) {
  return client.submit([{ type: 'delete', entityKind: 'agentType', id: agentTypeId }])
}

/** Archives a mission (its agents stop and it leaves the active lists) or brings it back. Owner only. */
export async function archiveMission(
  client: AstraClient,
  missionId: Id,
  archived = true,
): Promise<CommandOutcome | null> {
  const state = client.getState()
  const ops = await client.submit([
    command(nodeForMission(state, missionId), { type: 'archiveMission', missionId, archived }),
  ])
  return outcomeOf(client, ops)
}

/** Deletes a mission and everything in it (its branches stay in the repository). Owner only. */
export async function deleteMission(client: AstraClient, missionId: Id): Promise<CommandOutcome | null> {
  const state = client.getState()
  const ops = await client.submit([
    command(nodeForMission(state, missionId), { type: 'deleteMission', missionId }),
  ])
  return outcomeOf(client, ops)
}

/** Takes an agent off its mission; resolves with the node's answer. */
export async function removeAgent(client: AstraClient, missionAgentId: Id): Promise<CommandOutcome | null> {
  const state = client.getState()
  const ma = state.missionAgents[missionAgentId]
  if (!ma) return null
  const ops = await client.submit([
    command(nodeForMission(state, ma.missionId), { type: 'removeAgent', missionAgentId }),
  ])
  return outcomeOf(client, ops)
}

export type AgentSetup = Partial<Omit<AgentConnection, 'kind' | 'id' | 'status'>>

/**
 * Saves an agent's setup and asks the runner node it runs on to connect it; resolves with the node's answer.
 *
 * `setup.nodeId` attaches the agent to a runner node (this machine, or `astrad` on a server); by default it
 * stays where it ran, or goes to {@link defaultRunner}. The whole agent is put rather than patched, so an agent
 * from the built-in catalog (`base`) that only this client knew about reaches every client and node.
 */
export async function connectAgent(
  client: AstraClient,
  agentId: Id,
  setup: AgentSetup = {},
  base?: AgentConnection,
): Promise<CommandOutcome | null> {
  const state = client.getState()
  const current = state.agents[agentId] ?? base
  if (!current) return null
  const nodeId = setup.nodeId ?? nodeForAgent(state, current, client.nodeId)
  const agent: AgentConnection = {
    ...current,
    ...setup,
    nodeId,
    runsOn: setup.runsOn ?? (nodeId === client.nodeId ? 'local' : 'server'),
    status: 'settingUp',
  }
  const ops = await client.submit([
    { type: 'put', entity: agent },
    command(nodeId, { type: 'connectAgent', agentId }),
  ])
  return outcomeOf(client, ops, AGENT_CHECK_TIMEOUT_MS)
}

/** Missions under way that have an enabled agent on `agentId`; `busy` keeps only roles not finished yet. */
function missionsOn(state: State, agentId: Id, busy: boolean): Id[] {
  const ids = new Set<Id>()
  for (const ma of Object.values(state.missionAgents)) {
    const mission = state.missions[ma.missionId]
    if (ma.agentId !== agentId || !ma.enabled || !mission) continue
    if (mission.status === 'merged' || mission.status === 'done' || mission.archivedAt) continue
    if (busy && ma.status === 'done') continue
    ids.add(mission.id)
  }
  return [...ids]
}

/** The missions a disconnect interrupts: under way, with a role on `agentId` that has not finished. */
export const missionsUsingAgent = (state: State, agentId: Id): Id[] => missionsOn(state, agentId, true)

/**
 * Disconnects an agent from Astra; resolves with the answer of the node it runs on. Its setup and its missions
 * stay: the missions wait until their role is switched to another agent, or this one is connected again.
 *
 * The client marks the agent not connected itself, so every runner node stops starting it at once, even while
 * the agent's own node is offline. The command goes to that node and to every node running a mission that uses
 * the agent, since each node stops the sessions it runs.
 */
export async function disconnectAgent(client: AstraClient, agentId: Id): Promise<CommandOutcome | null> {
  const state = client.getState()
  const agent = state.agents[agentId]
  if (!agent) return null
  const nodes = [nodeForAgent(state, agent, client.nodeId)]
  for (const missionId of missionsOn(state, agentId, false)) {
    const node = state.missions[missionId]?.nodeId
    if (node && !nodes.includes(node)) nodes.push(node)
  }
  const ops = await client.submit([
    { type: 'patch', entityKind: 'agent', id: agentId, fields: { status: 'notConnected' } },
    ...nodes.map((node) => command(node, { type: 'disconnectAgent', agentId })),
  ])
  return outcomeOf(client, ops)
}

/** Saves a skill (new, or an edit of `draft.id`). Returns its id. */
export async function saveSkill(
  client: AstraClient,
  draft: { id?: Id; name: string; description: string; instructions: string; enabled?: boolean },
): Promise<Id> {
  const id = draft.id ?? `sk-${slugify(draft.name, 24) || 'skill'}-${ulid().slice(-6).toLowerCase()}`
  const entity: Skill = {
    kind: 'skill',
    id,
    name: draft.name.trim(),
    description: draft.description.trim(),
    instructions: draft.instructions.trim(),
    enabled: draft.enabled ?? client.getState().skills[id]?.enabled ?? true,
  }
  await client.submit([{ type: 'put', entity }])
  return id
}

/** Turns a skill on or off; an off skill stays in the list but goes into no brief. */
export function setSkillEnabled(client: AstraClient, skillId: Id, enabled: boolean) {
  return client.submit([{ type: 'patch', entityKind: 'skill', id: skillId, fields: { enabled } }])
}

/**
 * Adds a preset skill (`skillCatalog.ts`) to the workspace. Does nothing, and returns the existing skill's id,
 * when a skill with its name is already there. `enabled` is false for one the brief has no room for.
 */
export async function addPresetSkill(client: AstraClient, preset: PresetSkill, enabled = true): Promise<Id> {
  const name = preset.name.trim().toLowerCase()
  const existing = Object.values(client.getState().skills).find((k) => k.name.trim().toLowerCase() === name)
  if (existing) return existing.id
  return saveSkill(client, {
    name: preset.name,
    description: preset.description,
    instructions: preset.instructions,
    enabled,
  })
}

/** Whether a preset is already in the workspace, by name. */
export const hasPresetSkill = (state: Pick<State, 'skills'>, preset: PresetSkill): boolean => {
  const name = preset.name.trim().toLowerCase()
  return Object.values(state.skills).some((k) => k.name.trim().toLowerCase() === name)
}

export function deleteSkill(client: AstraClient, skillId: Id) {
  return client.submit([{ type: 'delete', entityKind: 'skill', id: skillId }])
}

/**
 * Saves an MCP server (new, or an edit of `draft.id`). Returns its id. Secret values are never part of it: a
 * variable or header with `value: null` is filled in by each runner node from its own secret store.
 */
export async function saveMcpServer(
  client: AstraClient,
  draft: { id?: Id; name: string; transport: McpTransport; enabled?: boolean },
): Promise<Id> {
  const id = draft.id ?? `mcp-${slugify(draft.name, 24) || 'server'}-${ulid().slice(-6).toLowerCase()}`
  const entity: McpServer = {
    kind: 'mcpServer',
    id,
    name: draft.name.trim(),
    transport: draft.transport,
    enabled: draft.enabled ?? client.getState().mcpServers[id]?.enabled ?? true,
  }
  await client.submit([{ type: 'put', entity }])
  return id
}

/** Turns an MCP server on or off; sessions that start afterwards get the new list. */
export function setMcpServerEnabled(client: AstraClient, serverId: Id, enabled: boolean) {
  return client.submit([{ type: 'patch', entityKind: 'mcpServer', id: serverId, fields: { enabled } }])
}

export function deleteMcpServer(client: AstraClient, serverId: Id) {
  return client.submit([{ type: 'delete', entityKind: 'mcpServer', id: serverId }])
}

/** The deletes that take away a plugin's parts, all but the ones in `keep`. */
const deleteParts = (state: State, pluginId: string, keep: ReadonlySet<Id> = new Set()): OpBody[] => {
  const installed = installedPlugins(state).find((p) => p.id === pluginId)
  if (!installed) return []
  return [...installed.skills, ...installed.agentTypes, ...installed.mcpServers]
    .filter((e) => !keep.has(e.id))
    .map((e) => ({ type: 'delete', entityKind: e.kind, id: e.id }))
}

/**
 * Installs a plugin, or replaces the installed version of it: its parts are written as the file has them, and
 * parts the new version no longer has are deleted. `agentId` is the agent its new agent types run on. Throws
 * when it can't be installed (`pluginProblem`).
 */
export async function installPlugin(
  client: AstraClient,
  plugin: Plugin,
  { agentId }: { agentId?: Id | null } = {},
): Promise<void> {
  const state = client.getState()
  const problem = pluginProblem(state, plugin)
  if (problem) throw new Error(problem)
  if (!agentId && pluginNeedsAgent(state, plugin))
    throw new Error('Connect an agent for its agent types first')
  const parts = pluginParts(state, plugin, agentId ?? '')
  await client.submit([
    ...deleteParts(state, plugin.id, new Set(parts.map((e) => e.id))),
    ...parts.map((entity): OpBody => ({ type: 'put', entity })),
    { type: 'put', entity: pluginRecord(plugin) },
  ])
}

/** Removes a plugin and everything it added. Agents already added as one of its types keep their role. */
export async function removePlugin(client: AstraClient, pluginId: string): Promise<void> {
  await client.submit([
    ...deleteParts(client.getState(), pluginId),
    { type: 'delete', entityKind: 'skill', id: pluginRecordId(pluginId) },
  ])
}

/** "Astra local" (Mindify AI): Astra's own loop in the runner, Claude online and a local model offline. */
export const ASTRA_AGENT_ID = 'a-astra'

/**
 * True when `personId` (by default whoever is signed in) is an Astra Member: the paid plan for remote access and
 * monitoring. On the wire the tier is still called `pro`.
 */
export const isMember = (state: State, personId: Id = state.me): boolean =>
  state.plans[personId]?.tier === 'pro'

/** Asks the agent's node whether it can reach the agent as set up now; resolves with the node's answer. */
export async function testAgent(client: AstraClient, agentId: Id): Promise<CommandOutcome | null> {
  const state = client.getState()
  const nodeId = nodeForAgent(state, state.agents[agentId], client.nodeId)
  return outcomeOf(
    client,
    await client.submit([command(nodeId, { type: 'testAgent', agentId })]),
    AGENT_CHECK_TIMEOUT_MS,
  )
}

/** Adds a repository to the workspace (a local folder, or a clone of a GitHub repository). */
export function addRepository(client: AstraClient, repository: Repository) {
  return client.submit([{ type: 'put', entity: repository }])
}

export function setMembership(client: AstraClient, missionId: Id, personId: Id, access: Access | null) {
  const id = `${missionId}:${personId}`
  if (access === null) return client.submit([{ type: 'delete', entityKind: 'membership', id }])
  return client.submit([{ type: 'put', entity: { kind: 'membership', id, missionId, personId, access } }])
}

export function setApprovalPolicy(client: AstraClient, missionId: Id, policy: 'owner' | 'steerers') {
  return client.submit([
    { type: 'patch', entityKind: 'mission', id: missionId, fields: { approvalPolicy: policy } },
  ])
}

/** Invites someone by email: adds them as a person (if new) and a member of the mission. */
export function invite(client: AstraClient, missionId: Id, email: string, access: Access) {
  const state = client.getState()
  const local = email.trim().split('@')[0] ?? ''
  if (!local) return Promise.resolve([])
  const name = local.charAt(0).toUpperCase() + local.slice(1)
  const existing = Object.values(state.people).find((p) => p.name.toLowerCase() === name.toLowerCase())
  const personId = existing?.id ?? `p-${slugify(local)}`
  const initials = (local.replace(/[^a-z]/gi, '').slice(0, 2) || 'XX').toUpperCase()
  const bodies: OpBody[] = []
  if (!existing) bodies.push({ type: 'put', entity: { kind: 'person', id: personId, name, initials } })
  bodies.push({
    type: 'put',
    entity: { kind: 'membership', id: `${missionId}:${personId}`, missionId, personId, access },
  })
  return client.submit(bodies)
}

/** Starts a reviewable repair on a new branch, based on the branch that needs the fix. */
export async function resolveConflicts(
  client: AstraClient,
  draft: { repoId: Id; branch: string; into: string; files: string[] },
): Promise<Id> {
  const state = client.getState()
  if (!state.repositories[draft.repoId]) throw new Error('Repository not found.')
  const node = defaultRunner(state, client.nodeId)
  const connected = Object.values(state.agents).filter((a) => a.status === 'connected')
  const builders = Object.values(state.missionAgents).filter((a) => a.role === 'builder')
  const agent =
    connected.find((a) => a.nodeId === node && builders.some((b) => b.agentId === a.id)) ??
    connected.find((a) => a.nodeId === node) ??
    connected[0]
  if (!agent) throw new Error('Connect an agent before resolving conflicts.')
  // Quote refs as shell arguments; branch names are data, never shell commands.
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  return createMission(client, {
    repoId: draft.repoId,
    baseBranch: draft.branch,
    title: `Resolve conflicts: ${draft.branch} → ${draft.into}`,
    goal: `Run git merge ${quote(draft.into)} on the mission worktree based on ${quote(draft.branch)}. Resolve these conflicting files, preserving what both sides meant:\n${draft.files.map((f) => `- ${f}`).join('\n')}\nRun the repository's tests and commit the resolution. Do not push. Leave the result for a human to review and merge back into ${quote(draft.branch)}.`,
    branch: `astra/resolve-conflicts-${ulid().slice(-8).toLowerCase()}`,
    // A split mission with one builder is the existing protocol's solo execution.
    mode: 'split',
    agents: [{ agentId: agent.id, role: 'builder', enabled: true }],
  })
}

// ── Notes ──

/** Thrown by the actions that write notes when the signed-in person is not an Astra Member. */
export class NotesLockedError extends Error {
  constructor() {
    super('Notes are part of Astra Member. Your notes stay readable, and you can export them.')
    this.name = 'NotesLockedError'
  }
}

/** True when the signed-in person may write notes: every Astra Member plan, the free trial included. */
export const mayWriteNotes = (state: State): boolean => isMember(state)

const noteWriter = (client: AstraClient): State => {
  const state = client.getState()
  if (guestOf(client) || !mayWriteNotes(state)) throw new NotesLockedError()
  return state
}

/** True when this client may do what `needed` allows on the note: a member who may write notes, or a guest the note is shared with in that role. */
export function mayOnNote(client: AstraClient, noteId: Id, needed: NoteRole): boolean {
  const guest = guestOf(client)
  if (guest)
    return (
      guest.noteId === noteId && guest.status === 'open' && guest.signedIn && roleAllows(guest.role, needed)
    )
  return mayWriteNotes(client.getState())
}

const noteEditor = (client: AstraClient, noteId: Id, needed: NoteRole = 'edit'): State => {
  if (!mayOnNote(client, noteId, needed)) throw new NotesLockedError()
  return client.getState()
}

const blockId = (): Id => `nb-${ulid().toLowerCase()}`

/** A new block id, for a block made in the editor. */
export const newNoteBlockId = blockId

/** Makes a note, with `bodies` as its first blocks if given. Returns its id. */
export async function createNote(
  client: AstraClient,
  draft: { title?: string; bodies?: readonly string[] } = {},
): Promise<Id> {
  const state = noteWriter(client)
  const id = `nt-${ulid().toLowerCase()}`
  const now = new Date().toISOString()
  const note: Note = {
    kind: 'note',
    id,
    title: draft.title?.trim() ?? '',
    ownerId: state.me,
    createdAt: now,
    updatedAt: now,
  }
  const bodies = (draft.bodies ?? []).filter((b) => b.length <= MAX_NOTE_BLOCK_CHARS)
  const keys = posSpread(null, null, bodies.length)
  await client.submit([
    { type: 'put', entity: note },
    ...bodies.map(
      (body, i): OpBody => ({
        type: 'put',
        entity: { kind: 'noteBlock', id: blockId(), noteId: id, pos: keys[i] as string, body },
      }),
    ),
  ])
  return id
}

export async function renameNote(client: AstraClient, noteId: Id, title: string): Promise<void> {
  const state = noteEditor(client, noteId)
  const next = title.trim()
  if (!state.notes[noteId] || state.notes[noteId].title === next) return
  await client.submit([
    {
      type: 'patch',
      entityKind: 'note',
      id: noteId,
      fields: { title: next, updatedAt: new Date().toISOString() },
    },
  ])
}

/**
 * Stores an edited page: only the blocks that changed, moved, appeared or went are written (`planNoteWrites`).
 * A block too large to store (a picture past the limit) is left as it was; its ids come back in `skipped`.
 */
export async function saveNoteBlocks(
  client: AstraClient,
  noteId: Id,
  drafts: readonly BlockDraft[],
): Promise<{ written: number; skipped: Id[] }> {
  const state = noteEditor(client, noteId)
  if (!state.notes[noteId]) return { written: 0, skipped: [] }
  const current = noteBlocks(state, noteId)
  const known = new Map(current.map((b) => [b.id, b]))
  const skipped: Id[] = []
  const page: BlockDraft[] = []
  for (const d of drafts) {
    if (d.body.length <= MAX_NOTE_BLOCK_CHARS) page.push(d)
    else {
      skipped.push(d.id)
      // Keep what is stored, in its place; a new block that is too large is not stored at all.
      const was = known.get(d.id)
      if (was) page.push({ id: d.id, body: was.body })
    }
  }
  const ops = planNoteWrites(noteId, current, page)
  if (ops.length === 0) return { written: 0, skipped }
  await client.submit([
    ...ops,
    { type: 'patch', entityKind: 'note', id: noteId, fields: { updatedAt: new Date().toISOString() } },
  ])
  return { written: ops.length, skipped }
}

/** A copy of a note and its blocks, named "<title> (copy)". Returns the copy's id. */
export async function duplicateNote(client: AstraClient, noteId: Id): Promise<Id | null> {
  const state = noteWriter(client)
  const note = state.notes[noteId]
  if (!note) return null
  return createNote(client, {
    title: `${noteTitle(note)} (copy)`,
    bodies: noteBlocks(state, noteId).map((b) => b.body),
  })
}

/** Deletes a note and its blocks. */
export async function deleteNote(client: AstraClient, noteId: Id): Promise<void> {
  const state = noteWriter(client)
  if (!state.notes[noteId]) return
  await client.submit([
    ...noteBlocks(state, noteId).map((b): OpBody => ({ type: 'delete', entityKind: 'noteBlock', id: b.id })),
    // Its links stop working and the people it was shared with lose it.
    ...Object.values(state.noteShares)
      .filter((s) => s.noteId === noteId)
      .map((s): OpBody => ({ type: 'delete', entityKind: 'noteShare', id: s.id })),
    ...noteComments(state, noteId).map(
      (c): OpBody => ({ type: 'delete', entityKind: 'noteComment', id: c.id }),
    ),
    { type: 'delete', entityKind: 'note', id: noteId },
  ])
}

/**
 * Turns a note's link on, changes it, or (with null) turns it off. `public`: anyone with the link; `invite`:
 * anyone who signs in with it, each recorded by name. Returns the link's share, or null when it is off.
 */
export async function setNoteLink(
  client: AstraClient,
  noteId: Id,
  link: { scope: 'public' | 'invite'; role: NoteRole } | null,
): Promise<NoteShare | null> {
  const state = noteWriter(client)
  if (!state.notes[noteId]) return null
  const now = noteLink(state, noteId)
  if (!link) {
    // Every link, should two devices have made one each.
    const links = Object.values(state.noteShares).filter((s) => s.noteId === noteId && s.scope !== 'person')
    if (links.length)
      await client.submit(links.map((s) => ({ type: 'delete', entityKind: 'noteShare', id: s.id })))
    return null
  }
  if (now) {
    if (now.scope !== link.scope || now.role !== link.role)
      await client.submit([{ type: 'patch', entityKind: 'noteShare', id: now.id, fields: { ...link } }])
    return { ...now, ...link }
  }
  const share: NoteShare = {
    kind: 'noteShare',
    id: newShareId(),
    noteId,
    role: link.role,
    scope: link.scope,
    personId: null,
    personName: null,
    createdBy: state.me,
    createdAt: new Date().toISOString(),
  }
  await client.submit([{ type: 'put', entity: share }])
  return share
}

/** Changes what one person the note is shared with may do. */
export async function setNoteShareRole(client: AstraClient, shareId: Id, role: NoteRole): Promise<void> {
  const state = noteWriter(client)
  const share = state.noteShares[shareId]
  if (!share || share.role === role) return
  await client.submit([{ type: 'patch', entityKind: 'noteShare', id: shareId, fields: { role } }])
}

/** Takes one person's access away. While the note's invite link is on, they can open it again. */
export async function removeNoteShare(client: AstraClient, shareId: Id): Promise<void> {
  const state = noteWriter(client)
  if (!state.noteShares[shareId]) return
  await client.submit([{ type: 'delete', entityKind: 'noteShare', id: shareId }])
}

/** Comments on a note, or on one of its blocks. Returns the comment's id, or null when there was nothing to say. */
export async function addNoteComment(
  client: AstraClient,
  noteId: Id,
  body: string,
  blockId: Id | null = null,
): Promise<Id | null> {
  const state = noteEditor(client, noteId, 'comment')
  const text = body.trim()
  if (!text || !state.notes[noteId]) return null
  const comment: NoteComment = {
    kind: 'noteComment',
    id: `nc-${ulid().toLowerCase()}`,
    noteId,
    blockId,
    authorId: state.me,
    authorName: state.people[state.me]?.name ?? 'Guest',
    body: text.slice(0, 10_000),
    createdAt: new Date().toISOString(),
    resolved: false,
  }
  await client.submit([{ type: 'put', entity: comment }])
  return comment.id
}

/** True when this client may settle or remove the comment: its author, or anyone who may edit the note. */
export function mayManageComment(client: AstraClient, comment: NoteComment): boolean {
  if (mayOnNote(client, comment.noteId, 'edit')) return true
  return comment.authorId === client.getState().me && mayOnNote(client, comment.noteId, 'comment')
}

export async function resolveNoteComment(client: AstraClient, commentId: Id, resolved = true): Promise<void> {
  const comment = client.getState().noteComments[commentId]
  if (!comment || comment.resolved === resolved) return
  if (!mayManageComment(client, comment)) throw new NotesLockedError()
  await client.submit([{ type: 'patch', entityKind: 'noteComment', id: commentId, fields: { resolved } }])
}

export async function deleteNoteComment(client: AstraClient, commentId: Id): Promise<void> {
  const comment = client.getState().noteComments[commentId]
  if (!comment) return
  if (!mayManageComment(client, comment)) throw new NotesLockedError()
  await client.submit([{ type: 'delete', entityKind: 'noteComment', id: commentId }])
}
