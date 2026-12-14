use std::path::PathBuf;
use std::time::Duration;

use astra_node::{Connectivity, Node, NodeConfig, NodeEvent};
use astra_protocol::*;

fn seed_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/seed.json")
}

#[tokio::test]
async fn seed_snapshot_apply_events_and_reopen() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mut cfg = NodeConfig::new(tmp.path(), "n-desk", "ws-mindify", "p-mark");
    cfg.seed_if_empty = Some(seed_path());
    let node = Node::open(cfg.clone()).await.expect("open");
    let snap = node.snapshot().await.expect("snapshot");
    assert_eq!(snap.cursor, 0);
    assert_eq!(snap.state.missions.len(), 3);
    assert_eq!(snap.state.workspace_id, "ws-mindify");
    assert_eq!(
        node.connectivity(),
        Connectivity {
            online: false,
            relay: RelayStatus::Disabled
        }
    );

    let mut events = node.subscribe();
    let op = node.make_op(
        "p-mark",
        OpBody::patch(
            EntityKind::Mission,
            "m-014",
            [("title", serde_json::json!("Rate limits"))],
        ),
    );
    let fresh = node.apply_ops(vec![op.clone(), op.clone()]).expect("apply");
    assert_eq!(fresh.len(), 1);
    assert!(
        node.apply_ops(vec![op.clone()]).expect("apply").is_empty(),
        "idempotent"
    );
    match events.recv().await.expect("event") {
        NodeEvent::Ops { ops, cursor } => {
            assert_eq!(ops, vec![op.clone()]);
            assert_eq!(cursor, 1);
        }
        other => panic!("unexpected {other:?}"),
    }
    node.set_presence(Some(Presence {
        person_id: "p-mark".into(),
        mission_id: Some("m-014".into()),
        activity: "Reading".into(),
        at: now_rfc3339(),
    }))
    .await
    .expect("presence");
    assert!(
        matches!(events.recv().await.expect("event"), NodeEvent::Presence(presence) if presence.len() == 1)
    );
    assert_eq!(node.snapshot().await.expect("snap").state.presence.len(), 1);
    let payload = serde_json::to_value(node.connectivity()).expect("json");
    assert_eq!(
        payload,
        serde_json::json!({"online":false,"relay":"disabled"})
    );
    node.shutdown();
    drop(node);

    let node = Node::open(cfg).await.expect("reopen");
    let snap = node.snapshot().await.expect("snapshot");
    assert_eq!(snap.cursor, 1);
    assert_eq!(snap.state.missions["m-014"].title, "Rate limits");
    assert_eq!(node.ops_since(0, 10).expect("ops").len(), 1);
    // The clock continues after the stored ops.
    let next = node.make_op(
        "p-mark",
        OpBody::Delete {
            entity_kind: EntityKind::Person,
            id: "p-jo".into(),
        },
    );
    assert!(next.hlc > op.hlc);
}

#[tokio::test]
async fn runtime_executes_commands_addressed_to_this_node() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mut cfg = NodeConfig::new(tmp.path(), "n-desk", "ws", "p-me");
    cfg.runtime = true;
    cfg.name = Some("build-01".into());
    let node = Node::open(cfg).await.expect("open");
    // A runner node announces itself, so clients can pick it as the place an agent runs.
    let me = node
        .with_state(|s| s.nodes.get("n-desk").cloned())
        .expect("announced");
    assert_eq!(me.name, "build-01");
    assert_eq!(me.owner_id, "p-me");
    assert_eq!(me.platform, std::env::consts::OS);
    let agent = Agent {
        id: "a-sh".into(),
        name: "Shell".into(),
        vendor: "ANY CLI".into(),
        category: AgentCategory::Protocol,
        transport: "Reads a prompt, writes text".into(),
        adapter: Some(Adapter::Command {
            command: "sh".into(),
            args: vec![],
        }),
        runs_on: RunsOn::Local,
        node_id: None,
        command_policy: CommandPolicy::AskMe,
        status: AgentStatus::NotConnected,
        requires_network: false,
    };
    let other = node.make_op(
        "p-me",
        OpBody::Command {
            node: "n-elsewhere".into(),
            command: Command::ConnectAgent {
                agent_id: "a-sh".into(),
            },
        },
    );
    let mine = node.make_op(
        "p-me",
        OpBody::Command {
            node: "n-desk".into(),
            command: Command::ConnectAgent {
                agent_id: "a-sh".into(),
            },
        },
    );
    node.apply_ops(vec![
        node.make_op("p-me", OpBody::put(agent)),
        other.clone(),
        mine.clone(),
    ])
    .expect("apply");
    for _ in 0..200 {
        if node.with_state(|s| s.agents["a-sh"].status == AgentStatus::Connected) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let s = node.snapshot().await.expect("snap").state;
    assert_eq!(s.agents["a-sh"].status, AgentStatus::Connected);
    assert_eq!(s.agents["a-sh"].node_id.as_deref(), Some("n-desk"));
    let results: Vec<(String, bool)> = node
        .ops_since(0, 100)
        .expect("ops")
        .into_iter()
        .filter_map(|(_, o)| match o.body {
            OpBody::CommandResult { command_op, ok, .. } => Some((command_op, ok)),
            _ => None,
        })
        .collect();
    assert_eq!(
        results,
        vec![(mine.id.clone(), true)],
        "only the command for this node runs, once"
    );
}

