//! Entity and value types. See `docs/PROTOCOL.md` ("Entities").

use serde::{Deserialize, Serialize};

macro_rules! string_enum {
    ($(#[$m:meta])* $name:ident { $($variant:ident),+ $(,)? }) => {
        $(#[$m])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub enum $name { $($variant),+ }
    };
}

string_enum!(
    /// Where a repository is hosted.
    RepoSource {
        Github,
        Gitlab,
        Local
    }
);
string_enum!(
    /// Agent catalogue category.
    AgentCategory {
        CodingAgent,
        Harness,
        Protocol,
        Local
    }
);
string_enum!(
    /// Where an agent runs.
    RunsOn { Local, Server }
);
string_enum!(
    /// When an agent's commands need approval.
    CommandPolicy {
        AskMe,
        AskSteerers,
        Auto
    }
);
string_enum!(
    /// Connection status of an agent.
    AgentStatus {
        Connected,
        SettingUp,
        NotConnected,
        Offline
    }
);
string_enum!(
    /// How a mission distributes work.
    MissionMode { Split, Race }
);
string_enum!(
    /// The shape a mission's agents work in. `solo`: one builder. `pipeline`: planner, builder, tester and
    /// reviewer in turn. `swarm`: a planner slices the work, builders take a slice each in parallel, and the
    /// slices are merged and reviewed. `race`: builders attempt the whole goal in parallel and a person merges
    /// one. `loop`: a builder and a reviewer go rounds until the reviewer passes the change.
    Topology {
        Solo,
        Pipeline,
        Swarm,
        Race,
        Loop
    }
);

impl Topology {
    /// Every topology, in the order clients offer them.
    pub const ALL: [Topology; 5] = [
        Topology::Solo,
        Topology::Pipeline,
        Topology::Swarm,
        Topology::Race,
        Topology::Loop,
    ];

    /// The mode a mission of this shape carries, for clients from before topologies.
    pub fn mode(self) -> MissionMode {
        match self {
            Topology::Race => MissionMode::Race,
            _ => MissionMode::Split,
        }
    }

    /// The camelCase name used on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            Topology::Solo => "solo",
            Topology::Pipeline => "pipeline",
            Topology::Swarm => "swarm",
            Topology::Race => "race",
            Topology::Loop => "loop",
        }
    }

    /// The topology with this wire name.
    pub fn parse(name: &str) -> Option<Topology> {
        Topology::ALL.into_iter().find(|t| t.as_str() == name)
    }

    /// Builders work on branches of their own (`<branch>-a`, `-b`, …) rather than in the mission's worktree.
    pub fn parallel_builders(self) -> bool {
        matches!(self, Topology::Swarm | Topology::Race)
    }
}

string_enum!(
    /// Where a mission's topology decision stands. `pending`: the runner node has yet to decide. `review`: the
    /// decision model was not confident, and a person picks. `decided`: `topology` is set and the mission runs.
    DecisionState {
        Pending,
        Review,
        Decided
    }
);
string_enum!(
    /// Who decided a mission's topology: the decision model (TypeSafe's Jev, asked through the relay), the
    /// runner node's own rules, or a person. On a `pending` decision it is who the client asks: `jev` (with the
    /// rules as the fallback) or `rules` (nothing leaves the node).
    DecisionSource { Jev, Rules, Person }
);
/// What a mission agent may do with its worktree. `build` is the default: it edits files and runs commands. `plan`
/// and `chat` are read-only: the agent reads and answers, and its runner node refuses every edit and command
/// (`plan` asks for a plan of the change, `chat` for a conversation).
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum WorkMode {
    #[default]
    Build,
    Plan,
    Chat,
}

impl WorkMode {
    /// Plan and chat leave the worktree as it is.
    pub fn read_only(self) -> bool {
        self != WorkMode::Build
    }
}

