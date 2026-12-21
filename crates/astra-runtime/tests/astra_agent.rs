//! Astra Agent: the built-in harness. It works in the worktree on the person's own Anthropic or OpenAI key, else
//! on their Astra credit through the relay's gateway, else on Astra Cloud, where the runner sends only the task to
//! the relay (mock servers stand in for the vendors and the relay here).

mod common;

use std::sync::Arc;
use std::time::Duration;

use astra_protocol::{
    Adapter, AgentStatus, AstraAgentProvider, Command, CommandPolicy, LogLine, Role, State,
};
use astra_runtime::adapters::astra_agent::{AstraAgentAdapter, AstraAgentConfig};
use astra_runtime::adapters::{
    AgentAdapter, AgentContext, AgentEvent, AgentSession, Approver, PermissionRequest,
};
use astra_runtime::gateway::{AGENT_MEMBERS, AGENT_NO_BACKEND};
use astra_runtime::process::LogRing;
use astra_runtime::secrets::names;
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
    start_with(
        AstraAgentConfig::default(),
        Arc::new(MemorySecrets::new()),
        gateway,
        &std::env::temp_dir(),
        prompt,
    )
}

fn start_with(
    config: AstraAgentConfig,
    secrets: Arc<MemorySecrets>,
    gateway: Option<Arc<dyn LlmGateway>>,
    worktree: &std::path::Path,
    prompt: &str,
) -> AgentSession {
    start_on(
        AstraAgentProvider::Auto,
        None,
        config,
        secrets,
        gateway,
        worktree,
        prompt,
    )
}

#[allow(clippy::too_many_arguments)]
fn start_on(
    provider: AstraAgentProvider,
    model: Option<&str>,
    config: AstraAgentConfig,
    secrets: Arc<MemorySecrets>,
    gateway: Option<Arc<dyn LlmGateway>>,
    worktree: &std::path::Path,
    prompt: &str,
) -> AgentSession {
    AstraAgentAdapter {
        config,
        provider,
        model: model.map(str::to_string),
    }
    .start(AgentContext {
        mission_agent_id: "ma".into(),
        role: Role::Builder,
        prompt: prompt.into(),
        worktree: worktree.to_path_buf(),
        command_policy: CommandPolicy::AskMe,
        approver: Arc::new(No),
        secrets,
        logs: LogRing::new(10),
        mcp_servers: vec![],
        llm_gateway: gateway,
    })
    .expect("start")
}

