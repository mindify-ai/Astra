//! Viorant adapter against a mock `/run` endpoint (never the live service).

mod common;

use std::sync::Arc;
use std::time::Duration;

use astra_protocol::{Adapter, AgentStatus, Command, CommandPolicy, Role, State};
use astra_runtime::adapters::viorant::ViorantAdapter;
use astra_runtime::adapters::{
    AgentAdapter, AgentContext, AgentControl, AgentEvent, AgentSession, Approver, PermissionRequest,
};
use astra_runtime::process::LogRing;
use astra_runtime::secrets::names::VIORANT_RUN_KEY;
use astra_runtime::{MemorySecrets, Orchestrator, OrchestratorConfig, SecretStore};
use common::{TestHost, agent, result_in, wait_for};
use serde_json::json;
use wiremock::matchers::{body_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const KEY: &str = "vio-test-key-123";

struct No;
#[async_trait::async_trait]
impl Approver for No {
    async fn request(&self, _req: PermissionRequest) -> bool {
        false
    }
}

fn start(endpoint: &str, key: Option<&str>, prompt: &str) -> (AgentSession, LogRing) {
    let secrets = MemorySecrets::new();
    if let Some(k) = key {
        secrets.set(VIORANT_RUN_KEY, k).expect("set key");
    }
    let logs = LogRing::new(10);
    let tmp = std::env::temp_dir();
    let session = ViorantAdapter {
        endpoint: endpoint.to_string(),
    }
    .start(AgentContext {
        mission_agent_id: "ma".into(),
        role: Role::Builder,
        prompt: prompt.into(),
        worktree: tmp,
        command_policy: CommandPolicy::AskMe,
        approver: Arc::new(No),
        secrets: Arc::new(secrets),
        logs: logs.clone(),
    })
    .expect("start");
    (session, logs)
}

async fn next(session: &mut AgentSession) -> AgentEvent {
    tokio::time::timeout(Duration::from_secs(5), session.events.recv())
        .await
        .expect("event in time")
        .expect("channel open")
}

#[tokio::test]
async fn posts_task_with_bearer_and_reads_json_output() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(header("authorization", format!("Bearer {KEY}").as_str()))
        .and(header("content-type", "application/json"))
        .and(body_json(json!({"task": "Fix the build"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"output": "Build fixed."})))
        .expect(1)
        .mount(&server)
        .await;

    // A trailing slash on the endpoint still posts to `/run`.
    let (mut s, logs) = start(&format!("{}/", server.uri()), Some(KEY), "Fix the build");
    assert_eq!(next(&mut s).await, AgentEvent::Text("Build fixed.".into()));
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
    s.control.send(AgentControl::Cancel).expect("cancel");
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
    let lines = logs.lines().join("\n");
    assert!(lines.contains("viorant run"), "{lines}");
    assert!(!lines.contains(KEY));
}

#[tokio::test]
async fn plain_text_body_becomes_text() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .respond_with(ResponseTemplate::new(200).set_body_string("All done"))
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), Some(KEY), "go");
    assert_eq!(next(&mut s).await, AgentEvent::Text("All done".into()));
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
}

#[tokio::test]
async fn http_error_never_shows_the_key() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .respond_with(ResponseTemplate::new(401).set_body_string(format!("bad token {KEY}")))
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), Some(KEY), "go");
    match next(&mut s).await {
        AgentEvent::Error(e) => {
            assert!(e.contains("HTTP 401"), "{e}");
            assert!(!e.contains(KEY), "{e}");
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

#[tokio::test]
async fn missing_key_errors_without_calling() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), None, "go");
    assert_eq!(
        next(&mut s).await,
        AgentEvent::Error("No Viorant run key on this runner node".into())
    );
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

#[tokio::test]
async fn follow_up_message_posts_again() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(body_json(json!({"task": "first"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"result": "one"})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(body_json(json!({"task": "second"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"result": "two"})))
        .expect(1)
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), Some(KEY), "first");
    assert_eq!(next(&mut s).await, AgentEvent::Text("one".into()));
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
    s.control
        .send(AgentControl::Message("second".into()))
        .expect("send");
    assert_eq!(next(&mut s).await, AgentEvent::Text("two".into()));
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
}

#[tokio::test]
async fn messages_during_a_run_are_joined_into_the_next_task() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(body_json(json!({"task": "first"})))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(300))
                .set_body_json(json!({"output": "one"})),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(body_json(json!({"task": "a\n\nb"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"output": "two"})))
        .expect(1)
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), Some(KEY), "first");
    s.control
        .send(AgentControl::Message("a".into()))
        .expect("a");
    s.control
        .send(AgentControl::Message("b".into()))
        .expect("b");
    assert_eq!(next(&mut s).await, AgentEvent::Text("one".into()));
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
    assert_eq!(next(&mut s).await, AgentEvent::Text("two".into()));
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
}

#[tokio::test]
async fn cancel_during_a_run_ends_the_session() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(30))
                .set_body_json(json!({"output": "late"})),
        )
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), Some(KEY), "go");
    tokio::time::sleep(Duration::from_millis(100)).await;
    s.control.send(AgentControl::Cancel).expect("cancel");
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

/// The agent check never starts a run: it needs the key, then any answer from the endpoint's origin.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_check_needs_the_key_and_never_calls_run() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;

    let check = |key: Option<&str>| {
        let server = server.uri();
        let key = key.map(str::to_string);
        async move {
            let tmp = tempfile::tempdir().expect("tmp");
            let mut state = State::new("ws", "p-owner");
            state.insert(agent(
                "a-astra-viorant",
                Adapter::Viorant { endpoint: server },
                CommandPolicy::AskMe,
            ));
            let secrets = MemorySecrets::new();
            if let Some(k) = &key {
                secrets.set(VIORANT_RUN_KEY, k).expect("set");
            }
            let host = TestHost::new(state);
            let orch = Orchestrator::start(
                host.clone(),
                OrchestratorConfig::new(tmp.path(), Arc::new(secrets)),
            );
            let c = host.command(
                &orch,
                "p-owner",
                Command::TestAgent {
                    agent_id: "a-astra-viorant".into(),
                },
            );
            wait_for(&host, "result", |_, ops| result_in(ops, &c)).await;
            let result = host.result_of(&c).expect("result");
            (result, host.state().agents["a-astra-viorant"].status)
        }
    };

    let ((ok, err), status) = check(None).await;
    assert!(!ok);
    assert!(err.expect("err").contains("No Viorant run key"));
    assert_eq!(status, AgentStatus::NotConnected);

    let ((ok, err), status) = check(Some(KEY)).await;
    assert!(ok, "{err:?}");
    assert_eq!(status, AgentStatus::Connected);
}
