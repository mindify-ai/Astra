//! The Astra agent on OpenCode, against the fake ACP agent standing in for the `opencode` binary: what it is
//! started with, which credentials it gets, and what the agent check says.

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use astra_protocol::*;
use astra_runtime::adapters::opencode::{DEFAULT_MODEL, OpencodeAdapter};
use astra_runtime::adapters::{
    AgentAdapter, AgentContext, AgentControl, AgentEvent, Approver, PermissionRequest,
};
use astra_runtime::gateway::{SIGN_IN, USED_UP};
use astra_runtime::process::LogRing;
use astra_runtime::secrets::names::ANTHROPIC_API_KEY;
use astra_runtime::{
    GatewayAccess, LlmGateway, MemorySecrets, Orchestrator, OrchestratorConfig, SecretStore, git,
};
use common::*;
use serde_json::Value;

const FAKE: &str = env!("CARGO_BIN_EXE_fake-acp-agent");
const GATEWAY_URL: &str = "https://relay.test/v1/llm/anthropic/v1";
const GATEWAY_TOKEN: &str = "gw-token-0123456789";
const OWN_KEY: &str = "sk-ant-own-0123456789";

struct Yes;

#[async_trait::async_trait]
impl Approver for Yes {
    async fn request(&self, _req: PermissionRequest) -> bool {
        true
    }
}

/// Astra credit with fixed answers, counting how often it is asked.
struct FakeGateway {
    access: Result<GatewayAccess, String>,
    check: Result<(), String>,
    asked: AtomicUsize,
}

impl FakeGateway {
    fn new(access: Result<GatewayAccess, String>, check: Result<(), String>) -> Arc<FakeGateway> {
        Arc::new(FakeGateway {
            access,
            check,
            asked: AtomicUsize::new(0),
        })
    }

    fn with_credit() -> Arc<FakeGateway> {
        FakeGateway::new(
            Ok(GatewayAccess {
                base_url: GATEWAY_URL.into(),
                token: GATEWAY_TOKEN.into(),
            }),
            Ok(()),
        )
    }

    fn refusing(sentence: &str) -> Arc<FakeGateway> {
        FakeGateway::new(Err(sentence.into()), Err(sentence.into()))
    }

    fn asked(&self) -> usize {
        self.asked.load(Ordering::SeqCst)
    }
}

#[async_trait::async_trait]
impl LlmGateway for FakeGateway {
    async fn access(&self) -> Result<GatewayAccess, String> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        self.access.clone()
    }
    async fn check(&self) -> Result<(), String> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        self.check.clone()
    }
}

struct Setup {
    tmp: tempfile::TempDir,
    logs: LogRing,
}

impl Setup {
    fn new() -> Setup {
        let tmp = tempfile::tempdir().expect("tmp");
        std::fs::create_dir_all(tmp.path().join("work")).expect("mkdir");
        Setup {
            tmp,
            logs: LogRing::new(500),
        }
    }

    fn data_dir(&self) -> PathBuf {
        self.tmp.path().join("data")
    }

    fn ctx(&self, key: Option<&str>, gateway: Option<Arc<FakeGateway>>) -> AgentContext {
        let secrets = MemorySecrets::new();
        if let Some(key) = key {
            secrets.set(ANTHROPIC_API_KEY, key).expect("set");
        }
        AgentContext {
            mission_agent_id: "ma".into(),
            role: Role::Builder,
            prompt: "Add a greeting".into(),
            worktree: self.tmp.path().join("work"),
            command_policy: CommandPolicy::AskMe,
            approver: Arc::new(Yes),
            secrets: Arc::new(secrets),
            logs: self.logs.clone(),
            mcp_servers: vec![],
            llm_gateway: gateway.map(|g| g as Arc<dyn LlmGateway>),
            opencode_bin: Some(PathBuf::from(FAKE)),
            data_dir: self.data_dir(),
        }
    }