/// A relay that runs the hosted agent for this person (and gives no credit).
async fn mount_cloud_check(relay: &MockServer) {
    Mock::given(method("GET"))
        .and(path("/v1/agent"))
        .and(header("authorization", "Bearer session-1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"enabled": true})))
        .mount(relay)
        .await;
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
    mount_cloud_check(&relay).await;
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
    mount_cloud_check(&relay).await;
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
async fn with_no_key_and_no_relay_it_says_what_to_set_up() {
    let mut s = start(None, "go");
    assert_eq!(
        next(&mut s).await,
        AgentEvent::Error(AGENT_NO_BACKEND.into())
    );
    assert_eq!(next(&mut s).await, AgentEvent::Exited);
}

#[tokio::test]
async fn a_person_without_membership_is_told_how_to_get_it() {
    let relay = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/agent"))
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
            .and(path("/v1/agent/run"))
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
            Adapter::astra_agent(),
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
        assert_eq!(resolve(adapter), Adapter::astra_agent(), "{endpoint}");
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
    let other = Adapter::astra_agent();
    assert_eq!(resolve(other.clone()), other);
}

// ------------------------------------------------------------------------------------- the local harness

/// One streamed Messages reply that says `text`.
fn text_reply(text: &str) -> String {
    sse(&[
        json!({"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}),
        json!({"type":"message_stop"}),
    ])
}

/// One streamed Messages reply that calls `write_file`.
fn write_reply(path: &str, content: &str) -> String {
    let input = json!({"path": path, "content": content}).to_string();
    sse(&[
        json!({"type":"message_start","message":{"id":"msg_0","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"write_file","input":{}}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":input}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}),
        json!({"type":"message_stop"}),
    ])
}

fn sse(events: &[serde_json::Value]) -> String {
    events
        .iter()
        .map(|e| {
            format!(
                "event: {}\ndata: {e}\n\n",
                e["type"].as_str().expect("type")
            )
        })
        .collect()
}

/// Answers with each body in turn, then the last one again.
struct Replies(Vec<String>, std::sync::atomic::AtomicUsize);
impl wiremock::Respond for Replies {
    fn respond(&self, _: &wiremock::Request) -> ResponseTemplate {
        let i = self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        ResponseTemplate::new(200)
            .insert_header("content-type", "text/event-stream")
            .set_body_string(self.0[i.min(self.0.len() - 1)].clone())
    }
}
fn replies(bodies: Vec<String>) -> Replies {
    Replies(bodies, std::sync::atomic::AtomicUsize::new(0))
}

fn config_for(anthropic: &MockServer, openai: &MockServer) -> AstraAgentConfig {
    AstraAgentConfig {
        anthropic_base: anthropic.uri(),
        openai_base: format!("{}/v1", openai.uri()),
        openai_model: "gpt-test".into(),
    }
}

fn secrets_with(pairs: &[(&str, &str)]) -> Arc<MemorySecrets> {
    let s = Arc::new(MemorySecrets::new());
    for (k, v) in pairs {
        astra_runtime::SecretStore::set(s.as_ref(), k, v).expect("set");
    }
    s
}

/// Events until the turn is done (inclusive).
async fn turn(session: &mut AgentSession) -> Vec<AgentEvent> {
    let mut out = vec![];
    loop {
        let e = next(session).await;
        let done = matches!(
            e,
            AgentEvent::TurnDone | AgentEvent::Error(_) | AgentEvent::Exited
        );
        out.push(e);
        if done {
            return out;
        }
    }
}

fn using(target: &str) -> AgentEvent {
    AgentEvent::Log(LogLine {
        verb: "using".into(),
        target: target.into(),
    })
}

/// With the person's own Anthropic key, Astra Agent edits the worktree itself, and never asks the relay for
/// credit: their key wins.
#[tokio::test]
async fn your_anthropic_key_runs_it_in_the_worktree() {
    let anthropic = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .and(header("x-api-key", "sk-ant-1"))
        .respond_with(replies(vec![
            write_reply("hello.txt", "hi"),
            text_reply("Wrote hello.txt"),
        ]))
        .expect(2)
        .mount(&anthropic)
        .await;
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&relay)
        .await;
    let openai = MockServer::start().await;
    let tree = tempfile::tempdir().expect("tmp");
    let mut s = start_with(
        config_for(&anthropic, &openai),
        secrets_with(&[
            (names::ANTHROPIC_API_KEY, " sk-ant-1 "),
            (names::OPENAI_API_KEY, "sk-oai"),
        ]),
        Some(relay_gateway(&relay.uri())),
        tree.path(),
        "Say hi in a file",
    );
    let events = turn(&mut s).await;
    assert_eq!(events[0], using("your Anthropic key · claude-opus-5-5"));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, AgentEvent::Log(l) if l.target.contains("hello.txt"))),
        "{events:?}"
    );
    assert_eq!(events.last(), Some(&AgentEvent::TurnDone));
    assert_eq!(
        std::fs::read_to_string(tree.path().join("hello.txt")).expect("written"),
        "hi"
    );
}

#[tokio::test]
async fn your_openai_key_runs_it_when_there_is_no_anthropic_key() {
    let openai = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/chat/completions"))
        .and(header("authorization", "Bearer sk-oai"))
        .and(wiremock::matchers::body_partial_json(
            json!({"model": "gpt-test"}),
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(format!(
                    "data: {}\n\ndata: [DONE]\n\n",
                    json!({"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]})
                )),
        )
        .expect(1)
        .mount(&openai)
        .await;
    let anthropic = MockServer::start().await;
    let tree = tempfile::tempdir().expect("tmp");
    let mut s = start_with(
        config_for(&anthropic, &openai),
        secrets_with(&[(names::OPENAI_API_KEY, "sk-oai")]),
        None,
        tree.path(),
        "go",
    );
    assert_eq!(
        turn(&mut s).await,
        vec![
            using("your OpenAI key · gpt-test"),
            AgentEvent::Text("Done".into()),
            AgentEvent::TurnDone
        ]
    );
}

/// With no key of their own, a signed-in person's Astra credit pays: the session holds only a gateway token
/// (a fresh one each turn), never the session, and the hosted agent is not asked.
#[tokio::test]
async fn with_no_key_your_astra_credit_pays() {
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .and(header("authorization", "Bearer session-1"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"token": "gw-1", "expiresAt": "2026-12-22T00:00:00Z"})),
        )
        .expect(2)
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/anthropic/v1/messages"))
        .and(header("x-api-key", "gw-1"))
        .respond_with(replies(vec![text_reply("First"), text_reply("Second")]))
        .expect(2)
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/run"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&relay)
        .await;
    let tree = tempfile::tempdir().expect("tmp");
    let mut s = start_with(
        AstraAgentConfig::default(),
        Arc::new(MemorySecrets::new()),
        Some(relay_gateway(&relay.uri())),
        tree.path(),
        "go",
    );
    assert_eq!(
        turn(&mut s).await,
        vec![
            using("Astra credit · claude-sonnet-5-5"),
            AgentEvent::Text("First".into()),
            AgentEvent::TurnDone
        ]
    );
    s.control
        .send(astra_runtime::adapters::AgentControl::Message(
            "again".into(),
        ))
        .expect("send");
    assert_eq!(
        turn(&mut s).await,
        vec![AgentEvent::Text("Second".into()), AgentEvent::TurnDone]
    );
    for r in relay.received_requests().await.unwrap_or_default() {
        if r.url.path().starts_with("/v1/llm/anthropic") {
            assert!(r.headers.get("authorization").is_none());
            assert!(!format!("{:?}", r.headers).contains("session-1"));
        }
    }
}

/// When the credit is spent, the gateway's own sentence says what to do.
#[tokio::test]
async fn spent_credit_says_what_to_do() {
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "gw-1"})))
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/anthropic/v1/messages"))
        .respond_with(ResponseTemplate::new(402).set_body_json(json!({
            "type": "error",
            "error": {"type": "billing_error", "message": "Astra credit is used up. Add your own Anthropic key in Connect, or become an Astra Member."}
        })))
        .mount(&relay)
        .await;
    let tree = tempfile::tempdir().expect("tmp");
    let mut s = start_with(
        AstraAgentConfig::default(),
        Arc::new(MemorySecrets::new()),
        Some(relay_gateway(&relay.uri())),
        tree.path(),
        "go",
    );
    let events = turn(&mut s).await;
    assert_eq!(
        events.last(),
        Some(&AgentEvent::Error(
            "Astra credit is used up. Add your own Anthropic key in Connect, or become an Astra Member. (HTTP 402)"
                .into()
        ))
    );
}