/// Connects the Astra agent on a node set up by `configure`, against a relay that offers Astra credit to the
/// session `session-1`. Returns the agent's status and the command's error.
async fn connect_astra_agent(
    relay: &wiremock::MockServer,
    configure: impl FnOnce(&mut NodeConfig),
) -> (AgentStatus, Option<String>) {
    use wiremock::matchers::{header, method, path};
    wiremock::Mock::given(method("GET"))
        .and(path("/v1/credit"))
        .and(header("authorization", "Bearer session-1"))
        .respond_with(
            wiremock::ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"enabled": true, "balanceMicros": 5_000_000})),
        )
        .mount(relay)
        .await;
    let tmp = tempfile::tempdir().expect("tmp");
    let mut cfg = NodeConfig::new(tmp.path(), "n-desk", "ws", "p-me");
    cfg.runtime = true;
    // Any file that is there stands in for the binary: the check only looks for it.
    cfg.opencode_bin = Some(std::env::current_exe().expect("this test program"));
    configure(&mut cfg);
    // No key from this machine's environment.
    let secrets = std::sync::Arc::new(astra_runtime::MemorySecrets::new());
    let node = Node::open_with_secrets(cfg, secrets).await.expect("open");
    let agent = Agent {
        id: "a-astra-code".into(),
        name: "Astra agent".into(),
        vendor: "MINDIFY AI".into(),
        category: AgentCategory::CodingAgent,
        transport: "Built in · runs on OpenCode".into(),
        adapter: Some(Adapter::Opencode { model: None }),
        runs_on: RunsOn::Local,
        node_id: None,
        command_policy: CommandPolicy::AskMe,
        status: AgentStatus::SettingUp,
        requires_network: true,
    };
    let connect = node.make_op(
        "p-me",
        OpBody::Command {
            node: "n-desk".into(),
            command: Command::ConnectAgent {
                agent_id: "a-astra-code".into(),
            },
        },
    );
    node.apply_ops(vec![
        node.make_op("p-me", OpBody::put(agent)),
        connect.clone(),
    ])
    .expect("apply");
    for _ in 0..500 {
        let result = node
            .ops_since(0, 100)
            .expect("ops")
            .into_iter()
            .find_map(|(_, o)| match o.body {
                OpBody::CommandResult {
                    command_op, error, ..
                } if command_op == connect.id => Some(error),
                _ => None,
            });
        if let Some(error) = result {
            let status = node.with_state(|s| s.agents["a-astra-code"].status);
            return (status, error);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the node never answered connectAgent");
}

#[tokio::test]
async fn astra_credit_comes_from_the_relay_the_node_syncs_with() {
    let relay = wiremock::MockServer::start().await;
    let sync_url = format!("{}/v1/sync", relay.uri().replacen("http://", "ws://", 1));
    let (status, error) = connect_astra_agent(&relay, |cfg| {
        cfg.relay = Some(astra_node::RelayConfig {
            url: sync_url,
            token: "session-1".into(),
        });
    })
    .await;
    assert_eq!((status, error), (AgentStatus::Connected, None));
}

#[tokio::test]
async fn astra_credit_comes_from_the_session_the_node_is_given() {
    let relay = wiremock::MockServer::start().await;
    let base = relay.uri();
    let (status, error) = connect_astra_agent(&relay, |cfg| {
        cfg.llm_session = Some(std::sync::Arc::new(move || {
            Some((base.clone(), "session-1".to_string()))
        }));
    })
    .await;
    assert_eq!((status, error), (AgentStatus::Connected, None));

    // Signed out: the same node config, asked again, has no session.
    let relay = wiremock::MockServer::start().await;
    let (status, error) = connect_astra_agent(&relay, |cfg| {
        cfg.llm_session = Some(std::sync::Arc::new(|| None));
    })
    .await;
    assert_eq!(status, AgentStatus::NotConnected);
    assert_eq!(
        error.as_deref(),
        Some("Sign in to Astra to use your free credit, or add an Anthropic API key.")
    );
}

#[tokio::test]
async fn a_node_without_a_relay_offers_no_astra_credit() {
    let relay = wiremock::MockServer::start().await;
    let (status, error) = connect_astra_agent(&relay, |_| {}).await;
    assert_eq!(status, AgentStatus::NotConnected);
    assert_eq!(
        error.as_deref(),
        Some("Sign in to Astra to use your free credit, or add an Anthropic API key.")
    );
    assert!(
        relay
            .received_requests()
            .await
            .unwrap_or_default()
            .is_empty()
    );
}
