//! A mission's thread matches the React client's, case by case (`fixtures/thread-conformance.json`), and a new
//! mission is named the way `createMission` names it.

use astra_client_core::{
    THREAD_LIMIT, Who, mission_thread, next_number, reply_target, slugify, start_options,
    title_from_goal, unique_branch,
};
use astra_protocol::{Entity, Role, Seed, State};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Fixture {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    mission: String,
    me: String,
    patch: serde_json::Map<String, Value>,
    put: Vec<Entity>,
    agents: Vec<String>,
    messages: Vec<String>,
    waiting: Vec<Waiting>,
    results: Vec<String>,
    may_send: bool,
    may_merge: bool,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Waiting {
    id: String,
    role: Role,
    may_decide: bool,
}

fn seed() -> State {
    let seed: Seed =
        serde_json::from_str(include_str!("../../../fixtures/seed.json")).expect("seed");
    State::from_seed(seed)
}

#[test]
fn matches_the_shared_cases() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("../../../fixtures/thread-conformance.json"))
            .expect("fixture");
    assert!(!fixture.cases.is_empty());
    for case in fixture.cases {
        let mut state = seed();
        let mut mission =
            serde_json::to_value(Entity::Mission(state.missions[&case.mission].clone()))
                .expect("json");
        for (key, value) in case.patch {
            mission[key] = value;
        }
        state.insert(serde_json::from_value(mission).expect("a mission"));
        for entity in case.put {
            state.insert(entity);
        }
        let thread = mission_thread(&state, &case.mission, &case.me).expect("the mission");
        let name = &case.name;
        let ids = |ids: Vec<&String>| ids.into_iter().cloned().collect::<Vec<_>>();
        assert_eq!(
            ids(thread.agents.iter().map(|a| &a.id).collect()),
            case.agents,
            "{name}: agents"
        );
        assert_eq!(
            ids(thread.messages.iter().map(|m| &m.id).collect()),
            case.messages,
            "{name}: messages"
        );
        let waiting: Vec<Waiting> = thread
            .waiting
            .iter()
            .map(|a| Waiting {
                id: a.id.clone(),
                role: a.role.expect("an agent on the mission"),
                may_decide: a.may_decide,
            })
            .collect();
        assert_eq!(waiting, case.waiting, "{name}: waiting");
        assert_eq!(
            ids(thread.results.iter().map(|r| &r.id).collect()),
            case.results,
            "{name}: results"
        );
        assert_eq!(thread.may_send, case.may_send, "{name}: may send");
        assert_eq!(thread.may_merge, case.may_merge, "{name}: may merge");
    }
}

#[test]
fn says_who_wrote_and_shows_the_end_of_a_long_thread() {
    let mut state = seed();
    let thread = mission_thread(&state, "m-014", "p-mark").expect("the mission");
    assert_eq!(thread.number, "014");
    assert_eq!(thread.computer.as_deref(), Some("Mark's MacBook Pro"));
    let who: Vec<&Who> = thread.messages.iter().map(|m| &m.who).collect();
    assert_eq!(who[0], &Who::You);
    assert_eq!(
        who[1],
        &Who::Agent {
            role: Role::Planner,
            name: "Claude Code".into()
        }
    );
    assert_eq!(who[3], &Who::Person { name: "Lin".into() });
    let asked = thread.messages[4].approval.as_ref().expect("an approval");
    assert_eq!(asked.id, "ap-0042");
    assert_eq!(mission_thread(&state, "m-none", "p-mark"), None);

    // An agent that left the mission still has its messages.
    state.mission_agents.remove("ma-014-planner");
    let thread = mission_thread(&state, "m-014", "p-mark").expect("the mission");
    assert_eq!(thread.messages[1].who, Who::Astra);

    let first = state.messages["msg-014-1"].clone();
    for n in 0..THREAD_LIMIT + 5 {
        let mut m = first.clone();
        m.id = format!("msg-more-{n:04}");
        m.at = format!("2026-11-22T10:{:02}:{:02}Z", n / 60, n % 60);
        state.messages.insert(m.id.clone(), m);
    }
    let thread = mission_thread(&state, "m-014", "p-mark").expect("the mission");
    assert_eq!(thread.messages.len(), THREAD_LIMIT);
    assert_eq!(thread.earlier, 10);
    assert_eq!(
        thread.messages.last().map(|m| m.id.as_str()),
        Some("msg-more-0204")
    );
}

#[test]
fn names_a_new_mission_like_every_other_client() {
    for (goal, title) in [
        ("Add a greeting file. Keep it short.", "Add a greeting file"),
        ("  Fix the build!\nThen deploy.", "Fix the build"),
        ("Bump v1.2 to v1.3", "Bump v1.2 to v1.3"),
        ("Why does it fail?", "Why does it fail"),
        ("...", "New mission"),
        ("", "New mission"),
    ] {
        assert_eq!(title_from_goal(goal), title, "{goal:?}");
    }
    assert_eq!(title_from_goal(&"é".repeat(200)).chars().count(), 80);
    assert_eq!(slugify("Add a greeting file", 32), "add-a-greeting-file");
    assert_eq!(slugify("  Ünïcode & (symbols)!! ", 32), "n-code-symbols");
    assert_eq!(slugify("a".repeat(31).as_str(), 32), "a".repeat(31));
    assert_eq!(
        slugify(&format!("{} b", "a".repeat(31)), 32),
        "a".repeat(31)
    );
    assert_eq!(slugify("!!!", 32), "mission");

    let state = seed();
    assert_eq!(next_number(&state), 16);
    assert_eq!(next_number(&State::new("ws", "p")), 1);
    assert_eq!(unique_branch(&state, "r-gateway", "astra/new"), "astra/new");
    assert_eq!(
        unique_branch(&state, "r-gateway", "astra/rate-limit"),
        "astra/rate-limit-2"
    );
    assert_eq!(
        unique_branch(&state, "r-other", "astra/rate-limit"),
        "astra/rate-limit"
    );
}

#[test]
fn offers_the_computers_that_have_a_connected_agent() {
    let state = seed();
    let options = start_options(&state, "p-mark");
    assert_eq!(options.repositories.len(), state.repositories.len());
    assert!(
        options
            .repositories
            .windows(2)
            .all(|pair| pair[0].name <= pair[1].name)
    );
    // Four agents are connected, all on Mark's computer; the other runner node has none.
    assert_eq!(options.computers.len(), 1);
    assert_eq!(options.computers[0].id, "n-mark-desktop");
    assert_eq!(options.computers[0].agents, 4);
    assert!(
        start_options(&State::new("ws", "p"), "p")
            .computers
            .is_empty()
    );
}

#[test]
fn a_message_goes_to_everyone_at_work_or_to_whoever_picks_the_work_up() {
    let mut state = seed();
    // The builder is working and the tester is asking.
    assert_eq!(reply_target(&state, "m-014"), None);
    // Everyone is done: the first builder starts again.
    assert_eq!(
        reply_target(&state, "m-015").as_deref(),
        Some("ma-015-builder-a")
    );
    // No builder: the first agent, in the order they work.
    assert_eq!(
        reply_target(&state, "m-013").as_deref(),
        Some("ma-013-writer")
    );
    // An agent taken off the mission is not asked.
    state
        .mission_agents
        .get_mut("ma-015-builder-a")
        .expect("the agent")
        .enabled = false;
    assert_eq!(
        reply_target(&state, "m-015").as_deref(),
        Some("ma-015-builder-b")
    );
    assert_eq!(reply_target(&state, "m-none"), None);
}