/// CONNECT and TEST: a saved key must be one its vendor accepts (checked without a model call), and with no key
/// the check asks the relay for credit. Nothing runs and nothing is spent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_check_tries_your_key_then_your_credit() {
    let check = |secrets: Arc<MemorySecrets>, config: AstraAgentConfig, relay: String| async move {
        let tmp = tempfile::tempdir().expect("tmp");
        let mut state = State::new("ws", "p-owner");
        state.insert(agent(
            "a-astra-agent",
            Adapter::astra_agent(),
            CommandPolicy::AskMe,
        ));
        let host = TestHost::new(state);
        let mut c = OrchestratorConfig::new(tmp.path(), secrets);
        c.llm_gateway = Some(relay_gateway(&relay));
        c.astra_agent = config;
        let orch = Orchestrator::start(host.clone(), c);
        let cmd = host.command(
            &orch,
            "p-owner",
            Command::TestAgent {
                agent_id: "a-astra-agent".into(),
            },
        );
        wait_for(&host, "result", |_, ops| result_in(ops, &cmd)).await;
        host.result_of(&cmd).expect("result")
    };
    let anthropic = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/models"))
        .and(header("x-api-key", "sk-good"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": []})))
        .mount(&anthropic)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/models"))
        .respond_with(ResponseTemplate::new(401))
        .mount(&anthropic)
        .await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&anthropic)
        .await;
    let openai = MockServer::start().await;
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "gw-1"})))
        .mount(&relay)
        .await;
    let config = config_for(&anthropic, &openai);

    let (ok, err) = check(
        secrets_with(&[(names::ANTHROPIC_API_KEY, "sk-good")]),
        config.clone(),
        relay.uri(),
    )
    .await;
    assert!(ok, "{err:?}");

    let (ok, err) = check(
        secrets_with(&[(names::ANTHROPIC_API_KEY, "sk-bad")]),
        config.clone(),
        relay.uri(),
    )
    .await;
    assert!(!ok);
    assert!(
        err.as_deref()
            .is_some_and(|e| e.starts_with("Anthropic refused your API key")),
        "{err:?}"
    );

    let (ok, err) = check(Arc::new(MemorySecrets::new()), config, relay.uri()).await;
    assert!(ok, "{err:?}");
}

