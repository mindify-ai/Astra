//! One mission as a phone shows it: its thread, what waits for the person, and its results.
//!
//! Mirrors `packages/app/src/shared/thread.tsx` (`messagesOf`, the approval dock) and `select.ts` (`canApprove`,
//! `canSteer`); `fixtures/thread-conformance.json` holds the cases both must pass.

use astra_protocol::policy::{may_decide, may_steer};
use astra_protocol::{
    Approval, ApprovalState, Author, Checks, DiffStats, LogLine, Message, MissionAgent,
    MissionAgentStatus, MissionStatus, Role, State,
};

use crate::{MissionLine, mission_line};

/// The newest messages a thread view holds. A long mission has thousands, and a phone shows the end of it.
pub const THREAD_LIMIT: usize = 200;

/// Who wrote a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Who {
    /// The person holding the phone.
    You,
    Person {
        name: String,
    },
    Agent {
        role: Role,
        name: String,
    },
    /// An agent that is no longer on the mission.
    Astra,
}

/// Something an agent asked before going on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalRow {
    pub id: String,
    /// The asking agent's role; `None` once it is off the mission.
    pub role: Option<Role>,
    pub prompt: String,
    pub command: Option<String>,
    pub state: ApprovalState,
    /// Whether the person holding the phone may answer it.
    pub may_decide: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadMessage {
    pub id: String,
    pub who: Who,
    pub body: String,
    /// When, as the protocol writes it (RFC 3339).
    pub at: String,
    /// What the agent did on the way: `edit src/x.ts`, `run pnpm test`.
    pub steps: Vec<LogLine>,
    pub approval: Option<ApprovalRow>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentRow {
    pub id: String,
    pub role: Role,
    /// The agent's name: `Claude Code`.
    pub name: String,
    pub status: MissionAgentStatus,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResultRow {
    pub id: String,
    pub label: String,
    pub branch: String,
    pub stats: DiffStats,
    pub checks: Checks,
    pub reviewer_pick: bool,
}

/// Everything the mission screen shows, read at one moment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissionThread {
    pub id: String,
    /// `014`.
    pub number: String,
    pub title: String,
    pub line: MissionLine,
    pub repository: Option<String>,
    pub branch: String,
    pub base_branch: String,
    /// The runner node it runs on, by name, when it is known.
    pub computer: Option<String>,
    /// Enabled agents, in the order they work.
    pub agents: Vec<AgentRow>,
    /// How many older messages are left out of `messages`.
    pub earlier: usize,
    /// The main thread's last [`THREAD_LIMIT`] messages, oldest first.
    pub messages: Vec<ThreadMessage>,
    /// Approvals nobody has answered yet, in id order: the first is the one to show.
    pub waiting: Vec<ApprovalRow>,
    /// Results that can still be merged; empty once the mission is merged.
    pub results: Vec<ResultRow>,
    /// May write to the thread.
    pub may_send: bool,
    /// May merge a result.
    pub may_merge: bool,
}

fn role_order(role: Role) -> u8 {
    match role {
        Role::Planner => 0,
        Role::Builder => 1,
        Role::Tester => 2,
        Role::Reviewer => 3,
        Role::Writer => 4,
    }
}

fn agent_name(state: &State, agent: &MissionAgent) -> String {
    state
        .agents
        .get(&agent.agent_id)
        .map(|a| a.name.clone())
        .unwrap_or_default()
}

fn approval_row(state: &State, approval: &Approval, me: &str) -> ApprovalRow {
    let agent = state.mission_agents.get(&approval.mission_agent_id);
    let policy = agent
        .and_then(|ma| state.agents.get(&ma.agent_id))
        .map(|a| a.command_policy);
    ApprovalRow {
        id: approval.id.clone(),
        role: agent.map(|ma| ma.role),
        prompt: approval.prompt.clone(),
        command: approval.command.clone(),
        state: approval.state,
        may_decide: may_decide(state, &approval.mission_id, me, policy),
    }
}

fn who(state: &State, author: &Author, me: &str) -> Who {
    match author {
        Author::Person { person_id } if person_id == me => Who::You,
        Author::Person { person_id } => Who::Person {
            name: state
                .people
                .get(person_id)
                .map(|p| p.name.clone())
                .unwrap_or_default(),
        },
        Author::Agent { mission_agent_id } => match state.mission_agents.get(mission_agent_id) {
            Some(agent) => Who::Agent {
                role: agent.role,
                name: agent_name(state, agent),
            },
            None => Who::Astra,
        },
    }
}

/// The mission as `me` sees it, or `None` when it does not exist (deleted, or not synced yet).
pub fn mission_thread(state: &State, mission_id: &str, me: &str) -> Option<MissionThread> {
    let mission = state.missions.get(mission_id)?;

    let mut agents: Vec<&MissionAgent> = state
        .mission_agents
        .values()
        .filter(|a| a.mission_id == mission_id && a.enabled)
        .collect();
    agents.sort_by(|a, b| (role_order(a.role), &a.id).cmp(&(role_order(b.role), &b.id)));

    let mut messages: Vec<&Message> = state
        .messages
        .values()
        .filter(|m| m.mission_id == mission_id && m.side.is_none())
        .collect();
    messages.sort_by(|a, b| (&a.at, &a.id).cmp(&(&b.at, &b.id)));
    let earlier = messages.len().saturating_sub(THREAD_LIMIT);

    // Map order is id order.
    let waiting: Vec<ApprovalRow> = state
        .approvals
        .values()
        .filter(|a| a.mission_id == mission_id && a.state == ApprovalState::Pending)
        .map(|a| approval_row(state, a, me))
        .collect();

    let open = mission.status != MissionStatus::Merged && mission.archived_at.is_none();
    let results: Vec<ResultRow> = if open {
        let mut results: Vec<_> = state
            .results
            .values()
            .filter(|r| r.mission_id == mission_id)
            .collect();
        results.sort_by(|a, b| (&a.label, &a.id).cmp(&(&b.label, &b.id)));
        results
            .into_iter()
            .map(|r| ResultRow {
                id: r.id.clone(),
                label: r.label.clone(),
                branch: r.branch.clone(),
                stats: r.stats,
                checks: r.checks,
                reviewer_pick: r.reviewer_pick,
            })
            .collect()
    } else {
        Vec::new()
    };

    Some(MissionThread {
        id: mission.id.clone(),
        number: format!("{:03}", mission.number),
        title: mission.title.clone(),
        line: mission_line(state, mission),
        repository: state
            .repositories
            .get(&mission.repo_id)
            .map(|r| r.name.clone()),
        branch: mission.branch.clone(),
        base_branch: mission.base_branch.clone(),
        computer: mission
            .node_id
            .as_ref()
            .and_then(|id| state.nodes.get(id))
            .map(|n| n.name.clone()),
        agents: agents
            .into_iter()
            .map(|a| AgentRow {
                id: a.id.clone(),
                role: a.role,
                name: agent_name(state, a),
                status: a.status,
                detail: a.status_detail.clone(),
            })
            .collect(),
        earlier,
        messages: messages[earlier..]
            .iter()
            .map(|m| ThreadMessage {
                id: m.id.clone(),
                who: who(state, &m.author, me),
                body: m.body.clone(),
                at: m.at.clone(),
                steps: m.log.clone(),
                approval: m
                    .approval_id
                    .as_ref()
                    .and_then(|id| state.approvals.get(id))
                    .map(|a| approval_row(state, a, me)),
            })
            .collect(),
        waiting,
        results,
        may_send: mission.archived_at.is_none() && may_steer(state, mission_id, me),
        may_merge: open && may_decide(state, mission_id, me, None),
    })
}

/// Who a message from the phone is for. While agents are at work it goes to all of them (`None`). Once they have
/// stopped, a runner node acts on a message only when it names the agent to start again, so it goes to the
/// builder, or to the first agent when the mission has no builder. The desktop thread asks under "To"; a phone
/// has one box.
pub fn reply_target(state: &State, mission_id: &str) -> Option<String> {
    let mut agents: Vec<&MissionAgent> = state
        .mission_agents
        .values()
        .filter(|a| a.mission_id == mission_id && a.enabled)
        .collect();
    let at_work = |a: &&MissionAgent| {
        matches!(
            a.status,
            MissionAgentStatus::Working | MissionAgentStatus::NeedsYou
        )
    };
    if agents.iter().any(at_work) {
        return None;
    }
    agents.sort_by(|a, b| (role_order(a.role), &a.id).cmp(&(role_order(b.role), &b.id)));
    agents
        .iter()
        .find(|a| a.role == Role::Builder)
        .or(agents.first())
        .map(|a| a.id.clone())
}
