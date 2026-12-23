// Protocol types. Mirrors docs/PROTOCOL.md and crates/astra-protocol (serde camelCase, explicit nulls).
// `src/generated/protocol.ts` is exported from Rust; `test/protocol-compat.test.ts` keeps the two in step.

export type Id = string
export type Timestamp = string

export interface Person {
  kind: 'person'
  id: Id
  name: string
  initials: string
}

export type RepoSource = 'github' | 'gitlab' | 'local'
export interface Repository {
  kind: 'repository'
  id: Id
  name: string
  source: RepoSource
  defaultBranch: string
  path: string | null
  remoteUrl: string | null
}

/**
 * Which provider Astra Agent runs on. `auto`: your Anthropic key on the runner node, else your OpenAI key, else your
 * Astra credit, else Astra Cloud. Rows written before the choice (`{type: 'astraAgent'}`) read as `auto`.
 */
export type AstraAgentProvider = 'auto' | 'anthropic' | 'openai' | 'credit' | 'cloud'

export type Adapter =
  | { type: 'acp'; command: string; args: string[] }
  | { type: 'langgraph'; endpoint: string; graph: string }
  | { type: 'viorant'; endpoint: string }
  | { type: 'astraAgent'; provider: AstraAgentProvider; model: string | null }
  | { type: 'command'; command: string; args: string[] }
  | { type: 'builtin'; provider: 'auto' | 'cloud' | 'local'; model: string | null }

export type AgentCategory = 'codingAgent' | 'harness' | 'protocol' | 'local'
export type CommandPolicy = 'askMe' | 'askSteerers' | 'auto'
export type ConnectionStatus = 'connected' | 'settingUp' | 'notConnected' | 'offline'
export interface AgentConnection {
  kind: 'agent'
  id: Id
  name: string
  vendor: string
  category: AgentCategory
  transport: string
  adapter: Adapter | null
  runsOn: 'local' | 'server'
  nodeId: Id | null
  commandPolicy: CommandPolicy
  status: ConnectionStatus
  requiresNetwork: boolean
}

export interface DiffStats {
  files: number
  additions: number
  deletions: number
}

export type MissionMode = 'split' | 'race'
/** What a mission agent may do: build (edit and run), or read-only plan only or chat only. */
export type WorkMode = 'build' | 'plan' | 'chat'
export type MissionStatus = 'draft' | 'working' | 'needsYou' | 'done' | 'merged'
/**
 * The shape a mission's agents work in: one builder (`solo`); planner, builder, tester and reviewer in turn
 * (`pipeline`); a planner's slices built in parallel and merged (`swarm`); builders racing on the whole goal
 * (`race`); a builder and a reviewer going rounds (`loop`).
 */
export type Topology = 'solo' | 'pipeline' | 'swarm' | 'race' | 'loop'
export type DecisionState = 'pending' | 'review' | 'decided'
/** Who decided: the decision model (TypeSafe's Jev, through the relay), the runner node's rules, or a person. */
export type DecisionSource = 'jev' | 'rules' | 'person'
/** How likely one topology is, in whole percent. */
export interface TopologyOdds {
  topology: Topology
  p: number
}
/** The typed decision about a mission's topology. Every number is whole percent (0 to 100). */
export interface Decision {
  state: DecisionState
  source: DecisionSource
  topology: Topology | null
  confidence: number | null
  probabilities: TopologyOdds[]
  size: number | null
  risk: number | null
  needsTests: number | null
  model: string | null
  decidedBy: Id | null
  decidedAt: Timestamp | null
}
/** The checks and constraints read from a mission's prompt. */
export interface MissionSpec {
  doneWhen: string[]
  constraints: string[]
}
export interface Mission {
  kind: 'mission'
  id: Id
  number: number
  title: string
  shortName: string
  goal: string
  mode: MissionMode
  repoId: Id
  baseBranch: string
  branch: string
  status: MissionStatus
  approvalPolicy: 'owner' | 'steerers'
  ownerId: Id
  nodeId: Id | null
  stats: DiffStats | null
  createdAt: Timestamp
  /** When the owner archived it; null when active. */
  archivedAt: Timestamp | null
  /** The shape its agents work in. Null (or missing, in older ops) before topologies and until decided: read it with `topologyOf`. */
  topology: Topology | null
  /** How the topology was decided; null when a person set the team by hand. */
  decision: Decision | null
  /** The checks and constraints read from the prompt. */
  spec: MissionSpec | null
  /** What the agents the node seats may do (missing in older ops: build). */
  workMode: WorkMode
}

