//! What the person does from the phone, as the ops a client writes: the human message and the mission with its
//! membership as puts, everything else as a command for the mission's runner node (`docs/PROTOCOL.md`, "Who
//! writes what"). Mirrors `packages/client/src/actions.ts`.

use astra_client_core as core;
use astra_protocol::{
    ApprovalPolicy, Author, Command, Decision, DecisionSource, Entity, Membership, Message,
    Mission, MissionMode, MissionStatus, OpBody, State, WorkMode, now_rfc3339,
};

/// The node commands go to when a mission names none: the desktop app's own, in a workspace that never synced.
pub(crate) const DEFAULT_NODE: &str = "n-local";

/// What to write, and the mission it is about.
pub(crate) struct Action {
    pub mission_id: String,
    pub bodies: Vec<OpBody>,
}

fn command(state: &State, mission_id: &str, command: Command) -> OpBody {
    let node = state
        .missions
        .get(mission_id)
        .and_then(|m| m.node_id.clone())
        .unwrap_or_else(|| DEFAULT_NODE.into());
    OpBody::Command { node, command }
}

pub(crate) fn id_tail() -> String {
    ulid::Ulid::generate().to_string().to_lowercase()
}

fn message(id: String, mission_id: &str, me: &str, to: Option<&str>, body: &str) -> Entity {
    Entity::Message(Message {
        id,
        mission_id: mission_id.into(),
        author: Author::Person {
            person_id: me.into(),
        },
        steering: to.map(Into::into),
        to: to.map(Into::into),
        body: body.into(),
        plan: Vec::new(),
        log: Vec::new(),
        approval_id: None,
        at: now_rfc3339(),
        side: None,
    })
}

/// A message to the mission: to every agent at work, or to the one that picks the work up again when all have
/// stopped. `None` when there is nothing to send or nowhere to send it.
pub(crate) fn send_message(state: &State, mission_id: &str, body: &str) -> Option<Action> {
    let body = body.trim();
    if body.is_empty() || !state.missions.contains_key(mission_id) {
        return None;
    }
    let to = core::reply_target(state, mission_id);
    Some(Action {
        mission_id: mission_id.into(),
        bodies: vec![
            OpBody::Put {
                entity: message(
                    format!("msg-{}", id_tail()),
                    mission_id,
                    &state.me,
                    to.as_deref(),
                    body,
                ),
            },
            command(
                state,
                mission_id,
                Command::SendMessage {
                    mission_id: mission_id.into(),
                    to,
                    body: body.into(),
                    side: None,
                },
            ),
        ],
    })
}

pub(crate) fn decide(state: &State, approval_id: &str, allow: bool) -> Option<Action> {
    let approval = state.approvals.get(approval_id)?;
    let approval_id = approval_id.to_string();
    Some(Action {
        mission_id: approval.mission_id.clone(),
        bodies: vec![command(
            state,
            &approval.mission_id,
            if allow {
                Command::Approve { approval_id }
            } else {
                Command::Deny { approval_id }
            },
        )],
    })
}

pub(crate) fn merge(state: &State, result_id: &str) -> Option<Action> {
    let result = state.results.get(result_id)?;
    Some(Action {
        mission_id: result.mission_id.clone(),
        bodies: vec![command(
            state,
            &result.mission_id,
            Command::Merge {
                result_id: result_id.into(),
            },
        )],
    })
}

/// A new mission on `computer_id`, which decides how to organise it and seats the team from its own connected
/// agents. `None` when the goal is empty or the repository or computer is not one of [`core::start_options`].
pub(crate) fn start_mission(
    state: &State,
    goal: &str,
    repository_id: &str,
    computer_id: &str,
) -> Option<Action> {
    let goal = goal.trim();
    let repository = state.repositories.get(repository_id)?;
    let options = core::start_options(state, &state.me);
    if goal.is_empty() || !options.computers.iter().any(|c| c.id == computer_id) {
        return None;
    }
    let number = core::next_number(state);
    let tail = id_tail();
    let id = format!("m-{number:03}-{}", &tail[tail.len() - 6..]);
    let title = core::title_from_goal(goal);
    let words: Vec<&str> = title.split_whitespace().collect();
    let mission = Mission {
        id: id.clone(),
        number,
        short_name: words[words.len().saturating_sub(2)..]
            .join(" ")
            .to_uppercase(),
        goal: goal.into(),
        mode: MissionMode::Split,
        repo_id: repository.id.clone(),
        base_branch: repository.default_branch.clone(),
        branch: core::unique_branch(
            state,
            &repository.id,
            &format!("astra/{}", core::slugify(&title, 32)),
        ),
        title,
        status: MissionStatus::Draft,
        approval_policy: ApprovalPolicy::Owner,
        owner_id: state.me.clone(),
        node_id: Some(computer_id.into()),
        stats: None,
        created_at: now_rfc3339(),
        archived_at: None,
        topology: None,
        decision: Some(Decision::pending(DecisionSource::Rules)),
        spec: None,
        work_mode: WorkMode::Build,
    };
    let membership = Membership {
        id: Membership::id_for(&id, &state.me),
        mission_id: id.clone(),
        person_id: state.me.clone(),
        access: astra_protocol::Access::Owner,
    };
    Some(Action {
        bodies: vec![
            OpBody::Put {
                entity: Entity::Mission(mission),
            },
            OpBody::Put {
                entity: Entity::Membership(membership),
            },
            OpBody::Put {
                entity: message(format!("{id}-goal"), &id, &state.me, None, goal),
            },
            OpBody::Command {
                node: computer_id.into(),
                command: Command::StartMission {
                    mission_id: id.clone(),
                },
            },
        ],
        mission_id: id,
    })
}
