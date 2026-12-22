//! The mission lists match the React client's, case by case (`fixtures/missions-conformance.json`).

use astra_client_core::{MissionLine, MissionRow, Tone, mission_lists};
use astra_protocol::{Entity, MissionStatus, Role, Seed, State};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Fixture {
    base: Value,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    missions: Vec<Value>,
    agents: Vec<Value>,
    results: Vec<Value>,
    active: Vec<Row>,
    done: Vec<Row>,
    archived: Vec<Row>,
}

#[derive(Debug, PartialEq, Deserialize)]
struct Row {
    id: String,
    number: String,
    line: String,
    tone: String,
}

fn role(role: Role) -> &'static str {
    match role {
        Role::Planner => "planner",
        Role::Builder => "builder",
        Role::Tester => "tester",
        Role::Reviewer => "reviewer",
        Role::Writer => "writer",
    }
}

fn named(row: &MissionRow) -> Row {
    let line = match row.line {
        MissionLine::AgentNeedsYou(r) => format!("{}NeedsYou", role(r)),
        MissionLine::PickResult => "pickResult".into(),
        MissionLine::Status(s) => match s {
            MissionStatus::Draft => "draft",
            MissionStatus::Working => "working",
            MissionStatus::NeedsYou => "needsYou",
            MissionStatus::Done => "done",
            MissionStatus::Merged => "merged",
        }
        .into(),
    };
    let tone = match row.line.tone() {
        Tone::Idle => "idle",
        Tone::Working => "working",
        Tone::NeedsYou => "needsYou",
        Tone::Success => "success",
    };
    Row {
        id: row.id.clone(),
        number: row.number.clone(),
        line,
        tone: tone.into(),
    }
}

fn entity(base: &Value, over: &Value) -> Entity {
    let mut merged = base.clone();
    for (key, value) in over.as_object().expect("an entity") {
        merged[key] = value.clone();
    }
    serde_json::from_value(merged).expect("a valid entity")
}

#[test]
fn matches_the_shared_cases() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("../../../fixtures/missions-conformance.json"))
            .expect("fixture");
    assert!(!fixture.cases.is_empty());
    for case in &fixture.cases {
        let mut state = State::new("ws", "p-1");
        state.insert(entity(
            &fixture.base["repository"],
            &Value::Object(Default::default()),
        ));
        for (kind, entities) in [
            ("mission", &case.missions),
            ("missionAgent", &case.agents),
            ("result", &case.results),
        ] {
            for over in entities {
                state.insert(entity(&fixture.base[kind], over));
            }
        }
        let lists = mission_lists(&state);
        let rows = |rows: &[MissionRow]| rows.iter().map(named).collect::<Vec<_>>();
        assert_eq!(rows(&lists.active), case.active, "{}: active", case.name);
        assert_eq!(rows(&lists.done), case.done, "{}: done", case.name);
        assert_eq!(
            rows(&lists.archived),
            case.archived,
            "{}: archived",
            case.name
        );
    }
}

#[test]
fn names_the_repository_only_when_there_are_several() {
    let seed: Seed =
        serde_json::from_str(include_str!("../../../fixtures/seed.json")).expect("seed");
    let mut state = State::new(&seed.workspace_id, &seed.me);
    for e in seed.entities {
        state.insert(e);
    }
    let lists = mission_lists(&state);
    assert_eq!(
        lists.active.len() + lists.done.len() + lists.archived.len(),
        state.missions.len()
    );
    assert!(lists.active.iter().all(|m| m.repository.is_some()));

    let keep = state.repositories.keys().next().cloned().expect("one");
    state.repositories.retain(|id, _| *id == keep);
    assert!(
        mission_lists(&state)
            .active
            .iter()
            .all(|m| m.repository.is_none())
    );
}