string_enum!(
    /// Mission lifecycle.
    MissionStatus {
        Draft,
        Working,
        NeedsYou,
        Done,
        Merged
    }
);
string_enum!(
    /// Who may decide approvals in a mission.
    ApprovalPolicy { Owner, Steerers }
);
string_enum!(
    /// Role of an agent inside a mission.
    Role {
        Planner,
        Builder,
        Tester,
        Reviewer,
        Writer
    }
);
string_enum!(
    /// Status of a mission agent.
    MissionAgentStatus {
        Idle,
        Queued,
        Working,
        NeedsYou,
        Done,
        Offline
    }
);
string_enum!(
    /// Board column of a task.
    TaskColumn {
        Queued,
        Working,
        NeedsYou,
        Done
    }
);
string_enum!(
    /// A person's Astra plan: `pro` is any Astra Member plan, the free trial included (syncing, remote access and
    /// monitoring). Which membership it is, is the plan's `level`.
    PlanTier { Free, Pro }
);
string_enum!(
    /// Which Astra Member plan: `sync` (US$10 a month: syncing, remote access, monitoring and a small Astra credit
    /// allowance), `pro` (US$20) and `max` (US$100), which add more Astra credit each month for the Astra agent
    /// on Astra Cloud and on Viorant.
    PlanLevel { Sync, Pro, Max }
);
string_enum!(
    /// Approval decision state.
    ApprovalState {
        Pending,
        Approved,
        Denied
    }
);
string_enum!(
    /// CI / check outcome.
    Checks {
        Passed,
        Failed,
        Pending,
        None
    }
);
string_enum!(
    /// What someone a note is shared with may do with it: read it, also comment, or also edit it.
    NoteRole {
        View,
        Comment,
        Edit
    }
);
string_enum!(
    /// Who a note share is for: anyone with its link, anyone who signs in with its link, or one person.
    NoteShareScope {
        Public,
        Invite,
        Person
    }
);
string_enum!(
    /// Mission membership access level.
    Access {
        Owner,
        Steer,
        Watch
    }
);
string_enum!(
    /// State of a plan step.
    PlanState {
        Done,
        Active,
        Pending
    }
);
string_enum!(
    /// Kind of a unified-diff line.
    DiffLineKind { Ctx, Add, Del }
);
string_enum!(
    /// Model routing policy of the built-in agent.
    ProviderPolicy { Auto, Cloud, Local }
);
/// Which provider Astra Agent runs on. `auto`: the person's Anthropic key on the runner node, else their OpenAI
/// key, else their Astra credit, else Astra Cloud. The others use that one only.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum AstraAgentProvider {
    #[default]
    Auto,
    Anthropic,
    Openai,
    Credit,
    Cloud,
}
string_enum!(
    /// Relay connectivity reported to local clients. `proRequired`: the relay refuses to sync for this account
    /// until it is an Astra Member (it keeps retrying, so syncing starts by itself once the subscription is on).
    RelayStatus {
        Connected,
        Disconnected,
        Disabled,
        ProRequired
    }
);

/// How Astra talks to an agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Adapter {
    /// Agent Client Protocol over the child's stdio.
    Acp { command: String, args: Vec<String> },
    /// LangGraph Server HTTP API.
    Langgraph { endpoint: String, graph: String },
    /// A hosted Viorant agent: `POST {endpoint}/run` with `{"task"}`, bearer run key from the runner node.
    Viorant { endpoint: String },
    /// Astra Agent, Astra's own coding agent, built into every runner node, on the provider chosen. Its keys are
    /// the runner node's secrets; for credit and Astra Cloud, the relay holds what it needs. None of that is part
    /// of the entity. Rows written before the provider choice (`{type:"astraAgent"}`) read as `auto`, no model.
    AstraAgent {
        #[serde(default)]
        provider: AstraAgentProvider,
        /// The model, for the providers it fits (`claude-…` for Anthropic and credit); `None`: the default.
        #[serde(default)]
        model: Option<String>,
    },
    /// Any command: prompt on stdin, text on stdout.
    Command { command: String, args: Vec<String> },
    /// The built-in Astra agent.
    Builtin {
        provider: ProviderPolicy,
        model: Option<String>,
    },
}