export type Role = 'planner' | 'builder' | 'tester' | 'reviewer' | 'writer'
export type AgentRunStatus = 'idle' | 'queued' | 'working' | 'needsYou' | 'done' | 'offline'
export interface LogLine {
  verb: string
  target: string
}
export interface MissionAgent {
  kind: 'missionAgent'
  id: Id
  missionId: Id
  agentId: Id
  role: Role
  enabled: boolean
  status: AgentRunStatus
  statusDetail: string | null
  steeredBy: Id | null
  task: string | null
  startedAt: Timestamp | null
  branch: string | null
  latest: LogLine[]
  /** The custom agent type it was added as, if any. */
  agentTypeId: Id | null
  /** Build, plan only or chat only. Missing in ops made before it existed: read it with `workModeOf`. */
  workMode: WorkMode
}

export type TaskColumn = 'queued' | 'working' | 'needsYou' | 'done'
export interface Task {
  kind: 'task'
  id: Id
  missionId: Id
  title: string
  role: Role
  missionAgentId: Id | null
  column: TaskColumn
  note: string | null
  mergedBy: Id | null
  approvalId: Id | null
  order: number
}

export type Author = { type: 'person'; personId: Id } | { type: 'agent'; missionAgentId: Id }
export interface PlanStep {
  text: string
  state: 'done' | 'active' | 'pending'
}
export interface Message {
  kind: 'message'
  id: Id
  missionId: Id
  author: Author
  steering: Id | null
  to: Id | null
  body: string
  plan: PlanStep[]
  log: LogLine[]
  approvalId: Id | null
  /** The side thread this message belongs to (`side-<ulid>`); null is the mission's main thread. */
  side: Id | null
  at: Timestamp
}

export interface Approval {
  kind: 'approval'
  id: Id
  missionId: Id
  missionAgentId: Id
  prompt: string
  command: string | null
  state: 'pending' | 'approved' | 'denied'
  decidedBy: Id | null
  decidedAt: Timestamp | null
}

export type Checks = 'passed' | 'failed' | 'pending' | 'none'
export interface DiffFile {
  path: string
  lines: { kind: 'ctx' | 'add' | 'del'; text: string }[]
}
export interface RaceResult {
  kind: 'result'
  id: Id
  missionId: Id
  label: string
  missionAgentId: Id
  branch: string
  stats: DiffStats
  checks: Checks
  reviewerPick: boolean
  diff: DiffFile[]
}

export interface MergeRecord {
  kind: 'merge'
  id: Id
  missionId: Id
  resultId: Id | null
  into: string
  stats: DiffStats
  checks: Checks
  approvedBy: Id
  note: string | null
  keptBranches: string[]
  at: Timestamp
}

export type Access = 'owner' | 'steer' | 'watch'
export interface Membership {
  kind: 'membership'
  id: Id
  missionId: Id
  personId: Id
  access: Access
}

/** A custom agent type: a base role on a default agent (vendor or harness), with its own instructions. */
export interface AgentType {
  kind: 'agentType'
  id: Id
  name: string
  role: Role
  agentId: Id
  instructions: string
}

/**
 * A skill: named instructions every agent in the workspace gets in its brief, whatever its vendor. Clients put,
 * patch and delete them; runner nodes add the enabled ones to each brief.
 */
export interface Skill {
  kind: 'skill'
  id: Id
  name: string
  /** When to use it, in a line. */
  description: string
  instructions: string
  enabled: boolean
}

/**
 * One variable or header for an MCP server. `value` null is a secret: each runner node supplies it from its own
 * secret store, and it never enters an op.
 */
export interface McpValue {
  name: string
  value: string | null
}

export type McpTransport =
  | { type: 'stdio'; command: string; args: string[]; env: McpValue[] }
  | { type: 'http'; url: string; headers: McpValue[] }

