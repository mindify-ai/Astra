//! Viorant adapter against a mock `/run` endpoint (never the live service).

mod common;

use std::sync::Arc;
use std::time::Duration;

use astra_protocol::{Adapter, AgentStatus, Command, CommandPolicy, Role, State};
use astra_runtime::adapters::viorant::{NO_KEY, ViorantAdapter, ViorantHosts};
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

fn try_start(
    endpoint: &str,
    hosts: ViorantHosts,
    key: Option<&str>,
    prompt: &str,
) -> Result<(AgentSession, LogRing), String> {
    try_start_with(endpoint, hosts, key, prompt, None)
}

fn try_start_with(
    endpoint: &str,
    hosts: ViorantHosts,
    key: Option<&str>,
    prompt: &str,
    llm_gateway: Option<Arc<dyn astra_runtime::LlmGateway>>,
) -> Result<(AgentSession, LogRing), String> {
    let secrets = MemorySecrets::new();
    if let Some(k) = key {
        secrets.set(VIORANT_RUN_KEY, k).expect("set key");
    }
    let logs = LogRing::new(10);
    let tmp = std::env::temp_dir();
    let session = ViorantAdapter {
        endpoint: endpoint.to_string(),
        hosts,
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
        mcp_servers: vec![],
        llm_gateway,
        opencode_bin: None,
        data_dir: std::env::temp_dir(),
    })
    .map_err(|e| e.to_string())?;
    Ok((session, logs))
}

/// Starts against the mock server, which is plain-HTTP loopback.
fn start(endpoint: &str, key: Option<&str>, prompt: &str) -> (AgentSession, LogRing) {
    try_start(endpoint, ViorantHosts::AlsoLoopback, key, prompt).expect("start")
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
    assert_eq!(next(&mut s).await, AgentEvent::Error(NO_KEY.into()));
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
            let mut config = OrchestratorConfig::new(tmp.path(), Arc::new(secrets));
            config.viorant_hosts = ViorantHosts::AlsoLoopback;
            let orch = Orchestrator::start(host.clone(), config);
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

/// A mock server that fails the test if anything at all reaches it.
async fn untouchable() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(wiremock::matchers::any())
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"output": "leaked"})))
        .expect(0)
        .mount(&server)
        .await;
    server
}

/// The endpoint is part of the agent entity, which any workspace member can edit: the run key must only ever
/// go to `https://<name>.agents.viorant.io`.
#[tokio::test]
async fn refuses_endpoints_outside_viorant_without_sending_the_key() {
    let server = untouchable().await;
    let uri = server.uri();
    let authority = uri.trim_start_matches("http://");
    for endpoint in [
        // Plain HTTP, even to a reachable server.
        uri.clone(),
        "http://agent-1.agents.viorant.io".to_string(),
        // A foreign host, and lookalikes.
        "https://example.com".to_string(),
        "https://agent-1.agents.viorant.io.evil.com".to_string(),
        "https://evilagents.viorant.io".to_string(),
        "https://agents.viorant.io".to_string(),
        // User info, including the classic `trusted@evil` trick, and a non-default port.
        "https://user:pw@agent-1.agents.viorant.io".to_string(),
        format!("https://agent-1.agents.viorant.io@{authority}"),
        "https://agent-1.agents.viorant.io:8443".to_string(),
    ] {
        let err = try_start(&endpoint, ViorantHosts::Viorant, Some(KEY), "go")
            .err()
            .unwrap_or_else(|| panic!("{endpoint} should be refused"));
        assert!(
            err.contains("Viorant endpoint refused"),
            "{endpoint}: {err}"
        );
        assert!(!err.contains(KEY), "{err}");
    }
    // Even with loopback allowed for tests, user info is refused.
    let with_user = uri.replacen("http://", "http://user:pw@", 1);
    assert!(try_start(&with_user, ViorantHosts::AlsoLoopback, Some(KEY), "go").is_err());
    // `untouchable` verifies on drop that nothing was sent.
}