impl Adapter {
    /// Astra Agent on `auto`, with its default model: what the catalog connects.
    pub fn astra_agent() -> Self {
        Adapter::AstraAgent {
            provider: AstraAgentProvider::Auto,
            model: None,
        }
    }
}

/// The adapter an earlier version wrote for the agent it ran on OpenCode. It no longer exists, so a stored agent
/// that still names it loads as having no adapter (not connected) instead of making the whole op unreadable.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum RemovedAdapter {
    Opencode,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredAdapter {
    Removed(RemovedAdapter),
    Current(Adapter),
}

/// `Agent::adapter` as stored: [`Adapter`], or `None` for a removed one. Anything else unreadable is still an error.
fn adapter_or_none<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Adapter>, D::Error> {
    Ok(match Option::<StoredAdapter>::deserialize(d)? {
        Some(StoredAdapter::Current(adapter)) => Some(adapter),
        Some(StoredAdapter::Removed(_)) | None => None,
    })
}

/// Author of a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Author {
    Person { person_id: String },
    Agent { mission_agent_id: String },
}

/// One activity line (`edit src/x.ts`, `run pnpm test`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogLine {
    pub verb: String,
    pub target: String,
}

/// One step of an agent plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanStep {
    pub text: String,
    pub state: PlanState,
}

/// Diff size summary.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffStats {
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
}

/// One line of a file diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub text: String,
}

/// The diff of one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub lines: Vec<DiffLine>,
}

/// A person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub id: String,
    pub name: String,
    pub initials: String,
}

/// A repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    pub id: String,
    pub name: String,
    pub source: RepoSource,
    pub default_branch: String,
    pub path: Option<String>,
    pub remote_url: Option<String>,
}

/// How likely one topology is, in whole percent (0 to 100).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopologyOdds {
    pub topology: Topology,
    pub p: u8,
}

/// The typed decision about how a mission's agents are organised. Every number is whole percent (0 to 100), so
/// both implementations hold the same value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub state: DecisionState,
    pub source: DecisionSource,
    /// The chosen topology; null until decided. In `review` it is the most likely one.
    pub topology: Option<Topology>,
    /// How sure the decider was of `topology`. Null when a person chose, and while pending.
    pub confidence: Option<u8>,
    /// Every topology with its probability, most likely first. Empty when a person chose without a model.
    pub probabilities: Vec<TopologyOdds>,
    /// How much work the goal is (0 a one-line change, 100 a large cross-cutting one).
    pub size: Option<u8>,
    /// How risky the change is (0 safe, 100 touches money, auth, data or a public API).
    pub risk: Option<u8>,
    /// How likely the change needs a tester of its own.
    pub needs_tests: Option<u8>,
    /// The model that answered, as its provider named it; null for rules and people.
    pub model: Option<String>,
    /// The person who chose, when a person did.
    pub decided_by: Option<String>,
    pub decided_at: Option<String>,
}

impl Decision {
    /// A decision the client leaves to the runner node.
    pub fn pending(source: DecisionSource) -> Decision {
        Decision {
            state: DecisionState::Pending,
            source,
            topology: None,
            confidence: None,
            probabilities: Vec::new(),
            size: None,
            risk: None,
            needs_tests: None,
            model: None,
            decided_by: None,
            decided_at: None,
        }
    }
}

/// What a mission's prompt says beyond its goal: the checks that make it done, and what must hold throughout.
/// Clients read it from the prompt; runner nodes put it in every brief.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionSpec {
    pub done_when: Vec<String>,
    pub constraints: Vec<String>,
}