// ------------------------------------------------------------------------------------- a chosen provider

/// Chosen credit: the credit pays even with a key on this node, on the chosen Claude model.
#[tokio::test]
async fn a_chosen_provider_is_used_even_with_a_key_here() {
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "gw-1"})))
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/anthropic/v1/messages"))
        .and(wiremock::matchers::body_partial_json(
            json!({"model": "claude-haiku-5-5"}),
        ))
        .respond_with(replies(vec![text_reply("Cheap and quick")]))
        .expect(1)
        .mount(&relay)
        .await;
    let tree = tempfile::tempdir().expect("tmp");
    let mut s = start_on(
        AstraAgentProvider::Credit,
        Some("claude-haiku-5-5"),
        AstraAgentConfig::default(),
        secrets_with(&[(names::ANTHROPIC_API_KEY, "sk-ant-1")]),
        Some(relay_gateway(&relay.uri())),
        tree.path(),
        "go",
    );
    assert_eq!(
        turn(&mut s).await,
        vec![
            using("Astra credit · claude-haiku-5-5"),
            AgentEvent::Text("Cheap and quick".into()),
            AgentEvent::TurnDone
        ]
    );
}

/// Chosen Astra Cloud: the hosted agent, though a key is saved here.
#[tokio::test]
async fn chosen_astra_cloud_runs_the_hosted_agent() {
    let relay = MockServer::start().await;
    mount_cloud_check(&relay).await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/run"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"outputs": "Hosted"})))
        .expect(1)
        .mount(&relay)
        .await;
    let mut s = start_on(
        AstraAgentProvider::Cloud,
        None,
        AstraAgentConfig::default(),
        secrets_with(&[(names::OPENAI_API_KEY, "sk-oai")]),
        Some(relay_gateway(&relay.uri())),
        &std::env::temp_dir(),
        "go",
    );
    assert_eq!(
        turn(&mut s).await,
        vec![AgentEvent::Text("Hosted".into()), AgentEvent::TurnDone]
    );
}

/// A chosen provider that can't run says what is missing; it never falls back to another (which might spend
/// credit the person did not mean to).
#[tokio::test]
async fn a_chosen_provider_that_cannot_run_says_what_is_missing() {
    use astra_runtime::adapters::astra_agent::{CREDIT_NOT_OFFERED, NO_OPENAI_KEY};
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({"error": "notConfigured"})))
        .mount(&relay)
        .await;
    for (provider, secrets, sentence) in [
        (
            AstraAgentProvider::Openai,
            secrets_with(&[(names::ANTHROPIC_API_KEY, "sk-ant-1")]),
            NO_OPENAI_KEY,
        ),
        (
            AstraAgentProvider::Credit,
            Arc::new(MemorySecrets::new()),
            CREDIT_NOT_OFFERED,
        ),
    ] {
        let mut s = start_on(
            provider,
            None,
            AstraAgentConfig::default(),
            secrets,
            Some(relay_gateway(&relay.uri())),
            &std::env::temp_dir(),
            "go",
        );
        assert_eq!(next(&mut s).await, AgentEvent::Error(sentence.into()));
    }
}

