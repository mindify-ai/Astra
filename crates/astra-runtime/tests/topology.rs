//! Missions the runner node organises itself: the topology decision, the team it seats, and the five engines.

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use astra_protocol::*;
use astra_runtime::{
    LlmGateway, MemorySecrets, Orchestrator, OrchestratorConfig, git, parse_slices, parse_verdict,
    topology_task_id,
};
use common::*;

/// One command agent that plays every role: it reads its brief and does what the role would.
const AGENT: &str = r#"p=$(cat)
case "$p" in
  *"Several agents raced"*) echo "Pick: A";;
  *"planner of a swarm"*) echo "Here are the slices."; echo "Slice A: write a.txt"; echo "- **Slice B**: write b.txt";;
  *"You are builder A of"*) echo "$p" > brief-a.txt; echo a > "${SLICE_A:-a.txt}"; echo "built a";;
  *"You are builder B of"*) echo b > "${SLICE_B:-b.txt}"; echo "built b";;
  *"reviewer in a review loop"*)
    if [ -f fixed.txt ] && [ -z "$NEVER_PASS" ]; then echo "Looks right."; echo "Verdict: pass";
    else echo "fixed.txt is missing."; echo "Verdict: changes"; fi;;
  *"The reviewer asked for changes"*) echo "$p" > rework.txt; echo ok > fixed.txt; echo "fixed";;
  *"You are the planner"*) echo "1. write hello.txt";;
  *"You are the builder"*) echo "$p" > brief.txt; echo hi > hello.txt; echo "built";;
  *"You are the tester"*) echo tested > tested.txt; echo "tested";;
  *) echo "reviewed";;
esac"#;

fn sh(script: &str) -> Adapter {
    Adapter::Command {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
    }
}

/// A mission with no agents, as a client puts it when Astra organises the team.
fn auto_mission(goal: &str, decision: Decision) -> Entity {
    let Entity::Mission(mut m) = mission("m-1", MissionMode::Split, "astra/auto") else {
        unreachable!("mission() makes a mission")
    };
    m.goal = goal.into();
    m.decision = Some(decision);
    Entity::Mission(m)
}

/// A decision a person made in the composer: the topology is named, the team is still the node's to seat.
fn picked(topology: Topology) -> Decision {
    decision_by_person(
        topology,
        None,
        &DecisionInput::new("Add a greeting file.", None, 1),
        "p-owner",
        "2026-11-21T09:00:00Z",
    )
}

fn setup(tmp: &std::path::Path, script: &str, mission: Entity) -> State {
    let repo_path = tmp.join("repo");
    std::fs::create_dir_all(&repo_path).expect("mkdir");
    git::init_repo(&repo_path, "main", &[("README.md", "# app\n")]).expect("init");
    let mut state = State::new("ws", "p-owner");
    for e in [
        person("p-owner"),
        person("p-watch"),
        repo(&repo_path),
        agent("a-one", sh(script), CommandPolicy::Auto),
        mission,
        membership("m-1", "p-owner", Access::Owner),
        membership("m-1", "p-watch", Access::Watch),
    ] {
        state.insert(e);
    }
    state
}

fn start(host: &TestHost, orch: &Orchestrator) -> Op {
    host.command(
        orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    )
}

/// Waits until the mission has its single result and returns the paths it changed.
async fn changed_files(host: &TestHost) -> Vec<String> {
    wait_for(host, "the result", |s, _| {
        let r = s.results.get("res-m-1")?;
        (s.missions["m-1"].status == MissionStatus::NeedsYou)
            .then(|| r.diff.iter().map(|f| f.path.clone()).collect::<Vec<_>>())
    })
    .await
}