impl MissionSpec {
    pub fn is_empty(&self) -> bool {
        self.done_when.is_empty() && self.constraints.is_empty()
    }
}

/// A connected (or connectable) agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub category: AgentCategory,
    pub transport: String,
    #[serde(default, deserialize_with = "adapter_or_none")]
    pub adapter: Option<Adapter>,
    pub runs_on: RunsOn,
    pub node_id: Option<String>,
    pub command_policy: CommandPolicy,
    pub status: AgentStatus,
    pub requires_network: bool,
}

/// A mission: one goal, several agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mission {
    pub id: String,
    pub number: i64,
    pub title: String,
    pub short_name: String,
    pub goal: String,
    pub mode: MissionMode,
    pub repo_id: String,
    pub base_branch: String,
    pub branch: String,
    pub status: MissionStatus,
    pub approval_policy: ApprovalPolicy,
    pub owner_id: String,
    pub node_id: Option<String>,
    pub stats: Option<DiffStats>,
    pub created_at: String,
    /// When the owner archived it (hidden from the active lists, its agents stopped); null when active.
    #[serde(default)]
    pub archived_at: Option<String>,
    /// The shape its agents work in. Null in a mission from before topologies (its `mode` and agents say), and
    /// until the decision is made.
    #[serde(default)]
    pub topology: Option<Topology>,
    /// How the topology was, or is being, decided. Null in a mission whose team a person set by hand.
    #[serde(default)]
    pub decision: Option<Decision>,
    /// The checks and constraints read from the prompt, if it had any.
    #[serde(default)]
    pub spec: Option<MissionSpec>,
    /// What the agents a runner node seats for this mission may do (missing in older ops: build). A mission
    /// agent's own `workMode` is what counts once it exists.
    #[serde(default)]
    pub work_mode: WorkMode,
}

impl Mission {
    /// The shape this mission runs in: its topology, else what its mode and the number of its enabled agents
    /// say (a mission from before topologies).
    pub fn shape(&self, enabled_agents: usize) -> Topology {
        self.topology.unwrap_or(match self.mode {
            MissionMode::Race => Topology::Race,
            MissionMode::Split if enabled_agents <= 1 => Topology::Solo,
            MissionMode::Split => Topology::Pipeline,
        })
    }
}

/// An agent assigned to a mission with a role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionAgent {
    pub id: String,
    pub mission_id: String,
    pub agent_id: String,
    pub role: Role,
    pub enabled: bool,
    pub status: MissionAgentStatus,
    pub status_detail: Option<String>,
    pub steered_by: Option<String>,
    pub task: Option<String>,
    pub started_at: Option<String>,
    pub branch: Option<String>,
    pub latest: Vec<LogLine>,
    /// The custom agent type this agent was added as (its instructions join the role's brief).
    #[serde(default)]
    pub agent_type_id: Option<String>,
    /// Build, plan only or chat only (missing in older ops: build).
    #[serde(default)]
    pub work_mode: WorkMode,
}

/// A custom agent type: a base role on a default agent (vendor or harness), with its own instructions
/// ("Security reviewer" = reviewer on Codex, told to look for injection bugs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentType {
    pub id: String,
    pub name: String,
    pub role: Role,
    pub agent_id: String,
    pub instructions: String,
}

/// A skill: named instructions every agent in the workspace gets in its brief. Clients put, patch and delete
/// them; a runner node adds each enabled skill to the brief of every turn it starts, whatever the adapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub id: String,
    pub name: String,
    /// When to use it, in a line.
    pub description: String,
    pub instructions: String,
    pub enabled: bool,
}

/// A note: a page of blocks that belongs to the workspace rather than to one repository (ideas, plans, specs).
/// Clients put, patch and delete notes and their blocks (see "Notes" in docs/PROTOCOL.md).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub title: String,
    /// The person who made it.
    pub owner_id: String,
    pub created_at: String,
    /// When its title or a block last changed.
    pub updated_at: String,
}