#[tokio::test]
async fn a_viorant_endpoint_is_accepted() {
    // No key, so the session gets past the endpoint check and stops before any request: tests never call the
    // live service.
    let (mut s, _) = try_start(
        "https://agent-1.agents.viorant.io",
        ViorantHosts::Viorant,
        None,
        "go",
    )
    .expect("a Viorant host is allowed");
    assert_eq!(next(&mut s).await, AgentEvent::Error(NO_KEY.into()));
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

#[tokio::test]
async fn redirects_are_not_followed() {
    let server = MockServer::start().await;
    let elsewhere = untouchable().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .respond_with(
            ResponseTemplate::new(307)
                .insert_header("location", format!("{}/run", elsewhere.uri()).as_str()),
        )
        .mount(&server)
        .await;
    let (mut s, _) = start(&server.uri(), Some(KEY), "go");
    match next(&mut s).await {
        AgentEvent::Error(e) => assert!(e.contains("HTTP 307"), "{e}"),
        other => panic!("unexpected {other:?}"),
    }
}

/// The connection test applies the same allowlist, so an edited endpoint can't make this node fetch an
/// arbitrary URL.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_check_refuses_endpoints_outside_viorant() {
    let server = untouchable().await;
    let tmp = tempfile::tempdir().expect("tmp");
    let mut state = State::new("ws", "p-owner");
    state.insert(agent(
        "a-astra-viorant",
        Adapter::Viorant {
            endpoint: server.uri(),
        },
        CommandPolicy::AskMe,
    ));
    let secrets = MemorySecrets::new();
    secrets.set(VIORANT_RUN_KEY, KEY).expect("set");
    let host = TestHost::new(state);
    // The default config: Viorant hosts only.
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
    let (ok, err) = host.result_of(&c).expect("result");
    assert!(!ok);
    assert!(err.expect("err").contains("Viorant endpoint refused"));
    assert_eq!(
        host.state().agents["a-astra-viorant"].status,
        AgentStatus::NotConnected
    );
}

/// Without a run key, a node signed in to Astra runs the agent Astra hosts through its relay, on Astra credit:
/// a gateway token, never the session, goes with the run, and the agent's own address is never called.
#[tokio::test]
async fn without_a_key_the_relay_runs_the_hosted_agent_on_credit() {
    let agent = untouchable().await;
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .and(header("authorization", "Bearer session-1"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"token": "gw-1", "expiresAt": "2099-01-01T00:00:00Z"})),
        )
        .expect(1)
        .mount(&relay)
        .await;
    let endpoint = format!("{}/", agent.uri());
    Mock::given(method("POST"))
        .and(path("/v1/agents/viorant/run"))
        .and(header("authorization", "Bearer gw-1"))
        .and(body_json(
            json!({"endpoint": endpoint, "task": "Fix the build"}),
        ))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"output": "Fixed on credit."})),
        )
        .expect(1)
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/agents/viorant/run"))
        .and(body_json(json!({"endpoint": endpoint, "task": "Again"})))
        .respond_with(ResponseTemplate::new(402).set_body_json(json!({"error": "usedUp"})))
        .mount(&relay)
        .await;
    let base = relay.uri();
    let gateway: Arc<dyn astra_runtime::LlmGateway> =
        Arc::new(astra_runtime::RelayGateway::new(Arc::new(move || {
            Some((base.clone(), "session-1".into()))
        })));
    let (mut s, logs) = try_start_with(
        &agent.uri(),
        ViorantHosts::AlsoLoopback,
        None,
        "Fix the build",
        Some(gateway),
    )
    .expect("start");
    assert_eq!(
        next(&mut s).await,
        AgentEvent::Text("Fixed on credit.".into())
    );
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
    assert!(logs.lines().iter().any(|l| l.contains("on Astra credit")));
    // The credit runs out: the person is told what to do.
    s.control
        .send(AgentControl::Message("Again".into()))
        .expect("send");
    match next(&mut s).await {
        AgentEvent::Error(e) => assert!(e.contains("credit is used up"), "{e}"),
        other => panic!("unexpected {other:?}"),
    }
}
