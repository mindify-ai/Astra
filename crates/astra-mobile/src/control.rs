//! Mission Control uses the same reserved conversation as packages/client/src/missionControl.ts.
//! Asking the commander never sends instructions to agents working on a mission.
use crate::actions::Action;
use astra_protocol::{
    Author, COMMANDER, Command, MISSION_CONTROL, Message, OpBody, State, now_rfc3339,
};

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ControlMessage {
    pub id: String,
    pub body: String,
    pub from_me: bool,
}

// Only the owner's computer can spend their credit. A standalone runner may own itself.
fn runner(state: &State) -> Option<&str> {
    let nodes = &state.nodes;
    nodes
        .values()
        .filter(|n| n.owner_id == state.me)
        .max_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| b.id.cmp(&a.id))
        })
        .or_else(|| nodes.values().find(|n| n.owner_id == n.id))
        .map(|n| n.id.as_str())
        .or_else(|| nodes.is_empty().then_some(crate::actions::DEFAULT_NODE))
}

pub(crate) fn available(state: &State) -> bool {
    runner(state).is_some()
}

fn mine(state: &State, m: &Message) -> bool {
    matches!(&m.author, Author::Person {person_id} if person_id == &state.me)
}

fn latest(state: &State) -> Option<&str> {
    state
        .messages
        .values()
        .filter(|m| m.mission_id == MISSION_CONTROL && mine(state, m))
        .max_by_key(|m| (&m.at, &m.id))
        .and_then(|m| m.side.as_deref())
        .filter(|s| !s.is_empty())
}

pub(crate) fn messages(state: &State) -> Vec<ControlMessage> {
    let Some(thread) = latest(state) else {
        return vec![];
    };
    let mut messages: Vec<_> = state
        .messages
        .values()
        .filter(|m| {
            let commander = matches!(
                &m.author,
                Author::Agent { mission_agent_id } if mission_agent_id == COMMANDER
            );
            m.mission_id == MISSION_CONTROL
                && m.side.as_deref() == Some(thread)
                && (mine(state, m) || commander)
        })
        .collect();
    messages.sort_unstable_by_key(|m| (&m.at, &m.id));
    messages
        .into_iter()
        .map(|m| ControlMessage {
            id: m.id.clone(),
            body: m.body.clone(),
            from_me: mine(state, m),
        })
        .collect()
}

pub(crate) fn ask(state: &State, question: &str, new_chat: bool) -> Option<Action> {
    let body = question.trim();
    if body.is_empty() {
        return None;
    }
    let node = runner(state)?.to_owned();
    let thread = if new_chat { None } else { latest(state) };
    let side = Some(
        thread
            .map(str::to_owned)
            .unwrap_or_else(|| format!("side-{}", crate::actions::id_tail())),
    );
    let question = Message {
        id: format!("msg-{}", crate::actions::id_tail()),
        mission_id: MISSION_CONTROL.into(),
        author: Author::Person {
            person_id: state.me.clone(),
        },
        steering: None,
        to: None,
        body: body.into(),
        plan: vec![],
        log: vec![],
        approval_id: None,
        at: now_rfc3339(),
        side: side.clone(),
    };
    Some(Action {
        mission_id: MISSION_CONTROL.into(),
        bodies: vec![
            OpBody::put(question),
            OpBody::Command {
                node,
                command: Command::SendMessage {
                    mission_id: MISSION_CONTROL.into(),
                    to: None,
                    body: body.into(),
                    side,
                },
            },
        ],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use astra_protocol::{Entity, RunnerNode};

    fn node(id: &str, owner: &str, start: &str) -> RunnerNode {
        RunnerNode {
            id: id.into(),
            name: id.into(),
            owner_id: owner.into(),
            started_at: start.into(),
            platform: "linux".into(),
        }
    }

    #[test]
    fn never_spends_another_persons_credit() {
        let mut s = State {
            me: "me".into(),
            ..State::default()
        };
        s.nodes
            .insert("theirs".into(), node("theirs", "other", "3"));
        assert!(ask(&s, "hello", false).is_none());
        s.nodes.insert("old".into(), node("old", "me", "1"));
        s.nodes.insert("mine".into(), node("mine", "me", "2"));
        assert_eq!(runner(&s), Some("mine"));
        assert!(ask(&s, "  ", false).is_none());
    }

    #[test]
    fn questions_and_replies_share_only_our_commander_thread() {
        let mut s = State {
            me: "me".into(),
            ..State::default()
        };
        let action = ask(&s, "  Status? ", false).unwrap();
        let [
            OpBody::Put {
                entity: Entity::Message(question),
            },
            OpBody::Command {
                command:
                    Command::SendMessage {
                        side,
                        mission_id,
                        to: None,
                        body,
                    },
                ..
            },
        ] = action.bodies.as_slice()
        else {
            panic!("wrong ops")
        };
        assert_eq!(mission_id, MISSION_CONTROL);
        assert_eq!(body, "Status?");
        assert!(side.is_some() && side == &question.side);
        let mut first = question.clone();
        first.at = "1".into();
        s.messages.insert(first.id.clone(), first.clone());
        let mut reply = first.clone();
        reply.author = Author::Agent {
            mission_agent_id: COMMANDER.into(),
        };
        reply.at = "2".into();
        reply.id = "answer".into();
        reply.body = "All clear".into();
        s.messages.insert(reply.id.clone(), reply);
        let mut other = first;
        other.author = Author::Person {
            person_id: "other".into(),
        };
        other.side = Some("another".into());
        other.id = "other".into();
        other.at = "3".into();
        s.messages.insert(other.id.clone(), other);
        let shown = messages(&s);
        assert_eq!(shown.len(), 2);
        assert!(shown[0].from_me && !shown[1].from_me);
        assert_eq!(shown[1].body, "All clear");
        for new in [false, true] {
            let next = ask(&s, "Next?", new).unwrap();
            let OpBody::Put {
                entity: Entity::Message(m),
            } = &next.bodies[0]
            else {
                panic!()
            };
            assert_eq!(m.side != *side, new);
        }
    }
}