/// One top-level block of a note. Each block is its own entity, so two people editing different blocks of a
/// note both keep their work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteBlock {
    pub id: String,
    pub note_id: String,
    /// Where the block sits in its note: blocks sort by `pos` as plain strings, then by `id`.
    pub pos: String,
    /// The block as JSON text: `{type, attrs?, content?}` (see "Notes" in docs/PROTOCOL.md).
    pub body: String,
}

/// Access to one note for people outside its workspace (see "Sharing a note" in docs/PROTOCOL.md). A `public`
/// or `invite` share is a link, and its `id` is the link's secret. A `person` share is one signed-in person
/// who opened an invite link; the relay writes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteShare {
    pub id: String,
    pub note_id: String,
    pub role: NoteRole,
    pub scope: NoteShareScope,
    /// The person a `person` share is for; null for a link.
    pub person_id: Option<String>,
    /// That person's name, to list them without a `person` entity in the workspace.
    pub person_name: Option<String>,
    pub created_by: String,
    pub created_at: String,
}

/// A comment on a note, or on one of its blocks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteComment {
    pub id: String,
    pub note_id: String,
    /// The block it is about; null for the note as a whole.
    pub block_id: Option<String>,
    pub author_id: String,
    /// The author's name: a guest has no `person` entity in the workspace.
    pub author_name: String,
    pub body: String,
    pub created_at: String,
    pub resolved: bool,
}

/// One variable or header for an MCP server. `value` null means a secret: each runner node supplies it from
/// its own secret store, and it never enters an op.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpValue {
    pub name: String,
    pub value: Option<String>,
}

/// How an agent reaches an MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpTransport {
    /// A command the agent starts and talks to over stdio.
    Stdio {
        command: String,
        args: Vec<String>,
        env: Vec<McpValue>,
    },
    /// A server reached over streamable HTTP.
    Http { url: String, headers: Vec<McpValue> },
}

/// An MCP server the workspace offers its agents. Clients put, patch and delete them; a runner node hands the
/// enabled ones to every agent session that takes MCP servers (the ACP adapter) when the session starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub id: String,
    /// The name agents see the server under.
    pub name: String,
    pub transport: McpTransport,
    pub enabled: bool,
}

/// A runner node (the desktop app or `astrad`) that runs agents for the workspace. Each runner node puts its
/// own entry when it starts; clients pick one as the place an agent runs (`agent.nodeId`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerNode {
    pub id: String,
    /// Display name: the machine's host name unless the node was given one.
    pub name: String,
    /// The person the node runs as (whose session it signed in to the relay with).
    pub owner_id: String,
    /// The operating system: `macos`, `linux`, `windows`, ...
    pub platform: String,
    /// When the node last started.
    pub started_at: String,
}

/// A person's Astra plan. Only the relay writes it (from Stripe, on a subscription change or sign-in); it
/// rejects pushed ops that touch a plan. The id is the person's id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub id: String,
    pub person_id: String,
    pub tier: PlanTier,
    /// When the paid period ends (it renews then unless `cancel_at_period_end`); null on the free tier.
    pub renews_at: Option<String>,
    /// The subscription ends at `renews_at` instead of renewing.
    pub cancel_at_period_end: bool,
    /// Which membership a `pro` tier is; null on the free tier. Plans written before levels existed read as null
    /// and mean `sync`.
    #[serde(default)]
    pub level: Option<PlanLevel>,
    /// While on the free trial the relay starts at sign-up (no card): when it ends. It stays set after the trial
    /// ends, so a trial is once per person. Null for someone who never had one.
    #[serde(default)]
    pub trial_ends_at: Option<String>,
}

/// A board task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub mission_id: String,
    pub title: String,
    pub role: Role,
    pub mission_agent_id: Option<String>,
    pub column: TaskColumn,
    pub note: Option<String>,
    pub merged_by: Option<String>,
    pub approval_id: Option<String>,
    pub order: i64,
}