// ------------------------------------------------------------------------------- Jev: model router, context

/// On Claude with no model chosen, Jev picks the model for every step, on the relay; each step's log says which
/// and how sure Jev was. Without an answer from Jev the default model runs.
#[tokio::test]
async fn jev_routes_each_step_to_a_claude_model() {
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "gw-1"})))
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/model"))
        .and(header("authorization", "Bearer session-1"))
        .and(body_json(json!({"task": "Rename the flag"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"model": "claude-haiku-5-5", "confidence": 91, "decidedBy": "jev-1.14.0"}),
        ))
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/model"))
        .and(body_json(json!({"task": "Redesign the sync protocol"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"model": "claude-opus-5-5", "confidence": 77, "decidedBy": "jev-1.14.0"}),
        ))
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/anthropic/v1/messages"))
        .and(wiremock::matchers::body_partial_json(
            json!({"model": "claude-haiku-5-5"}),
        ))
        .respond_with(replies(vec![text_reply("Renamed")]))
        .expect(1)
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/llm/anthropic/v1/messages"))
        .and(wiremock::matchers::body_partial_json(
            json!({"model": "claude-opus-5-5"}),
        ))
        .respond_with(replies(vec![text_reply("Redesigned")]))
        .expect(1)
        .mount(&relay)
        .await;
    let tree = tempfile::tempdir().expect("tmp");
    let mut s = start_with(
        AstraAgentConfig::default(),
        Arc::new(MemorySecrets::new()),
        Some(relay_gateway(&relay.uri())),
        tree.path(),
        "Rename the flag",
    );
    assert_eq!(
        turn(&mut s).await,
        vec![
            using("Astra credit · claude-haiku-5-5 · Jev 91%"),
            AgentEvent::Text("Renamed".into()),
            AgentEvent::TurnDone
        ]
    );
    s.control
        .send(astra_runtime::adapters::AgentControl::Message(
            "Redesign the sync protocol".into(),
        ))
        .expect("send");
    assert_eq!(
        turn(&mut s).await,
        vec![
            using("Astra credit · claude-opus-5-5 · Jev 77%"),
            AgentEvent::Text("Redesigned".into()),
            AgentEvent::TurnDone
        ]
    );
}

/// Between the thresholds Jev decides when to compact; it is asked again only once the context has grown.
#[tokio::test]
async fn jev_decides_when_to_compact() {
    use astra_llm::{ContextPolicy, ContextState};
    use astra_runtime::adapters::astra_agent::JevContext;
    let relay = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/compact"))
        .and(header("authorization", "Bearer session-1"))
        .and(wiremock::matchers::body_partial_json(
            json!({"task": "Ship it", "contextPercent": 60, "lastStep": "edit a.rs", "steps": 7}),
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"compact": false, "p": 20, "decidedBy": "jev-1.14.0"})),
        )
        .expect(1)
        .mount(&relay)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/agent/compact"))
        .and(wiremock::matchers::body_partial_json(
            json!({"contextPercent": 72}),
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"compact": true, "p": 80, "decidedBy": "jev-1.14.0"})),
        )
        .expect(1)
        .mount(&relay)
        .await;
    let policy = JevContext::new(relay_gateway(&relay.uri()));
    let at = |percent: usize| ContextState {
        tokens: percent * 10,
        window: 1000,
        task: "Ship it".into(),
        last_step: Some("edit a.rs".into()),
        steps: 7,
    };
    assert!(!policy.decide(&at(60)).await);
    // Not asked again until the context has grown ten points.
    assert!(!policy.decide(&at(65)).await);
    assert!(policy.decide(&at(72)).await);
    // Below the soft limit and past the hard one, nobody is asked.
    assert!(!astra_llm::context::should_compact(&policy, &at(40)).await);
    assert!(astra_llm::context::should_compact(&policy, &at(90)).await);
}