fn roles(s: &State) -> Vec<(String, Role)> {
    let mut team: Vec<(String, Role)> = s
        .mission_agents
        .values()
        .map(|ma| (ma.id.clone(), ma.role))
        .collect();
    team.sort();
    team
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_rules_decide_and_one_connected_agent_runs_the_whole_team() {
    let tmp = tempfile::tempdir().expect("tmp");
    let Entity::Mission(mut m) = auto_mission(
        "Fix the typo in the README title.",
        Decision::pending(DecisionSource::Rules),
    ) else {
        unreachable!()
    };
    m.spec = Some(MissionSpec {
        done_when: vec!["The title reads Astra".into()],
        constraints: vec!["Touch nothing else".into()],
    });
    let host = TestHost::new(setup(tmp.path(), AGENT, Entity::Mission(m)));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));

    let op = start(&host, &orch);
    let files = changed_files(&host).await;
    assert_eq!(host.result_of(&op), Some((true, None)));
    assert!(files.contains(&"hello.txt".to_string()), "{files:?}");

    let s = host.state();
    let mission = &s.missions["m-1"];
    let decision = mission.decision.as_ref().expect("a decision");
    assert_eq!(decision.state, DecisionState::Decided);
    assert_eq!(decision.source, DecisionSource::Rules);
    assert_eq!(decision.topology, Some(Topology::Solo));
    assert_eq!(decision.probabilities.len(), 5);
    assert_eq!(
        decision
            .probabilities
            .iter()
            .map(|o| u32::from(o.p))
            .sum::<u32>(),
        100
    );
    assert_eq!(mission.topology, Some(Topology::Solo));
    assert_eq!(mission.mode, MissionMode::Split);
    // The node seated the team, with the ids a client would have used.
    assert_eq!(roles(&s), vec![("m-1-ma-0".to_string(), Role::Builder)]);
    assert_eq!(s.mission_agents["m-1-ma-0"].agent_id, "a-one");

    // The spec is in the brief the builder got.
    let brief = std::fs::read_to_string(tmp.path().join("data/worktrees/m-1/main/brief.txt"))
        .expect("brief");
    assert!(
        brief.contains("Done when:\n- The title reads Astra"),
        "{brief}"
    );
    assert!(
        brief.contains("Constraints:\n- Touch nothing else"),
        "{brief}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pipeline_runs_its_roles_in_turn_on_one_agent() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mut decision = picked(Topology::Pipeline);
    (decision.size, decision.risk, decision.needs_tests) = (Some(60), Some(60), Some(80));
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission("Add a greeting file.", decision),
    ));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    let files = changed_files(&host).await;
    assert!(files.contains(&"hello.txt".to_string()), "{files:?}");
    assert!(files.contains(&"tested.txt".to_string()), "{files:?}");
    let s = host.state();
    assert_eq!(
        roles(&s).into_iter().map(|(_, r)| r).collect::<Vec<_>>(),
        vec![Role::Planner, Role::Builder, Role::Tester, Role::Reviewer]
    );
    assert!(
        s.mission_agents
            .values()
            .all(|ma| ma.status == MissionAgentStatus::Done && ma.agent_id == "a-one")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_review_loop_sends_the_builder_back_until_the_reviewer_passes() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission("Add a greeting file.", picked(Topology::Loop)),
    ));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    let files = changed_files(&host).await;
    assert!(files.contains(&"hello.txt".to_string()), "{files:?}");
    assert!(files.contains(&"fixed.txt".to_string()), "{files:?}");

    let s = host.state();
    assert_eq!(s.missions["m-1"].topology, Some(Topology::Loop));
    let builder_tasks = s
        .tasks
        .values()
        .filter(|t| t.mission_agent_id.as_deref() == Some("m-1-ma-0"))
        .count();
    assert_eq!(
        builder_tasks, 2,
        "two rounds: build, then address the review"
    );
    assert!(
        s.tasks
            .values()
            .any(|t| t.title == "Round 2: address the review" && t.column == TaskColumn::Done)
    );
    // The builder's second brief carried the review.
    let rework = std::fs::read_to_string(tmp.path().join("data/worktrees/m-1/main/rework.txt"))
        .expect("rework brief");
    assert!(rework.contains("fixed.txt is missing."), "{rework}");
    // Nothing is flagged: the reviewer passed.
    assert!(
        s.tasks
            .values()
            .any(|t| t.column == TaskColumn::NeedsYou && t.note.is_none())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_review_loop_stops_after_three_rounds_and_says_so() {
    let tmp = tempfile::tempdir().expect("tmp");
    let script = format!("NEVER_PASS=1\n{AGENT}");
    let host = TestHost::new(setup(
        tmp.path(),
        &script,
        auto_mission("Add a greeting file.", picked(Topology::Loop)),
    ));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    changed_files(&host).await;
    let s = host.state();
    let rounds = s
        .tasks
        .values()
        .filter(|t| t.mission_agent_id.as_deref() == Some("m-1-ma-0"))
        .count();
    assert_eq!(rounds, 3);
    let ask = s
        .tasks
        .values()
        .find(|t| t.column == TaskColumn::NeedsYou)
        .expect("a review task");
    assert_eq!(
        ask.note.as_deref(),
        Some("The reviewer still asks for changes after 3 rounds")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_swarm_builds_slices_in_parallel_and_merges_them() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission("Add a greeting file.", picked(Topology::Swarm)),
    ));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    let files = changed_files(&host).await;
    assert!(files.contains(&"a.txt".to_string()), "{files:?}");
    assert!(files.contains(&"b.txt".to_string()), "{files:?}");

    let s = host.state();
    assert_eq!(s.missions["m-1"].mode, MissionMode::Split);
    assert_eq!(
        roles(&s).into_iter().map(|(_, r)| r).collect::<Vec<_>>(),
        vec![Role::Planner, Role::Builder, Role::Builder, Role::Reviewer]
    );
    // Builders worked on branches of their own; everyone else on the mission branch.
    assert_eq!(
        s.mission_agents["m-1-ma-1"].branch.as_deref(),
        Some("astra/auto-a")
    );
    assert_eq!(
        s.mission_agents["m-1-ma-2"].branch.as_deref(),
        Some("astra/auto-b")
    );
    assert_eq!(
        s.mission_agents["m-1-ma-3"].branch.as_deref(),
        Some("astra/auto")
    );
    // Each builder was told its slice, read from the planner's lines.
    let brief = std::fs::read_to_string(tmp.path().join("data/worktrees/m-1/A/brief-a.txt"))
        .expect("brief");
    assert!(brief.contains("Your slice is A: write a.txt"), "{brief}");
    assert!(
        s.tasks.values().any(|t| t.title == "Slice B: write b.txt"),
        "{:?}",
        s.tasks.values().map(|t| &t.title).collect::<Vec<_>>()
    );
    // The merged tree is what the reviewer saw: both files are in the mission's worktree.
    let main = tmp.path().join("data/worktrees/m-1/main");
    assert!(main.join("a.txt").exists() && main.join("b.txt").exists());
    assert_eq!(s.results.len(), 1);

    // A slice can't be added once the swarm runs.
    host.client_op(
        "p-owner",
        OpBody::put(mission_agent("ma-late", "m-1", "a-one", Role::Builder)),
    );
    let late = host.command(
        &orch,
        "p-owner",
        Command::AddAgent {
            mission_agent_id: "ma-late".into(),
        },
    );
    let err = wait_for(&host, "the refusal", |_, ops| result_in(ops, &late)).await;
    assert_eq!(
        err,
        (
            false,
            Some("a swarm's slices are fixed once it starts".into())
        )
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_swarm_whose_slices_conflict_stops_and_names_the_slice() {
    let tmp = tempfile::tempdir().expect("tmp");
    let script = format!("SLICE_A=same.txt\nSLICE_B=same.txt\n{AGENT}");
    let host = TestHost::new(setup(
        tmp.path(),
        &script,
        auto_mission("Add a greeting file.", picked(Topology::Swarm)),
    ));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    let body = wait_for(&host, "the conflict", |s, _| {
        s.messages
            .values()
            .find(|m| m.body.starts_with("The mission stopped:"))
            .map(|m| m.body.clone())
    })
    .await;
    assert!(
        body.contains("slice B conflicts with the slices merged before it"),
        "{body}"
    );
    assert!(body.contains("astra/auto-b"), "{body}");
    let s = host.state();
    assert_eq!(s.missions["m-1"].status, MissionStatus::NeedsYou);
    assert!(s.results.is_empty());
    // Slice A is merged; slice B's work is still on its branch.
    let repo = tmp.path().join("repo");
    assert_eq!(
        git::read_file_at(&repo, "astra/auto", "same.txt").expect("read"),
        Some("a\n".into())
    );
    assert_eq!(
        git::read_file_at(&repo, "astra/auto-b", "same.txt").expect("read"),
        Some("b\n".into())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_race_is_seated_and_run_from_a_decision() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission("Add a greeting file.", picked(Topology::Race)),
    ));
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    wait_for(&host, "the pick", |s, _| {
        (s.missions["m-1"].status == MissionStatus::NeedsYou
            && s.results.values().any(|r| r.reviewer_pick))
        .then_some(())
    })
    .await;
    let s = host.state();
    assert_eq!(s.missions["m-1"].mode, MissionMode::Race);
    assert_eq!(s.results.len(), 2);
}

/// A relay whose decision model answers what the test says, and counts how often it was asked.
struct FakeRelay {
    answer: Result<DecisionAnswer, String>,
    asked: AtomicUsize,
}

#[async_trait::async_trait]
impl LlmGateway for FakeRelay {
    async fn decide(&self, input: &DecisionInput) -> Result<DecisionAnswer, String> {
        assert_eq!(
            input.agents, 1,
            "the node says how many agents could take a role"
        );
        self.asked.fetch_add(1, Ordering::SeqCst);
        self.answer.clone()
    }
}

fn with_relay(host: Arc<TestHost>, data: &std::path::Path, relay: Arc<FakeRelay>) -> Orchestrator {
    let mut config = OrchestratorConfig::new(data, Arc::new(MemorySecrets::new()));
    config.llm_gateway = Some(relay);
    Orchestrator::start(host, config)
}

fn unsure() -> DecisionAnswer {
    DecisionAnswer {
        topology: Topology::Pipeline,
        confidence: 41,
        probabilities: vec![
            TopologyOdds {
                topology: Topology::Pipeline,
                p: 41,
            },
            TopologyOdds {
                topology: Topology::Loop,
                p: 38,
            },
            TopologyOdds {
                topology: Topology::Solo,
                p: 12,
            },
            TopologyOdds {
                topology: Topology::Swarm,
                p: 6,
            },
            TopologyOdds {
                topology: Topology::Race,
                p: 3,
            },
        ],
        size: 20,
        risk: 70,
        needs_tests: 30,
        model: Some("decider-1".into()),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unsure_decision_waits_for_a_person_and_set_topology_resumes_it() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission(
            "Add a greeting file.",
            Decision::pending(DecisionSource::Jev),
        ),
    ));
    let relay = Arc::new(FakeRelay {
        answer: Ok(unsure()),
        asked: AtomicUsize::new(0),
    });
    let orch = with_relay(host.clone(), &tmp.path().join("data"), relay.clone());

    let op = start(&host, &orch);
    wait_for(&host, "the command result", |_, ops| result_in(ops, &op)).await;
    assert_eq!(host.result_of(&op), Some((true, None)));
    let s = host.state();
    let mission = &s.missions["m-1"];
    let decision = mission.decision.as_ref().expect("a decision");
    assert_eq!(decision.state, DecisionState::Review);
    assert_eq!(decision.source, DecisionSource::Jev);
    assert_eq!(decision.topology, Some(Topology::Pipeline));
    assert_eq!(decision.confidence, Some(41));
    assert_eq!(decision.decided_at, None);
    assert_eq!(mission.status, MissionStatus::NeedsYou);
    assert_eq!(
        mission.topology, None,
        "nothing runs until a person chooses"
    );
    assert!(s.mission_agents.is_empty());
    let ask = &s.tasks[&topology_task_id("m-1")];
    assert_eq!(ask.column, TaskColumn::NeedsYou);
    assert_eq!(ask.title, "Choose how to run this");

    // Starting again does not skip the choice, and a watcher may not make it.
    let again = start(&host, &orch);
    let refused = wait_for(&host, "the refusal", |_, ops| result_in(ops, &again)).await;
    assert_eq!(
        refused,
        (false, Some("choose how to run this mission first".into()))
    );
    let watcher = host.command(
        &orch,
        "p-watch",
        Command::SetTopology {
            mission_id: "m-1".into(),
            topology: Topology::Loop,
        },
    );
    let refused = wait_for(&host, "the refusal", |_, ops| result_in(ops, &watcher)).await;
    assert_eq!(
        refused,
        (false, Some("p-watch may not steer mission m-1".into()))
    );
    assert_eq!(relay.asked.load(Ordering::SeqCst), 1);

    let pick = host.command(
        &orch,
        "p-owner",
        Command::SetTopology {
            mission_id: "m-1".into(),
            topology: Topology::Loop,
        },
    );
    changed_files(&host).await;
    assert_eq!(host.result_of(&pick), Some((true, None)));
    let s = host.state();
    let mission = &s.missions["m-1"];
    let decision = mission.decision.as_ref().expect("a decision");
    assert_eq!(decision.state, DecisionState::Decided);
    assert_eq!(decision.source, DecisionSource::Person);
    assert_eq!(decision.decided_by.as_deref(), Some("p-owner"));
    assert_eq!(decision.topology, Some(Topology::Loop));
    // What the model said is kept beside the person's choice.
    assert_eq!(decision.probabilities.len(), 5);
    assert_eq!(decision.risk, Some(70));
    assert_eq!(decision.model.as_deref(), Some("decider-1"));
    assert_eq!(mission.topology, Some(Topology::Loop));
    assert_eq!(s.tasks[&topology_task_id("m-1")].column, TaskColumn::Done);
    assert_eq!(
        roles(&s).into_iter().map(|(_, r)| r).collect::<Vec<_>>(),
        vec![Role::Builder, Role::Reviewer]
    );

    // Once decided, the choice is closed.
    let late = host.command(
        &orch,
        "p-owner",
        Command::SetTopology {
            mission_id: "m-1".into(),
            topology: Topology::Solo,
        },
    );
    let refused = wait_for(&host, "the refusal", |_, ops| result_in(ops, &late)).await;
    assert_eq!(
        refused,
        (
            false,
            Some("this mission is not waiting for a topology".into())
        )
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_confident_decision_runs_at_once_and_a_failed_one_falls_back_to_the_rules() {
    // Confident: the model's topology runs, labelled as the model's.
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission(
            "Add a greeting file.",
            Decision::pending(DecisionSource::Jev),
        ),
    ));
    let mut sure = unsure();
    (sure.topology, sure.confidence) = (Topology::Loop, 88);
    let relay = Arc::new(FakeRelay {
        answer: Ok(sure),
        asked: AtomicUsize::new(0),
    });
    let orch = with_relay(host.clone(), &tmp.path().join("data"), relay);
    start(&host, &orch);
    changed_files(&host).await;
    let s = host.state();
    let decision = s.missions["m-1"].decision.as_ref().expect("a decision");
    assert_eq!(
        (decision.state, decision.source, decision.topology),
        (
            DecisionState::Decided,
            DecisionSource::Jev,
            Some(Topology::Loop)
        )
    );
    assert_eq!(decision.confidence, Some(88));
    assert!(decision.decided_at.is_some());

    // The relay can't answer: the rules decide, and the mission says so.
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(
        tmp.path(),
        AGENT,
        auto_mission(
            "Add a greeting file.",
            Decision::pending(DecisionSource::Jev),
        ),
    ));
    let relay = Arc::new(FakeRelay {
        answer: Err("the relay could not be reached".into()),
        asked: AtomicUsize::new(0),
    });
    let orch = with_relay(host.clone(), &tmp.path().join("data"), relay.clone());
    start(&host, &orch);
    changed_files(&host).await;
    assert_eq!(relay.asked.load(Ordering::SeqCst), 1);
    let s = host.state();
    let decision = s.missions["m-1"].decision.as_ref().expect("a decision");
    assert_eq!(decision.state, DecisionState::Decided);
    assert_eq!(decision.source, DecisionSource::Rules);
    assert_eq!(decision.model, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_auto_mission_needs_a_connected_agent_and_a_team_given_by_hand_is_kept() {
    // Nobody to seat.
    let tmp = tempfile::tempdir().expect("tmp");
    let mut state = setup(
        tmp.path(),
        AGENT,
        auto_mission(
            "Add a greeting file.",
            Decision::pending(DecisionSource::Rules),
        ),
    );
    let Entity::Agent(mut off) = agent("a-one", sh(AGENT), CommandPolicy::Auto) else {
        unreachable!()
    };
    off.status = AgentStatus::NotConnected;
    state.insert(Entity::Agent(off));
    let host = TestHost::new(state);
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    let op = start(&host, &orch);
    let (ok, error) = wait_for(&host, "the refusal", |_, ops| result_in(ops, &op)).await;
    assert!(!ok);
    assert!(
        error
            .as_deref()
            .is_some_and(|e| e.starts_with("no agent is connected")),
        "{error:?}"
    );
    assert_eq!(host.state().missions["m-1"].status, MissionStatus::Draft);

    // A team the person set is run as given: the decision only names the shape.
    let tmp = tempfile::tempdir().expect("tmp");
    let mut state = setup(
        tmp.path(),
        AGENT,
        auto_mission("Add a greeting file.", picked(Topology::Loop)),
    );
    state.insert(mission_agent("ma-mine", "m-1", "a-one", Role::Builder));
    let host = TestHost::new(state);
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    start(&host, &orch);
    changed_files(&host).await;
    let s = host.state();
    assert_eq!(roles(&s), vec![("ma-mine".to_string(), Role::Builder)]);
}

#[test]
fn verdicts_and_slices_are_read_from_plain_text() {
    assert_eq!(parse_verdict("Fine.\nVerdict: pass"), Some(true));
    assert_eq!(parse_verdict("**Verdict:** changes"), Some(false));
    assert_eq!(parse_verdict("verdict - Approved"), Some(true));
    assert_eq!(
        parse_verdict("Verdict: changes\n...later...\nVerdict: pass"),
        Some(true),
        "the last verdict counts"
    );
    assert_eq!(parse_verdict("I pass no verdict here"), None);
    assert_eq!(parse_verdict("Looks good to me"), None);

    let labels = vec!["A".to_string(), "B".to_string()];
    let slices = parse_slices(
        "Plan\n1. Slice A: the parser\n- **Slice b** - the tests\nSlice C: nobody\nslice A: again",
        &labels,
    );
    assert_eq!(slices.get("A").map(String::as_str), Some("the parser"));
    assert_eq!(slices.get("B").map(String::as_str), Some("the tests"));
    assert_eq!(slices.len(), 2);
}