/// A thread message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub mission_id: String,
    pub author: Author,
    pub steering: Option<String>,
    pub to: Option<String>,
    pub body: String,
    pub plan: Vec<PlanStep>,
    pub log: Vec<LogLine>,
    pub approval_id: Option<String>,
    pub at: String,
    /// The side thread it belongs to (`side-<ulid>`, chosen by the client); null for the main thread.
    #[serde(default)]
    pub side: Option<String>,
}

/// An approval request raised by an agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub mission_id: String,
    pub mission_agent_id: String,
    pub prompt: String,
    pub command: Option<String>,
    pub state: ApprovalState,
    pub decided_by: Option<String>,
    pub decided_at: Option<String>,
}

/// A mission result (one per raced builder, one for a split mission). Wire kind: `result`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionResult {
    pub id: String,
    pub mission_id: String,
    pub label: String,
    pub mission_agent_id: String,
    pub branch: String,
    pub stats: DiffStats,
    pub checks: Checks,
    pub reviewer_pick: bool,
    pub diff: Vec<DiffFile>,
}

/// A merge record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Merge {
    pub id: String,
    pub mission_id: String,
    pub result_id: Option<String>,
    pub into: String,
    pub stats: DiffStats,
    pub checks: Checks,
    pub approved_by: String,
    pub note: Option<String>,
    pub kept_branches: Vec<String>,
    pub at: String,
}

/// Mission membership. `id` is `"<missionId>:<personId>"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Membership {
    pub id: String,
    pub mission_id: String,
    pub person_id: String,
    pub access: Access,
}

impl Membership {
    /// The canonical membership id.
    pub fn id_for(mission_id: &str, person_id: &str) -> String {
        format!("{mission_id}:{person_id}")
    }
}

/// Ephemeral presence (relayed, never stored in the op log).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    pub person_id: String,
    pub mission_id: Option<String>,
    pub activity: String,
    pub at: String,
}

/// The `missionId` of the messages people exchange with the commander in Mission Control. It names no mission: a
/// conversation is a side thread of it, and a runner node from before Mission Control refuses the command as one
/// for an unknown mission.
pub const MISSION_CONTROL: &str = "mission-control";
/// The author (`missionAgentId`) of the commander's answers in Mission Control. No mission agent has this id.
pub const COMMANDER: &str = "commander";

string_enum!(
    /// Discriminant of [`Entity`] (the `kind` field / `entityKind` in ops).
    EntityKind {
        Person,
        Repository,
        Agent,
        Mission,
        MissionAgent,
        Task,
        Message,
        Approval,
        Result,
        Merge,
        Membership,
        AgentType,
        Node,
        Plan,
        Skill,
        McpServer,
        Note,
        NoteBlock,
        NoteShare,
        NoteComment
    }
);

impl EntityKind {
    /// All kinds.
    pub const ALL: [EntityKind; 20] = [
        EntityKind::Person,
        EntityKind::Repository,
        EntityKind::Agent,
        EntityKind::Mission,
        EntityKind::MissionAgent,
        EntityKind::Task,
        EntityKind::Message,
        EntityKind::Approval,
        EntityKind::Result,
        EntityKind::Merge,
        EntityKind::Membership,
        EntityKind::AgentType,
        EntityKind::Node,
        EntityKind::Plan,
        EntityKind::Skill,
        EntityKind::McpServer,
        EntityKind::Note,
        EntityKind::NoteBlock,
        EntityKind::NoteShare,
        EntityKind::NoteComment,
    ];

