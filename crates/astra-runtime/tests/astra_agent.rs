//! Astra Agent on Astra Cloud: the runner sends only the task to the relay it is signed in to (a mock here).

mod common;

use std::sync::Arc;
use std::time::Duration;

use astra_protocol::{Adapter, AgentStatus, Command, CommandPolicy, LogLine, Role, State};
use astra_runtime::adapters::astra_agent::AstraAgentAdapter;
use astra_runtime::adapters::{
    AgentAdapter, AgentContext, AgentEvent, AgentSession, Approver, PermissionRequest,
};
use astra_runtime::gateway::{AGENT_MEMBERS, AGENT_SIGN_IN};
use astra_runtime::process::LogRing;
use astra_runtime::{LlmGateway, MemorySecrets, Orchestrator, OrchestratorConfig, RelayGateway};
use common::{TestHost, agent, result_in, wait_for};
use serde_json::json;
use wiremock::matchers::{body_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

struct No;
#[async_trait::async_trait]
impl Approver for No {
    async fn request(&self, _req: PermissionRequest) -> bool {
        false
    }
}

fn relay_gateway(base: &str) -> Arc<dyn LlmGateway> {
    let base = base.to_string();
    Arc::new(RelayGateway::new(Arc::new(move || {
        Some((base.clone(), "session-1".into()))
    })))
}

fn start(gateway: Option<Arc<dyn LlmGateway>>, prompt: &str) -> AgentSession {
    AstraAgentAdapter
        .start(AgentContext {
            mission_agent_id: "ma".into(),
            role: Role::Builder,
            prompt: prompt.into(),
            worktree: std::env::temp_dir(),
            command_policy: CommandPolicy::AskMe,
            approver: Arc::new(No),
            secrets: Arc::new(MemorySecrets::new()),
            logs: LogRing::new(10),
            mcp_servers: vec![],
            llm_gateway: gateway,
            opencode_bin: None,
            data_dir: std::env::temp_dir(),
        })
        .expect("start")
}

async fn next(session: &mut AgentSession) -> AgentEvent {
    tokio::time::timeout(Duration::from_secs(5), session.events.recv())
        .await
        .expect("event in time")
        .expect("channel open")
}

#[tokio::test]
async fn a_turn_sends_only_the_task_to_the_relay() {
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/run"))
        .and(header("authorization", "Bearer session-1"))
        .and(body_json(json!({"task": "Benchmark dynamic routing"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"runId": "r-1", "outputs": {"result": "Routing is 12% faster."}}),
        ))
        .expect(1)
        .mount(&relay)
        .await;
    let mut s = start(
        Some(relay_gateway(&relay.uri())),
        "Benchmark dynamic routing",
    );
    assert_eq!(
        next(&mut s).await,
        AgentEvent::Text("Routing is 12% faster.".into())
    );
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
}

/// The hosted agent answers with its run events: the final output is the message, the tool calls are the log.
#[tokio::test]
async fn a_run_event_stream_becomes_an_answer_and_a_log() {
    let relay = MockServer::start().await;
    let events = [
        json!({"kind": "run.started", "ts": 1, "agent_id": "a-1"}),
        json!({"kind": "task.tool_call", "ts": 2, "tool_name": "huggingface-co__hf_fs", "arg_shape": "{}"}),
        json!({"kind": "task.tool_result", "ts": 3, "tool_name": "huggingface-co__hf_fs", "ok": false, "reason": "ToolError"}),
        json!({"kind": "run.completed", "ts": 4, "final_output": "### Plan\n\n1. Ship it", "total_duration_ms": 3}),
    ]
    .map(|e| e.to_string())
    .join("\n");
    Mock::given(method("POST"))
        .and(path("/v1/agent/run"))
        .respond_with(ResponseTemplate::new(200).set_body_string(events))
        .mount(&relay)
        .await;
    let mut s = start(Some(relay_gateway(&relay.uri())), "Plan the SEO work");
    let line = |verb: &str, target: &str| {
        AgentEvent::Log(LogLine {
            verb: verb.into(),
            target: target.into(),
        })
    };
    assert_eq!(next(&mut s).await, line("call", "hf_fs (huggingface-co)"));
    assert_eq!(
        next(&mut s).await,
        line("failed", "hf_fs (huggingface-co): ToolError")
    );
    assert_eq!(
        next(&mut s).await,
        AgentEvent::Text("### Plan\n\n1. Ship it".into())
    );
    assert_eq!(next(&mut s).await, AgentEvent::TurnDone);
}

#[tokio::test]
async fn without_a_relay_it_asks_to_sign_in() {
    let mut s = start(None, "go");
    assert_eq!(next(&mut s).await, AgentEvent::Error(AGENT_SIGN_IN.into()));
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

#[tokio::test]
async fn a_person_without_membership_is_told_how_to_get_it() {
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/run"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({"error": "proRequired"})))
        .mount(&relay)
        .await;
    let mut s = start(Some(relay_gateway(&relay.uri())), "go");
    assert_eq!(next(&mut s).await, AgentEvent::Error(AGENT_MEMBERS.into()));
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

/// The connection check asks the relay and never starts a run.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_check_asks_the_relay_without_running() {
    let check = |status: u16, body: serde_json::Value| async move {
        let relay = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&relay)
            .await;
        Mock::given(method("GET"))
            .and(path("/v1/agent"))
            .and(header("authorization", "Bearer session-1"))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .mount(&relay)
            .await;
        let tmp = tempfile::tempdir().expect("tmp");
        let mut state = State::new("ws", "p-owner");
        state.insert(agent(
            "a-astra-agent",
            Adapter::AstraAgent,
            CommandPolicy::AskMe,
        ));
        let host = TestHost::new(state);
        let mut config = OrchestratorConfig::new(tmp.path(), Arc::new(MemorySecrets::new()));
        config.llm_gateway = Some(relay_gateway(&relay.uri()));
        let orch = Orchestrator::start(host.clone(), config);
        let c = host.command(
            &orch,
            "p-owner",
            Command::TestAgent {
                agent_id: "a-astra-agent".into(),
            },
        );
        wait_for(&host, "result", |_, ops| result_in(ops, &c)).await;
        let result = host.result_of(&c).expect("result");
        (result, host.state().agents["a-astra-agent"].status)
    };

    let ((ok, err), status) = check(200, json!({"enabled": true})).await;
    assert!(ok, "{err:?}");
    assert_eq!(status, AgentStatus::Connected);

    let ((ok, err), status) = check(403, json!({"error": "proRequired"})).await;
    assert!(!ok);
    assert_eq!(err.as_deref(), Some(AGENT_MEMBERS));
    // A failed TEST keeps an agent that was set up, marked offline.
    assert_eq!(status, AgentStatus::Offline);
}

/// A workspace made before Astra Agent moved to Astra Cloud still holds its earlier row: a Viorant adapter at
/// Astra's own agent. The runner has no key for it and needs none: it checks with the relay like Astra Agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_earlier_viorant_row_runs_on_astra_cloud() {
    let relay = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/agent"))
        .and(header("authorization", "Bearer session-1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"enabled": true})))
        .expect(1)
        .mount(&relay)
        .await;
    let tmp = tempfile::tempdir().expect("tmp");
    let mut state = State::new("ws", "p-owner");
    state.insert(agent(
        "a-astra-viorant",
        Adapter::Viorant {
            endpoint: "https://agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io".into(),
        },
        CommandPolicy::AskMe,
    ));
    let host = TestHost::new(state);
    // No Viorant run key on this node.
    let mut config = OrchestratorConfig::new(tmp.path(), Arc::new(MemorySecrets::new()));
    config.llm_gateway = Some(relay_gateway(&relay.uri()));
    let orch = Orchestrator::start(host.clone(), config);
    let c = host.command(
        &orch,
        "p-owner",
        Command::TestAgent {
            agent_id: "a-astra-viorant".into(),
        },
    );
    wait_for(&host, "result", |_, ops| result_in(ops, &c)).await;
    let (ok, err) = host.result_of(&c).expect("result");
    assert!(ok, "{err:?}");
    assert_eq!(
        host.state().agents["a-astra-viorant"].status,
        AgentStatus::Connected
    );
}

#[test]
fn only_astras_own_viorant_agents_move_to_astra_cloud() {
    use astra_runtime::adapters::resolve;
    for endpoint in [
        "https://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io",
        "https://agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io/",
        " https://AGENT-3D956C05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io ",
    ] {
        let adapter = Adapter::Viorant {
            endpoint: endpoint.into(),
        };
        assert_eq!(resolve(adapter), Adapter::AstraAgent, "{endpoint}");
    }
    // Someone's own Viorant agent stays on their runner node, with their key.
    for endpoint in [
        "https://agent-1234.agents.viorant.io",
        "http://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io",
        "https://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io.evil.example",
        "",
    ] {
        let adapter = Adapter::Viorant {
            endpoint: endpoint.into(),
        };
        assert_eq!(resolve(adapter.clone()), adapter, "{endpoint}");
    }
    let other = Adapter::Opencode { model: None };
    assert_eq!(resolve(other.clone()), other);
}
