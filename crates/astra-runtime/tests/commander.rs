//! Mission Control: a `sendMessage` to the reserved mission `mission-control` is answered by the built-in Astra Agent
//! from a briefing on every mission, and touches no mission.

mod common;

use std::sync::Arc;

use astra_protocol::*;
use astra_runtime::adapters::astra_agent::AstraAgentConfig;
use astra_runtime::secrets::names;
use astra_runtime::{MemorySecrets, Orchestrator, OrchestratorConfig, SecretStore};
use common::*;
use serde_json::{Value, json};
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// Two missions: 1 is working and waits for an approval, 2 is merged. The node belongs to `p-owner`.
fn state() -> State {
    let mut s = State::new("ws", "p-owner");
    let Entity::Mission(second) = mission("m-2", MissionMode::Split, "astra/second") else {
        unreachable!()
    };
    for e in [
        person("p-owner"),
        person("p-other"),
        repo(std::path::Path::new("/nowhere")),
        // The team runs on another vendor; the commander never does.
        agent(
            "a-codex",
            Adapter::Command {
                command: "codex-that-is-not-there".into(),
                args: vec![],
            },
            CommandPolicy::Auto,
        ),
        mission("m-1", MissionMode::Split, "astra/greeting"),
        mission_agent("ma-1", "m-1", "a-codex", Role::Builder),
        Entity::Mission(Mission {
            number: 2,
            title: "Cache pricing".into(),
            status: MissionStatus::Merged,
            ..second
        }),
        Entity::Approval(Approval {
            id: "ap-1".into(),
            mission_id: "m-1".into(),
            mission_agent_id: "ma-1".into(),
            prompt: "Run the migration?".into(),
            command: Some("pnpm db:migrate".into()),
            state: ApprovalState::Pending,
            decided_by: None,
            decided_at: None,
        }),
        Entity::Node(RunnerNode {
            id: NODE.into(),
            name: "laptop".into(),
            owner_id: "p-owner".into(),
            platform: "linux".into(),
            started_at: "2026-11-21T09:00:00Z".into(),
        }),
    ] {
        s.insert(e);
    }
    s
}

fn start(host: Arc<TestHost>, vendor: Option<&MockServer>) -> (Orchestrator, tempfile::TempDir) {
    let tmp = tempfile::tempdir().expect("tempdir");
    let secrets = MemorySecrets::new();
    let mut config = OrchestratorConfig::new(tmp.path(), Arc::new(MemorySecrets::new()));
    config.astra_agent = AstraAgentConfig::default();
    if let Some(v) = vendor {
        let _ = secrets.set(names::ANTHROPIC_API_KEY, "sk-test");
        config.astra_agent.anthropic_base = v.uri();
        config.secrets = Arc::new(secrets);
    }
    (Orchestrator::start(host, config), tmp)
}

fn ask(question: &str, about: Option<&str>, side: Option<&str>) -> Command {
    Command::SendMessage {
        mission_id: MISSION_CONTROL.into(),
        to: about.map(str::to_string),
        body: question.into(),
        side: side.map(str::to_string),
    }
}

/// The commander's answers in `side`.
fn answers(s: &State, side: &str) -> Vec<Message> {
    s.messages
        .values()
        .filter(|m| m.mission_id == MISSION_CONTROL && m.side.as_deref() == Some(side))
        .cloned()
        .collect()
}

#[tokio::test]
async fn the_commander_answers_from_a_briefing_and_changes_no_mission() {
    let vendor = MockServer::start().await;
    let sse = [
        json!({"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"x","stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"#001 waits for you."}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":4}}),
        json!({"type":"message_stop"}),
    ]
    .iter()
    .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().expect("type")))
    .collect::<String>();
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .and(header("x-api-key", "sk-test"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(sse, "text/event-stream"))
        .expect(1)
        .mount(&vendor)
        .await;

    let host = TestHost::new(state());
    let (orch, _tmp) = start(host.clone(), Some(&vendor));
    let op = host.command(
        &orch,
        "p-owner",
        ask("What needs me?", Some("m-1"), Some("side-1")),
    );
    let answer = wait_for(&host, "the answer", |s, _| {
        answers(s, "side-1").into_iter().next()
    })
    .await;
    assert_eq!(answer.body, "#001 waits for you.");
    assert_eq!(
        answer.author,
        Author::Agent {
            mission_agent_id: COMMANDER.into()
        }
    );
    // It says what paid for the answer.
    assert_eq!(answer.log[0].verb, "using");
    assert!(answer.log[0].target.starts_with("your Anthropic key"));
    wait_for(&host, "the result", |_, ops| result_in(ops, &op)).await;
    assert_eq!(host.result_of(&op), Some((true, None)));

    // The model was given every mission, and no tool.
    let sent: Value = vendor.received_requests().await.expect("requests")[0]
        .body_json()
        .expect("json");
    assert!(sent.get("tools").is_none_or(|t| t == &json!([])));
    let prompt = sent["messages"].to_string();
    for expected in [
        "#001 Add a greeting",
        "waiting on a person: Run the migration?",
        "pnpm db:migrate",
        "#002 Cache pricing",
        "has mission #001 selected",
        "What needs me?",
    ] {
        assert!(prompt.contains(expected), "{expected} in {prompt}");
    }

    // Nothing but the answer and the command's result was written.
    let written = host
        .ops()
        .into_iter()
        .filter(|o| o.actor == NODE)
        .filter(|o| !matches!(o.body, OpBody::CommandResult { .. }))
        .count();
    assert_eq!(written, 1);
}

#[tokio::test]
async fn it_says_why_when_astra_agent_has_nothing_to_run_on() {
    let host = TestHost::new(state());
    let (orch, _tmp) = start(host.clone(), None);
    host.command(&orch, "p-owner", ask("Status?", None, Some("side-1")));
    let answer = wait_for(&host, "the answer", |s, _| {
        answers(s, "side-1").into_iter().next()
    })
    .await;
    assert!(answer.body.starts_with("I can't answer right now: "));
}

#[tokio::test]
async fn only_the_computers_owner_may_ask_and_a_question_needs_a_conversation() {
    let host = TestHost::new(state());
    let (orch, _tmp) = start(host.clone(), None);
    let other = host.command(&orch, "p-other", ask("Status?", None, Some("side-1")));
    let loose = host.command(&orch, "p-owner", ask("Status?", None, None));
    let empty = host.command(&orch, "p-owner", ask("  ", None, Some("side-1")));
    for (op, reason) in [
        (other, "answers only p-owner"),
        (loose, "needs a conversation"),
        (empty, "the question is empty"),
    ] {
        let (ok, error) = wait_for(&host, reason, |_, ops| result_in(ops, &op)).await;
        assert!(!ok);
        assert!(error.expect("an error").contains(reason));
    }
    assert!(answers(&host.state(), "side-1").is_empty());
}