    /// What the fake agent recorded when it was started.
    fn started_with(&self) -> Value {
        let path = self.data_dir().join("opencode/state/fake-acp-agent.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("the agent left no record at {}: {e}", path.display()));
        serde_json::from_str(&text).expect("record is JSON")
    }
}

/// Starts the adapter and runs its first turn. Returns every event up to the end of the session.
async fn run(model: Option<&str>, ctx: AgentContext) -> Result<Vec<AgentEvent>, String> {
    let adapter = OpencodeAdapter {
        model: model.map(str::to_string),
    };
    let mut session = adapter.start(ctx).map_err(|e| e.to_string())?;
    let mut events = vec![];
    let collect = async {
        while let Some(event) = session.events.recv().await {
            let (done, exited) = (event == AgentEvent::TurnDone, event == AgentEvent::Exited);
            events.push(event);
            if done {
                let _ = session.control.send(AgentControl::Cancel);
            }
            if exited {
                break;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(30), collect)
        .await
        .map_err(|_| "the session did not end".to_string())?;
    Ok(events)
}

fn same_dir(recorded: &Value, expected: &Path) {
    let recorded = PathBuf::from(recorded.as_str().expect("a path"));
    assert!(recorded.is_absolute(), "{}", recorded.display());
    assert!(recorded.is_dir(), "{}", recorded.display());
    assert_eq!(
        recorded.canonicalize().expect("recorded"),
        expected.canonicalize().expect("expected")
    );
}

/// What holds for every start, whatever pays for the model.
fn assert_setup(setup: &Setup, started: &Value) {
    assert_eq!(started["args"], serde_json::json!(["acp"]));
    let env = &started["env"];
    assert_eq!(env["OPENCODE_DISABLE_PROJECT_CONFIG"], "1");
    assert_eq!(env["OPENCODE_DISABLE_AUTOUPDATE"], "1");
    same_dir(
        &env["XDG_DATA_HOME"],
        &setup.data_dir().join("opencode/data"),
    );
    same_dir(
        &env["XDG_STATE_HOME"],
        &setup.data_dir().join("opencode/state"),
    );
    let config = &started["config"];
    assert_eq!(config["update"], "disable");
    assert_eq!(config["policies"][0]["effect"], "deny");
    assert_eq!(config["policies"][0]["resource"], "*");
    assert_eq!(config["policies"][1]["effect"], "allow");
    assert_eq!(config["policies"][1]["resource"], "anthropic");
}

fn assert_never_logged(setup: &Setup, secret: &str) {
    let lines = setup.logs.lines();
    assert!(!lines.is_empty());
    for line in &lines {
        assert!(!line.contains(secret), "a secret was logged: {line}");
        assert!(!line.contains("OPENCODE_CONFIG_CONTENT"), "{line}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn astra_credit_reaches_the_agent_as_a_gateway_and_a_token() {
    let setup = Setup::new();
    let gateway = FakeGateway::with_credit();
    let events = run(None, setup.ctx(None, Some(gateway.clone())))
        .await
        .expect("run");
    assert!(events.contains(&AgentEvent::TurnDone), "{events:?}");
    assert_eq!(events.last(), Some(&AgentEvent::Exited));
    // The fake agent did its turn through the bridged session.
    assert!(setup.tmp.path().join("work/hello.txt").exists());
    assert_eq!(gateway.asked(), 1);

    let started = setup.started_with();
    assert_setup(&setup, &started);
    let config = &started["config"];
    assert_eq!(config["model"], format!("anthropic/{DEFAULT_MODEL}"));
    let settings = &config["providers"]["anthropic"]["settings"];
    assert_eq!(settings["baseURL"], GATEWAY_URL);
    assert_eq!(settings["apiKey"], GATEWAY_TOKEN);

    assert_eq!(setup.logs.lines()[0], "Astra agent on Astra credit");
    assert_never_logged(&setup, GATEWAY_TOKEN);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_own_key_goes_straight_to_anthropic_and_astra_credit_is_not_asked() {
    let setup = Setup::new();
    let gateway = FakeGateway::with_credit();
    let events = run(
        Some("claude-opus-5-5"),
        setup.ctx(Some(OWN_KEY), Some(gateway.clone())),
    )
    .await
    .expect("run");
    assert!(events.contains(&AgentEvent::TurnDone), "{events:?}");
    assert_eq!(gateway.asked(), 0);

    let started = setup.started_with();
    assert_setup(&setup, &started);
    let config = &started["config"];
    assert_eq!(config["model"], "anthropic/claude-opus-5-5");
    let settings = &config["providers"]["anthropic"]["settings"];
    assert_eq!(settings["apiKey"], OWN_KEY);
    assert!(settings.get("baseURL").is_none(), "{settings}");
    assert!(!started.to_string().contains(GATEWAY_TOKEN));

    assert_eq!(setup.logs.lines()[0], "Astra agent on your Anthropic key");
    assert_never_logged(&setup, OWN_KEY);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusal_from_astra_credit_is_the_agents_error_and_nothing_starts() {
    let setup = Setup::new();
    let events = run(None, setup.ctx(None, Some(FakeGateway::refusing(USED_UP))))
        .await
        .expect("a session, which then fails");
    assert_eq!(
        events,
        vec![AgentEvent::Error(USED_UP.into()), AgentEvent::Exited]
    );
    assert!(!setup.data_dir().join("opencode").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_a_key_or_astra_credit_it_asks_to_sign_in() {
    let setup = Setup::new();
    let e = run(None, setup.ctx(None, None)).await.unwrap_err();
    assert_eq!(e, SIGN_IN);
    // A key of only spaces is no key.
    let e = run(None, setup.ctx(Some("  "), None)).await.unwrap_err();
    assert_eq!(e, SIGN_IN);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancel_while_the_relay_is_asked_ends_the_session() {
    /// Never answers.
    struct Stuck;
    #[async_trait::async_trait]
    impl LlmGateway for Stuck {
        async fn access(&self) -> Result<GatewayAccess, String> {
            std::future::pending().await
        }
        async fn check(&self) -> Result<(), String> {
            Ok(())
        }
    }
    let setup = Setup::new();
    let mut ctx = setup.ctx(None, None);
    ctx.llm_gateway = Some(Arc::new(Stuck));
    let mut session = OpencodeAdapter { model: None }.start(ctx).expect("start");
    session
        .control
        .send(AgentControl::Cancel)
        .expect("the session is open");
    let event = tokio::time::timeout(Duration::from_secs(10), session.events.recv())
        .await
        .expect("an event");
    assert_eq!(event, Some(AgentEvent::Exited));
    assert!(!setup.data_dir().join("opencode").exists());
}

/// Runs only in the copy of this test program that the next test starts with `ASTRA_TOKEN` set.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_with_a_relay_session_in_its_environment() {
    if std::env::var("ASTRA_OPENCODE_TEST_CHILD").is_err() {
        return;
    }
    assert_eq!(
        std::env::var("ASTRA_TOKEN").as_deref(),
        Ok("parent-session")
    );
    let setup = Setup::new();
    let events = run(None, setup.ctx(None, Some(FakeGateway::with_credit())))
        .await
        .expect("run");
    assert!(events.contains(&AgentEvent::TurnDone), "{events:?}");
    let started = setup.started_with();
    assert_eq!(started["env"]["ASTRA_TOKEN"], Value::Null);
    assert!(!started.to_string().contains("parent-session"));
    println!("the agent saw no relay session");
}

/// The node's own relay session (`ASTRA_TOKEN`, as `astrad` takes it) must not reach the agent. A test cannot
/// set its own environment, so this one runs the test above in a child that has it.
#[test]
fn the_relay_session_in_the_nodes_environment_never_reaches_the_agent() {
    let out = std::process::Command::new(std::env::current_exe().expect("this test program"))
        .args([
            "--exact",
            "child_with_a_relay_session_in_its_environment",
            "--nocapture",
        ])
        .env("ASTRA_TOKEN", "parent-session")
        .env("ASTRA_OPENCODE_TEST_CHILD", "1")
        .output()
        .expect("run the child");
    let (stdout, stderr) = (
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    assert!(out.status.success(), "{stdout}\n{stderr}");
    assert!(
        stdout.contains("the agent saw no relay session"),
        "{stdout}\n{stderr}"
    );
}

// ------------------------------------------------------------------------------------ through the orchestrator

fn opencode_agent() -> Entity {
    agent(
        "a-astra-code",
        Adapter::Opencode { model: None },
        CommandPolicy::AskMe,
    )
}

/// The agent check's result and the status it leaves, for a node set up this way.
async fn check(
    bin: Option<&str>,
    key: Option<&str>,
    gateway: Option<Arc<FakeGateway>>,
) -> ((bool, Option<String>), AgentStatus) {
    let tmp = tempfile::tempdir().expect("tmp");
    let mut state = State::new("ws", "p-owner");
    let mut entity = opencode_agent();
    if let Entity::Agent(a) = &mut entity {
        a.status = AgentStatus::NotConnected;
        a.node_id = None;
    }
    state.insert(entity);
    let secrets = MemorySecrets::new();
    if let Some(key) = key {
        secrets.set(ANTHROPIC_API_KEY, key).expect("set");
    }
    let host = TestHost::new(state);
    let mut config = OrchestratorConfig::new(tmp.path(), Arc::new(secrets));
    config.opencode_bin = bin.map(PathBuf::from);
    config.llm_gateway = gateway.map(|g| g as Arc<dyn LlmGateway>);
    let orch = Orchestrator::start(host.clone(), config);
    let c = host.command(
        &orch,
        "p-owner",
        Command::ConnectAgent {
            agent_id: "a-astra-code".into(),
        },
    );
    wait_for(&host, "result", |_, ops| result_in(ops, &c)).await;
    let result = host.result_of(&c).expect("result");
    (result, host.state().agents["a-astra-code"].status)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_agent_check_needs_a_key_or_astra_credit() {
    // Neither.
    let (result, status) = check(Some(FAKE), None, None).await;
    assert_eq!(result, (false, Some(SIGN_IN.to_string())));
    assert_eq!(status, AgentStatus::NotConnected);

    // Astra credit that says no: its sentence, word for word.
    let gateway = FakeGateway::refusing(USED_UP);
    let (result, status) = check(Some(FAKE), None, Some(gateway.clone())).await;
    assert_eq!(result, (false, Some(USED_UP.to_string())));
    assert_eq!(status, AgentStatus::NotConnected);
    assert_eq!(gateway.asked(), 1);

    // Astra credit.
    let (result, status) = check(Some(FAKE), None, Some(FakeGateway::with_credit())).await;
    assert_eq!(result, (true, None));
    assert_eq!(status, AgentStatus::Connected);

    // An own key is enough, and Astra credit is not asked.
    let gateway = FakeGateway::refusing(USED_UP);
    let (result, status) = check(Some(FAKE), Some(OWN_KEY), Some(gateway.clone())).await;
    assert_eq!(result, (true, None));
    assert_eq!(status, AgentStatus::Connected);
    assert_eq!(gateway.asked(), 0);
    let (result, _) = check(Some(FAKE), Some(OWN_KEY), None).await;
    assert_eq!(result, (true, None));
}

/// A mission on the Astra agent runs like one on any ACP agent, and the workspace's MCP servers go to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_mission_runs_on_the_astra_agent() {
    let tmp = tempfile::tempdir().expect("tmp");
    let repo_path = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_path).expect("mkdir");
    git::init_repo(&repo_path, "main", &[("README.md", "# app\n")]).expect("init");

    let mut state = State::new("ws", "p-owner");
    for e in [
        person("p-owner"),
        repo(&repo_path),
        opencode_agent(),
        Entity::McpServer(McpServer {
            id: "mcp-docs".into(),
            name: "docs".into(),
            transport: McpTransport::Stdio {
                command: "sh".into(),
                args: vec!["-c".into(), "exit 0".into()],
                env: vec![],
            },
            enabled: true,
        }),
        mission("m-1", MissionMode::Split, "astra/greeting"),
        mission_agent("ma-1", "m-1", "a-astra-code", Role::Builder),
        membership("m-1", "p-owner", Access::Owner),
    ] {
        state.insert(e);
    }
    let host = TestHost::new(state);
    let data = tmp.path().join("data");
    let mut config = OrchestratorConfig::new(&data, Arc::new(MemorySecrets::new()));
    config.opencode_bin = Some(PathBuf::from(FAKE));
    let gateway = FakeGateway::with_credit();
    config.llm_gateway = Some(gateway.clone());
    let orch = Orchestrator::start(host.clone(), config);

    let start = host.command(
        &orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    );
    // The fake agent asks to run a command once it has written its file: the whole ACP flow is under way.
    let approval_id = wait_for(&host, "approval", |s, _| {
        s.approvals
            .values()
            .find(|a| a.state == ApprovalState::Pending)
            .map(|a| a.id.clone())
    })
    .await;
    assert_eq!(host.result_of(&start), Some((true, None)));
    assert_eq!(gateway.asked(), 1);
    let started: Value = serde_json::from_str(
        &std::fs::read_to_string(data.join("opencode/state/fake-acp-agent.json")).expect("record"),
    )
    .expect("json");
    assert_eq!(
        started["config"]["providers"]["anthropic"]["settings"]["apiKey"],
        GATEWAY_TOKEN
    );
    let session: Value = serde_json::from_str(
        &std::fs::read_to_string(data.join("opencode/state/fake-acp-session.json"))
            .expect("session"),
    )
    .expect("json");
    let names: Vec<&str> = session["mcpServers"]
        .as_array()
        .expect("mcpServers")
        .iter()
        .filter_map(|s| s["name"].as_str())
        .collect();
    assert!(names.contains(&"docs"), "{names:?}");
    host.command(&orch, "p-owner", Command::Approve { approval_id });
    wait_for(&host, "the agent to finish", |s, _| {
        (s.mission_agents["ma-1"].status == MissionAgentStatus::Done).then_some(())
    })
    .await;
    // Nothing the node wrote into the op log holds the token.
    for op in host.ops() {
        let json = serde_json::to_string(&op).expect("op");
        assert!(!json.contains(GATEWAY_TOKEN), "{json}");
    }
}