    /// The wire string (`"missionAgent"`).
    pub fn as_str(self) -> &'static str {
        match self {
            EntityKind::Person => "person",
            EntityKind::Repository => "repository",
            EntityKind::Agent => "agent",
            EntityKind::Mission => "mission",
            EntityKind::MissionAgent => "missionAgent",
            EntityKind::Task => "task",
            EntityKind::Message => "message",
            EntityKind::Approval => "approval",
            EntityKind::Result => "result",
            EntityKind::Merge => "merge",
            EntityKind::Membership => "membership",
            EntityKind::AgentType => "agentType",
            EntityKind::Node => "node",
            EntityKind::Plan => "plan",
            EntityKind::Skill => "skill",
            EntityKind::McpServer => "mcpServer",
            EntityKind::Note => "note",
            EntityKind::NoteBlock => "noteBlock",
            EntityKind::NoteShare => "noteShare",
            EntityKind::NoteComment => "noteComment",
        }
    }

    /// Parse the wire string.
    pub fn parse(s: &str) -> Option<EntityKind> {
        EntityKind::ALL.into_iter().find(|k| k.as_str() == s)
    }
}

impl std::fmt::Display for EntityKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Any entity, tagged by `kind`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Entity {
    Person(Person),
    Repository(Repository),
    Agent(Agent),
    Mission(Mission),
    MissionAgent(MissionAgent),
    Task(Task),
    Message(Message),
    Approval(Approval),
    Result(MissionResult),
    Merge(Merge),
    Membership(Membership),
    AgentType(AgentType),
    Node(RunnerNode),
    Plan(Plan),
    Skill(Skill),
    McpServer(McpServer),
    Note(Note),
    NoteBlock(NoteBlock),
    NoteShare(NoteShare),
    NoteComment(NoteComment),
}

impl Entity {
    /// The entity's kind.
    pub fn kind(&self) -> EntityKind {
        match self {
            Entity::Person(_) => EntityKind::Person,
            Entity::Repository(_) => EntityKind::Repository,
            Entity::Agent(_) => EntityKind::Agent,
            Entity::Mission(_) => EntityKind::Mission,
            Entity::MissionAgent(_) => EntityKind::MissionAgent,
            Entity::Task(_) => EntityKind::Task,
            Entity::Message(_) => EntityKind::Message,
            Entity::Approval(_) => EntityKind::Approval,
            Entity::Result(_) => EntityKind::Result,
            Entity::Merge(_) => EntityKind::Merge,
            Entity::Membership(_) => EntityKind::Membership,
            Entity::AgentType(_) => EntityKind::AgentType,
            Entity::Node(_) => EntityKind::Node,
            Entity::Plan(_) => EntityKind::Plan,
            Entity::Skill(_) => EntityKind::Skill,
            Entity::McpServer(_) => EntityKind::McpServer,
            Entity::Note(_) => EntityKind::Note,
            Entity::NoteBlock(_) => EntityKind::NoteBlock,
            Entity::NoteShare(_) => EntityKind::NoteShare,
            Entity::NoteComment(_) => EntityKind::NoteComment,
        }
    }

    /// The entity's id.
    pub fn id(&self) -> &str {
        match self {
            Entity::Person(e) => &e.id,
            Entity::Repository(e) => &e.id,
            Entity::Agent(e) => &e.id,
            Entity::Mission(e) => &e.id,
            Entity::MissionAgent(e) => &e.id,
            Entity::Task(e) => &e.id,
            Entity::Message(e) => &e.id,
            Entity::Approval(e) => &e.id,
            Entity::Result(e) => &e.id,
            Entity::Merge(e) => &e.id,
            Entity::Membership(e) => &e.id,
            Entity::AgentType(e) => &e.id,
            Entity::Node(e) => &e.id,
            Entity::Plan(e) => &e.id,
            Entity::Skill(e) => &e.id,
            Entity::McpServer(e) => &e.id,
            Entity::Note(e) => &e.id,
            Entity::NoteBlock(e) => &e.id,
            Entity::NoteShare(e) => &e.id,
            Entity::NoteComment(e) => &e.id,
        }
    }

