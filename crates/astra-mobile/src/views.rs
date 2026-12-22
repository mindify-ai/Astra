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

impl From<core::MissionLine> for MissionLine {
    fn from(line: core::MissionLine) -> Self {
        use astra_protocol::{MissionStatus as S, Role as R};
        match line {
            core::MissionLine::AgentNeedsYou(role) => MissionLine::AgentNeedsYou {
                role: match role {
                    R::Planner => Role::Planner,
                    R::Builder => Role::Builder,
                    R::Tester => Role::Tester,
                    R::Reviewer => Role::Reviewer,
                    R::Writer => Role::Writer,
                },
            },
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
