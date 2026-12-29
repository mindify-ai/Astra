//! The views the apps draw, as types UniFFI can carry.

use astra_client_core as core;

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Tone {
    Idle,
    Working,
    NeedsYou,
    Success,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Role {
    Planner,
    Builder,
    Tester,
    Reviewer,
    Writer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MissionStatus {
    Draft,
    Working,
    NeedsYou,
    Done,
    Merged,
}

/// How a mission stands: who waits for the person, or its status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MissionLine {
    AgentNeedsYou { role: Role },
    PickResult,
    Status { status: MissionStatus },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MissionRow {
    pub id: String,
    /// `014`.
    pub number: String,
    pub title: String,
    pub line: MissionLine,
    pub tone: Tone,
    /// Set when the workspace has more than one repository.
    pub repository: Option<String>,
}

/// How this device stands with the sync server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Connection {
    /// Trying, for a few seconds after opening or coming back. Not worth a warning yet.
    Connecting,
    Online,
    Offline,
    /// The server syncs only for Astra Members.
    MembersOnly,
    /// The session ran out: sign in again.
    SignedOut,
}

/// Everything the Missions screen shows, read at one moment.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct WorkspaceView {
    /// False until the workspace has a repository, which a computer adds.
    pub has_repository: bool,
    pub active: Vec<MissionRow>,
    pub done: Vec<MissionRow>,
    pub archived: Vec<MissionRow>,
    pub connection: Connection,
    pub conversation: Vec<crate::ControlMessage>,
    pub can_ask: bool,
    pub control_notice: Option<Notice>,
}

impl From<core::Tone> for Tone {
    fn from(t: core::Tone) -> Self {
        match t {
            core::Tone::Idle => Tone::Idle,
            core::Tone::Working => Tone::Working,
            core::Tone::NeedsYou => Tone::NeedsYou,
            core::Tone::Success => Tone::Success,
        }
    }
}

fn role(role: astra_protocol::Role) -> Role {
    use astra_protocol::Role as R;
    match role {
        R::Planner => Role::Planner,
        R::Builder => Role::Builder,
        R::Tester => Role::Tester,
        R::Reviewer => Role::Reviewer,
        R::Writer => Role::Writer,
    }
}

impl From<core::MissionLine> for MissionLine {
    fn from(line: core::MissionLine) -> Self {
        use astra_protocol::MissionStatus as S;
        match line {
            core::MissionLine::AgentNeedsYou(r) => MissionLine::AgentNeedsYou { role: role(r) },
            core::MissionLine::PickResult => MissionLine::PickResult,
            core::MissionLine::Status(status) => MissionLine::Status {
                status: match status {
                    S::Draft => MissionStatus::Draft,
                    S::Working => MissionStatus::Working,
                    S::NeedsYou => MissionStatus::NeedsYou,
                    S::Done => MissionStatus::Done,
                    S::Merged => MissionStatus::Merged,
                },
            },
        }
    }
}

impl From<core::MissionRow> for MissionRow {
    fn from(row: core::MissionRow) -> Self {
        MissionRow {
            tone: row.line.tone().into(),
            line: row.line.into(),
            id: row.id,
            number: row.number,
            title: row.title,
            repository: row.repository,
        }
    }
}

pub(crate) fn rows(rows: Vec<core::MissionRow>) -> Vec<MissionRow> {
    rows.into_iter().map(Into::into).collect()
}

// One mission.

/// Who wrote a message.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Who {
    /// The person holding the phone.
    You,
    Person {
        name: String,
    },
    Agent {
        role: Role,
        /// `Claude Code`.
        name: String,
    },
    /// An agent that is no longer on the mission.
    Astra,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum AgentStatus {
    Idle,
    Queued,
    Working,
    NeedsYou,
    Done,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum ApprovalState {
    Pending,
    Approved,
    Denied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Checks {
    Passed,
    Failed,
    Pending,
    /// The mission has no checks.
    NotRun,
}

/// Something an agent asked before going on.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ApprovalRow {
    pub id: String,
    /// The asking agent's role; `None` once it is off the mission.
    pub role: Option<Role>,
    pub prompt: String,
    /// The command it wants to run, when it is one.
    pub command: Option<String>,
    pub state: ApprovalState,
    /// Whether this person may answer it.
    pub may_decide: bool,
}

/// One thing an agent did: `edit` `src/x.ts`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Step {
    pub verb: String,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ThreadMessage {
    pub id: String,
    pub who: Who,
    /// Markdown.
    pub body: String,
    /// Seconds since 1970, or 0 when the message has no readable time.
    pub at: i64,
    pub steps: Vec<Step>,
    pub approval: Option<ApprovalRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct AgentRow {
    pub id: String,
    pub role: Role,
    pub name: String,
    pub status: AgentStatus,
    /// What it is doing, in its own words.
    pub detail: Option<String>,
}

/// A finished piece of work that can be looked at and merged.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ResultRow {
    pub id: String,
    /// `A`, `B` when builders raced; often empty otherwise.
    pub label: String,
    pub branch: String,
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
    pub checks: Checks,
    /// The reviewer's choice among several.
    pub reviewer_pick: bool,
}

/// What became of the last thing this phone asked the computer to do in a mission.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Notice {
    /// The computer has not answered for a while: asleep, offline or closed. It answers when it is back.
    NoAnswer,
    /// The computer said no. `detail` is its own explanation.
    Refused { detail: String },
}