/**
 * An MCP server the workspace offers its agents. Clients put, patch and delete them; a runner node hands the
 * enabled ones to each agent session that takes MCP servers (agents spoken to over ACP) when it starts.
 */
export interface McpServer {
  kind: 'mcpServer'
  id: Id
  /** The name agents see the server under. */
  name: string
  transport: McpTransport
  enabled: boolean
}

/**
 * A note: a page of blocks that belongs to the workspace rather than to one repository (ideas, plans, specs).
 * Clients put, patch and delete notes and their blocks; writing them is part of Astra Member.
 */
export interface Note {
  kind: 'note'
  id: Id
  title: string
  /** The person who made it. */
  ownerId: Id
  createdAt: Timestamp
  /** When its title or a block last changed. */
  updatedAt: Timestamp
}

/**
 * One top-level block of a note. Each block is its own entity, so two people editing different blocks of a note
 * both keep their work.
 */
export interface NoteBlock {
  kind: 'noteBlock'
  id: Id
  noteId: Id
  /** Where the block sits in its note: blocks sort by `pos` as plain strings, then by `id` (`notes.ts`). */
  pos: string
  /** The block as JSON text: `{type, attrs?, content?}` (docs/PROTOCOL.md, "Notes"). */
  body: string
}

/** A runner node (the desktop app or astrad) that runs agents. Each node puts its own entry when it starts. */
export interface RunnerNode {
  kind: 'node'
  id: Id
  /** The machine's host name unless the node was given one. */
  name: string
  /** The person the node runs as. */
  ownerId: Id
  /** `macos`, `linux`, `windows`, … */
  platform: string
  startedAt: Timestamp
}

export type PlanTier = 'free' | 'pro'
/** Which Astra Member plan: Sync ($10 a month), Pro ($20) or Max ($100). Every one includes syncing. */
export type PlanLevel = 'sync' | 'pro' | 'max'

/**
 * A person's Astra plan; `pro` is Astra Member (any membership, the free trial included), which unlocks syncing,
 * remote access and monitoring, and `level` says which. Only the relay writes it, from Stripe and from the trial it
 * starts at sign-up; the id is the person's id.
 */
export interface Plan {
  kind: 'plan'
  id: Id
  personId: Id
  tier: PlanTier
  /** When the paid period (or the trial) ends: it renews then, unless `cancelAtPeriodEnd`. Null on the free tier. */
  renewsAt: Timestamp | null
  cancelAtPeriodEnd: boolean
  /** Which membership; null on the free tier, and on plans from before levels (which mean `sync`). */
  level: PlanLevel | null
  /** When the no-card trial ends (it stays set afterwards: a trial is once per person); null if there was none. */
  trialEndsAt: Timestamp | null
}

/** What someone a note is shared with may do with it: read it, also comment, or also edit it. */
export type NoteRole = 'view' | 'comment' | 'edit'
/** Who a note share is for: anyone with its link, anyone who signs in with its link, or one person. */
export type NoteShareScope = 'public' | 'invite' | 'person'

/**
 * Access to one note for people outside its workspace (docs/PROTOCOL.md, "Sharing a note"). A `public` or
 * `invite` share is a link, and its `id` is the link's secret. A `person` share is one signed-in person who
 * opened an invite link; the relay writes it.
 */
export interface NoteShare {
  kind: 'noteShare'
  id: Id
  noteId: Id
  role: NoteRole
  scope: NoteShareScope
  /** The person a `person` share is for; null for a link. */
  personId: Id | null
  /** That person's name, to list them without a `person` entity in the workspace. */
  personName: string | null
  createdBy: Id
  createdAt: Timestamp
}

/** A comment on a note, or on one of its blocks. */
export interface NoteComment {
  kind: 'noteComment'
  id: Id
  noteId: Id
  /** The block it is about; null for the note as a whole. */
  blockId: Id | null
  authorId: Id
  /** The author's name: a guest has no `person` entity in the workspace. */
  authorName: string
  body: string
  createdAt: Timestamp
  resolved: boolean
}