    /// The entity as a JSON object (including `kind`).
    pub fn to_json(&self) -> serde_json::Map<String, serde_json::Value> {
        match serde_json::to_value(self) {
            Ok(serde_json::Value::Object(map)) => map,
            // Entities always serialize to objects; keep this total without panicking.
            _ => serde_json::Map::new(),
        }
    }

    /// Parse an entity from a JSON object of the given kind (a `kind` field, if present, is overwritten).
    pub fn from_json(
        kind: EntityKind,
        mut map: serde_json::Map<String, serde_json::Value>,
    ) -> Result<Entity, serde_json::Error> {
        map.insert(
            "kind".into(),
            serde_json::Value::String(kind.as_str().into()),
        );
        serde_json::from_value(serde_json::Value::Object(map))
    }
}

macro_rules! entity_from {
    ($($ty:ident => $variant:ident),+ $(,)?) => {
        $(impl From<$ty> for Entity {
            fn from(e: $ty) -> Self { Entity::$variant(e) }
        })+
    };
}

entity_from!(
    Person => Person,
    Repository => Repository,
    Agent => Agent,
    Mission => Mission,
    MissionAgent => MissionAgent,
    Task => Task,
    Message => Message,
    Approval => Approval,
    MissionResult => Result,
    Merge => Merge,
    Membership => Membership,
    AgentType => AgentType,
    RunnerNode => Node,
    Plan => Plan,
    Skill => Skill,
    McpServer => McpServer,
    Note => Note,
    NoteBlock => NoteBlock,
    NoteShare => NoteShare,
    NoteComment => NoteComment,
);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn agent(adapter: serde_json::Value) -> serde_json::Value {
        json!({
            "kind": "agent", "id": "a", "name": "A", "vendor": "V", "category": "codingAgent",
            "transport": "t", "adapter": adapter, "runsOn": "local", "nodeId": null,
            "commandPolicy": "askMe", "status": "notConnected", "requiresNetwork": false
        })
    }

    #[test]
    fn a_removed_adapter_loads_as_none() {
        let legacy = agent(json!({ "type": "opencode", "model": "m" }));
        let Entity::Agent(a) = serde_json::from_value(legacy.clone()).unwrap() else {
            panic!("an agent");
        };
        assert_eq!(a.adapter, None);
        let bytes = rmp_serde::to_vec_named(&legacy).unwrap();
        let Entity::Agent(a) = rmp_serde::from_slice(&bytes).unwrap() else {
            panic!("an agent");
        };
        assert_eq!(a.adapter, None);
    }

    #[test]
    fn other_adapters_are_unchanged_and_garbage_still_errors() {
        let Entity::Agent(a) =
            serde_json::from_value(agent(json!({ "type": "astraAgent" }))).unwrap()
        else {
            panic!("an agent");
        };
        // A row from before the provider choice reads as `auto`.
        assert_eq!(a.adapter, Some(Adapter::astra_agent()));
        let Entity::Agent(a) = serde_json::from_value(agent(json!({
            "type": "astraAgent", "provider": "openai", "model": "gpt-x"
        })))
        .unwrap() else {
            panic!("an agent");
        };
        assert_eq!(
            a.adapter,
            Some(Adapter::AstraAgent {
                provider: AstraAgentProvider::Openai,
                model: Some("gpt-x".into())
            })
        );
        assert_eq!(
            serde_json::to_value(Adapter::astra_agent()).unwrap(),
            json!({"type": "astraAgent", "provider": "auto", "model": null})
        );
        let Entity::Agent(a) = serde_json::from_value(agent(json!(null))).unwrap() else {
            panic!("an agent");
        };
        assert_eq!(a.adapter, None);
        assert!(serde_json::from_value::<Entity>(agent(json!({ "type": "nope" }))).is_err());
        assert!(serde_json::from_value::<Entity>(agent(json!(7))).is_err());
    }
}