/// Everything the mission screen shows, read at one moment.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MissionView {
    pub id: String,
    /// `014`.
    pub number: String,
    pub title: String,
    pub line: MissionLine,
    pub tone: Tone,
    pub repository: Option<String>,
    pub branch: String,
    pub base_branch: String,
    /// The computer it runs on, by name.
    pub computer: Option<String>,
    pub agents: Vec<AgentRow>,
    /// How many older messages are left out.
    pub earlier: u32,
    /// The end of the thread, oldest first.
    pub messages: Vec<ThreadMessage>,
    /// Approvals nobody has answered, the one to show first.
    pub waiting: Vec<ApprovalRow>,
    /// Results that can still be merged.
    pub results: Vec<ResultRow>,
    pub may_send: bool,
    pub may_merge: bool,
    pub notice: Option<Notice>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum DiffKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct DiffLine {
    pub kind: DiffKind,
    pub text: String,
}

/// One file of a result's changes.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct DiffFile {
    pub path: String,
    pub additions: u32,
    pub deletions: u32,
    pub lines: Vec<DiffLine>,
    /// Lines left out of a very long file.
    pub more: u32,
}

/// A repository a mission can work on.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct RepositoryChoice {
    pub id: String,
    pub name: String,
    pub default_branch: String,
}

/// A computer with at least one connected agent.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ComputerChoice {
    pub id: String,
    pub name: String,
    pub agents: u32,
}

/// What a new mission can be started with. The first of each is the one to offer.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct StartOptions {
    pub repositories: Vec<RepositoryChoice>,
    /// Empty: no computer has a connected agent yet.
    pub computers: Vec<ComputerChoice>,
}

fn approval(a: core::ApprovalRow) -> ApprovalRow {
    use astra_protocol::ApprovalState as S;
    ApprovalRow {
        id: a.id,
        role: a.role.map(role),
        prompt: a.prompt,
        command: a.command,
        state: match a.state {
            S::Pending => ApprovalState::Pending,
            S::Approved => ApprovalState::Approved,
            S::Denied => ApprovalState::Denied,
        },
        may_decide: a.may_decide,
    }
}

fn seconds(at: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(at)
        .map(|t| t.timestamp())
        .unwrap_or(0)
}

pub(crate) fn mission(thread: core::MissionThread, notice: Option<Notice>) -> MissionView {
    use astra_protocol::{Checks as C, MissionAgentStatus as A};
    MissionView {
        id: thread.id,
        number: thread.number,
        title: thread.title,
        tone: thread.line.tone().into(),
        line: thread.line.into(),
        repository: thread.repository,
        branch: thread.branch,
        base_branch: thread.base_branch,
        computer: thread.computer,
        agents: thread
            .agents
            .into_iter()
            .map(|a| AgentRow {
                id: a.id,
                role: role(a.role),
                name: a.name,
                status: match a.status {
                    A::Idle => AgentStatus::Idle,
                    A::Queued => AgentStatus::Queued,
                    A::Working => AgentStatus::Working,
                    A::NeedsYou => AgentStatus::NeedsYou,
                    A::Done => AgentStatus::Done,
                    A::Offline => AgentStatus::Offline,
                },
                detail: a.detail,
            })
            .collect(),
        earlier: count(thread.earlier),
        messages: thread
            .messages
            .into_iter()
            .map(|m| ThreadMessage {
                id: m.id,
                who: match m.who {
                    core::Who::You => Who::You,
                    core::Who::Person { name } => Who::Person { name },
                    core::Who::Agent { role: r, name } => Who::Agent {
                        role: role(r),
                        name,
                    },
                    core::Who::Astra => Who::Astra,
                },
                body: m.body,
                at: seconds(&m.at),
                steps: m
                    .steps
                    .into_iter()
                    .map(|s| Step {
                        verb: s.verb,
                        target: s.target,
                    })
                    .collect(),
                approval: m.approval.map(approval),
            })
            .collect(),
        waiting: thread.waiting.into_iter().map(approval).collect(),
        results: thread
            .results
            .into_iter()
            .map(|r| ResultRow {
                id: r.id,
                label: r.label,
                branch: r.branch,
                files: r.stats.files,
                additions: r.stats.additions,
                deletions: r.stats.deletions,
                checks: match r.checks {
                    C::Passed => Checks::Passed,
                    C::Failed => Checks::Failed,
                    C::Pending => Checks::Pending,
                    C::None => Checks::NotRun,
                },
                reviewer_pick: r.reviewer_pick,
            })
            .collect(),
        may_send: thread.may_send,
        may_merge: thread.may_merge,
        notice,
    }
}

/// The lines of one file a phone shows before it says how many more there are.
const DIFF_LINES: usize = 400;

pub(crate) fn diff(files: &[astra_protocol::DiffFile]) -> Vec<DiffFile> {
    use astra_protocol::DiffLineKind as K;
    files
        .iter()
        .map(|file| {
            let of = |kind: K| count(file.lines.iter().filter(|l| l.kind == kind).count());
            DiffFile {
                path: file.path.clone(),
                additions: of(K::Add),
                deletions: of(K::Del),
                lines: file
                    .lines
                    .iter()
                    .take(DIFF_LINES)
                    .map(|l| DiffLine {
                        kind: match l.kind {
                            K::Ctx => DiffKind::Context,
                            K::Add => DiffKind::Added,
                            K::Del => DiffKind::Removed,
                        },
                        text: l.text.clone(),
                    })
                    .collect(),
                more: count(file.lines.len().saturating_sub(DIFF_LINES)),
            }
        })
        .collect()
}

pub(crate) fn start_options(options: core::StartOptions) -> StartOptions {
    StartOptions {
        repositories: options
            .repositories
            .into_iter()
            .map(|r| RepositoryChoice {
                id: r.id,
                name: r.name,
                default_branch: r.default_branch,
            })
            .collect(),
        computers: options
            .computers
            .into_iter()
            .map(|c| ComputerChoice {
                id: c.id,
                name: c.name,
                agents: count(c.agents),
            })
            .collect(),
    }
}

fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}