export type Entity =
  | Person
  | Repository
  | AgentConnection
  | Mission
  | MissionAgent
  | Task
  | Message
  | Approval
  | RaceResult
  | MergeRecord
  | Membership
  | AgentType
  | RunnerNode
  | Plan
  | Skill
  | McpServer
  | Note
  | NoteBlock
  | NoteShare
  | NoteComment

export type EntityKind = Entity['kind']
export type EntityOf<K extends EntityKind> = Extract<Entity, { kind: K }>

export interface Presence {
  personId: Id
  missionId: Id | null
  activity: string
  at: Timestamp
}

export interface State {
  workspaceId: Id
  me: Id
  people: Record<Id, Person>
  repositories: Record<Id, Repository>
  agents: Record<Id, AgentConnection>
  missions: Record<Id, Mission>
  missionAgents: Record<Id, MissionAgent>
  tasks: Record<Id, Task>
  messages: Record<Id, Message>
  approvals: Record<Id, Approval>
  results: Record<Id, RaceResult>
  merges: Record<Id, MergeRecord>
  memberships: Record<Id, Membership>
  agentTypes: Record<Id, AgentType>
  nodes: Record<Id, RunnerNode>
  plans: Record<Id, Plan>
  skills: Record<Id, Skill>
  mcpServers: Record<Id, McpServer>
  notes: Record<Id, Note>
  noteBlocks: Record<Id, NoteBlock>
  noteShares: Record<Id, NoteShare>
  noteComments: Record<Id, NoteComment>
  presence: Presence[]
}

export type Command =
  | { type: 'startMission'; missionId: Id }
  | { type: 'approve'; approvalId: Id }
  | { type: 'deny'; approvalId: Id }
  | { type: 'sendMessage'; missionId: Id; to: Id | null; body: string; side: Id | null }
  | { type: 'takeSteering'; missionAgentId: Id }
  | { type: 'releaseSteering'; missionAgentId: Id }
  | { type: 'pause'; missionAgentId: Id }
  | { type: 'resume'; missionAgentId: Id }
  | { type: 'merge'; resultId: Id }
  | { type: 'connectAgent'; agentId: Id }
  | { type: 'testAgent'; agentId: Id }
  | { type: 'disconnectAgent'; agentId: Id }
  | { type: 'switchAgent'; missionAgentId: Id; agentId: Id }
  | { type: 'setWorkMode'; missionAgentId: Id; workMode: WorkMode }
  | { type: 'setTopology'; missionId: Id; topology: Topology }
  | { type: 'addAgent'; missionAgentId: Id }
  | { type: 'removeAgent'; missionAgentId: Id }
  | { type: 'archiveMission'; missionId: Id; archived: boolean }
  | { type: 'deleteMission'; missionId: Id }

export type OpBody =
  | { type: 'put'; entity: Entity }
  | { type: 'patch'; entityKind: EntityKind; id: Id; fields: Record<string, unknown> }
  | { type: 'delete'; entityKind: EntityKind; id: Id }
  | { type: 'command'; node: Id; command: Command }
  | { type: 'commandResult'; commandOp: Id; ok: boolean; error: string | null }

export interface Op {
  id: Id
  hlc: string
  actor: Id
  body: OpBody
}

export interface Snapshot {
  state: State
  cursor: number
}

export interface Connectivity {
  online: boolean
  /**
   * `proRequired`: the sync server refuses to sync for this account until it is an Astra Member. The session is
   * still good and the client keeps retrying, so syncing starts by itself once the subscription is on.
   */
  relay: 'connected' | 'disconnected' | 'disabled' | 'proRequired'
}

/** Which State map holds each entity kind. */
export const collectionOf = {
  person: 'people',
  repository: 'repositories',
  agent: 'agents',
  mission: 'missions',
  missionAgent: 'missionAgents',
  task: 'tasks',
  message: 'messages',
  approval: 'approvals',
  result: 'results',
  merge: 'merges',
  membership: 'memberships',
  agentType: 'agentTypes',
  node: 'nodes',
  plan: 'plans',
  skill: 'skills',
  mcpServer: 'mcpServers',
  note: 'notes',
  noteBlock: 'noteBlocks',
  noteShare: 'noteShares',
  noteComment: 'noteComments',
} as const satisfies Record<EntityKind, keyof State>
