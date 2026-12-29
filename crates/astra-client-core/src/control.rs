//! Mission Control on a phone: the conversation with the commander, and the home screen's one-line summary of the
//! work. Mirrors `packages/client/src/missionControl.ts` and `packages/app/src/screens/MissionControl.tsx`
//! (`suggestions`, `Opening`); the apps own the words.

use astra_protocol::{Author, State};

use crate::mission_lists;

/// The `missionId` of the messages of Mission Control. It names no mission. Same as `MISSION_CONTROL` in
/// `packages/client/src/missionControl.ts` and `astra_protocol::entities::MISSION_CONTROL`.
pub const MISSION_CONTROL: &str = "mission-control";

/// One message of a commander conversation, oldest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlMessage {
    pub id: String,
    /// True when the person holding the phone wrote it.
    pub mine: bool,
    pub body: String,
    /// Seconds since 1970, or 0 when the message has no readable time.
    pub at: i64,
}

fn by_time(a: &astra_protocol::Message, b: &astra_protocol::Message) -> std::cmp::Ordering {
    (&a.at, &a.id).cmp(&(&b.at, &b.id))
}

fn seconds(at: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(at)
        .map(|t| t.timestamp())
        .unwrap_or(0)
}

/// One conversation with the commander, oldest first. `thread` is the `side` of its messages; null for none yet.
pub fn control_messages(state: &State, me: &str, thread: Option<&str>) -> Vec<ControlMessage> {
    let Some(thread) = thread else { return Vec::new() };
    let mut messages: Vec<&astra_protocol::Message> = state
        .messages
        .values()
        .filter(|m| m.mission_id == MISSION_CONTROL && m.side.as_deref() == Some(thread))
        .collect();
    messages.sort_by(|a, b| by_time(a, b));
    messages
        .into_iter()
        .map(|m| ControlMessage {
            id: m.id.clone(),
            mine: matches!(&m.author, Author::Person { person_id } if person_id == me),
            body: m.body.clone(),
            at: seconds(&m.at),
        })
        .collect()
}

/// The conversation `me` last asked something in; null before their first question.
pub fn latest_control_thread(state: &State, me: &str) -> Option<String> {
    let mut latest: Option<&astra_protocol::Message> = None;
    for m in state.messages.values() {
        if m.mission_id != MISSION_CONTROL
            || !matches!(&m.author, Author::Person { person_id } if person_id == me)
        {
            continue;
        }
        if latest.is_none_or(|l| by_time(l, m) == std::cmp::Ordering::Less) {
            latest = Some(m);
        }
    }
    latest.and_then(|m| m.side.clone())
}

/// The runner node whose commander answers this person: this device's own, else the one of theirs that started
/// last, else any node that announced itself as a runner (its owner is itself). Null when the workspace has none.
/// Mirrors `commanderNode` in `packages/client/src/missionControl.ts`.
pub fn commander_node(state: &State, me: &str, local_node: &str) -> Option<String> {
    if state
        .nodes
        .get(local_node)
        .is_some_and(|n| n.owner_id == me)
    {
        return Some(local_node.to_string());
    }
    let mut mine: Vec<&astra_protocol::RunnerNode> = state
        .nodes
        .values()
        .filter(|n| n.owner_id == me)
        .collect();
    mine.sort_by(|a, b| b.started_at.cmp(&a.started_at).then(a.id.cmp(&b.id)));
    if let Some(first) = mine.first() {
        return Some(first.id.clone());
    }
    state
        .nodes
        .values()
        .find(|n| n.owner_id == n.id)
        .map(|n| n.id.clone())
}

/// How the work stands, in counts, for the home screen's one line. Mirrors the radar's counts in
/// `packages/app/src/control/model.ts` (`radarOf`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HomeSummary {
    pub missions: usize,
    pub needs_you: usize,
    pub working: usize,
}

pub fn home_summary(state: &State) -> HomeSummary {
    let lists = mission_lists(state);
    let needs_you = lists.active.iter().filter(|r| r.line.tone() == crate::Tone::NeedsYou).count();
    let working = lists
        .active
        .iter()
        .filter(|r| r.line == crate::MissionLine::Status(astra_protocol::MissionStatus::Working))
        .count();
    HomeSummary {
        missions: lists.active.len() + lists.done.len(),
        needs_you,
        working,
    }
}

/// What to ask, in one tap: about the chosen mission, else about all of them. Mirrors `suggestions` in
/// `packages/app/src/screens/MissionControl.tsx`; the question is the body of the message, so the phone sends it
/// as it is.
pub fn suggestions(state: &State, about: Option<&str>) -> Vec<String> {
    let Some(about) = about.and_then(|id| state.missions.get(id)) else {
        return vec![
            "What needs me?".into(),
            "What is everyone working on?".into(),
            "What changed last?".into(),
            "What is blocked, and why?".into(),
        ];
    };
    let no = format!("#{:03}", about.number);
    vec![
        format!("Where does {no} stand?"),
        format!("What is left to do on {no}?"),
        format!("What should I check in {no}?"),
    ]
}
