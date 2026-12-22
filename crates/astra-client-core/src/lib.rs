//! What Astra's native clients show, worked out from the workspace [`State`].
//!
//! These rules mirror the React client's (`packages/app/src/select.ts` and `missionLine` in
//! `packages/app/src/shell/Sidebar.tsx`); `fixtures/missions-conformance.json` holds the cases both must pass.
//! Results are values and enums, never sentences: each app owns its words.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

use astra_protocol::{Mission, MissionAgentStatus, MissionStatus, Role, State};

/// The colour a status is drawn in. It always goes with words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Idle,
    Working,
    NeedsYou,
    Success,
}

/// How a mission stands: who waits for the person, or its status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MissionLine {
    /// An agent in this role asked for something.
    AgentNeedsYou(Role),
    /// Results are in and one has to be picked.
    PickResult,
    Status(MissionStatus),
}

impl MissionLine {
    pub fn tone(self) -> Tone {
        match self {
            MissionLine::AgentNeedsYou(_) | MissionLine::PickResult => Tone::NeedsYou,
            MissionLine::Status(status) => match status {
                MissionStatus::Draft | MissionStatus::Done => Tone::Idle,
                MissionStatus::Working => Tone::Working,
                MissionStatus::NeedsYou => Tone::NeedsYou,
                MissionStatus::Merged => Tone::Success,
            },
        }
    }
}

/// A mission in a list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissionRow {
    pub id: String,
    /// The number as people read it: `014`.
    pub number: String,
    pub title: String,
    pub line: MissionLine,
    /// The repository's name, when the workspace has more than one.
    pub repository: Option<String>,
}

/// The Missions screen's three lists.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MissionLists {
    /// Unfinished missions, the ones waiting for the person first.
    pub active: Vec<MissionRow>,
    /// Finished or merged.
    pub done: Vec<MissionRow>,
    pub archived: Vec<MissionRow>,
}

fn role_rank(role: Role) -> u8 {
    match role {
        Role::Planner => 0,
        Role::Builder => 1,
        Role::Tester => 2,
        Role::Reviewer => 3,
        Role::Writer => 4,
    }
}

fn status_rank(status: MissionStatus) -> u8 {
    match status {
        MissionStatus::Working => 0,
        MissionStatus::NeedsYou => 1,
        MissionStatus::Draft => 2,
        MissionStatus::Done | MissionStatus::Merged => 3,
    }
}

/// Works out every mission's row in one pass over the agents and results, so a large workspace costs no more
/// than reading it once.
pub fn mission_lists(state: &State) -> MissionLists {
    let mut asking: BTreeMap<&str, (u8, Role)> = BTreeMap::new();
    for agent in state.mission_agents.values() {
        if !agent.enabled || agent.status != MissionAgentStatus::NeedsYou {
            continue;
        }
        let candidate = (role_rank(agent.role), agent.role);
        asking
            .entry(agent.mission_id.as_str())
            .and_modify(|first| {
                if candidate.0 < first.0 {
                    *first = candidate;
                }
            })
            .or_insert(candidate);
    }
    let with_results: BTreeSet<&str> = state
        .results
        .values()
        .map(|r| r.mission_id.as_str())
        .collect();
    let line = |m: &Mission| -> MissionLine {
        if m.status != MissionStatus::Merged
            && let Some((_, role)) = asking.get(m.id.as_str())
        {
            return MissionLine::AgentNeedsYou(*role);
        }
        if m.status == MissionStatus::NeedsYou && with_results.contains(m.id.as_str()) {
            return MissionLine::PickResult;
        }
        MissionLine::Status(m.status)
    };

    let mut missions: Vec<(&Mission, MissionLine)> =
        state.missions.values().map(|m| (m, line(m))).collect();
    missions.sort_by_key(|(m, _)| Reverse(m.number));

    let several = state.repositories.len() > 1;
    let mut lists = MissionLists::default();
    let mut active: Vec<(&Mission, MissionLine)> = Vec::new();
    let row = |(m, line): (&Mission, MissionLine)| MissionRow {
        id: m.id.clone(),
        number: format!("{:03}", m.number),
        title: m.title.clone(),
        line,
        repository: several
            .then(|| state.repositories.get(&m.repo_id).map(|r| r.name.clone()))
            .flatten(),
    };
    for entry in missions {
        let (m, _) = entry;
        if m.archived_at.is_some() {
            lists.archived.push(row(entry));
        } else if matches!(m.status, MissionStatus::Done | MissionStatus::Merged) {
            lists.done.push(row(entry));
        } else {
            active.push(entry);
        }
    }
    active.sort_by_key(|(m, line)| (line.tone() != Tone::NeedsYou, status_rank(m.status)));
    lists.active = active.into_iter().map(row).collect();
    lists
}
