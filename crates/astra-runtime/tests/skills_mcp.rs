//! The workspace's skills and MCP servers reaching agents: skills in every brief, MCP servers in ACP sessions.

mod common;

use std::sync::Arc;

use astra_protocol::*;
use astra_runtime::{MemorySecrets, Orchestrator, OrchestratorConfig, SecretStore, git, mcp};
use common::*;

fn skill(id: &str, name: &str, instructions: &str, enabled: bool) -> Entity {
    Entity::Skill(Skill {
        id: id.into(),
        name: name.into(),
        description: format!("Use for {}.", name.to_lowercase()),
        instructions: instructions.into(),
        enabled,
    })
}

fn server(id: &str, name: &str, transport: McpTransport, enabled: bool) -> Entity {
    Entity::McpServer(McpServer {
        id: id.into(),
        name: name.into(),
        transport,
        enabled,
    })
}

fn base(tmp: &std::path::Path, adapter: Adapter, extra: Vec<Entity>) -> State {
    let repo_path = tmp.join("repo");
    std::fs::create_dir_all(&repo_path).expect("mkdir");
    git::init_repo(&repo_path, "main", &[("README.md", "# app\n")]).expect("init");
    let mut state = State::new("ws", "p-owner");
    for e in [
        person("p-owner"),
        repo(&repo_path),
        agent("a-1", adapter, CommandPolicy::Auto),
        mission("m-1", MissionMode::Split, "astra/greeting"),
        mission_agent("ma-b", "m-1", "a-1", Role::Builder),
        membership("m-1", "p-owner", Access::Owner),
    ]
    .into_iter()
    .chain(extra)
    {
        state.insert(e);
    }
    state
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enabled_skills_are_in_the_brief_of_any_agent() {
    let tmp = tempfile::tempdir().expect("tmp");
    // A plain command that echoes its brief back, so the brief shows up in the thread.
    let echo = Adapter::Command {
        command: "sh".into(),
        args: vec!["-c".into(), "cat".into()],
    };
    let state = base(
        tmp.path(),
        echo,
        vec![
            skill(
                "sk-1",
                "Commit style",
                "Imperative subject, under 60 characters.",
                true,
            ),
            skill("sk-2", "Retired", "Never follow this.", false),
        ],
    );
    let host = TestHost::new(state);
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    host.command(
        &orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    );
    wait_for(&host, "the mission finishes", |s, _| {
        s.results.get("res-m-1").map(|_| ())
    })
    .await;
    let s = host.state();
    let brief = s
        .messages
        .values()
        .find(|m| m.body.contains("Skills for this workspace"))
        .expect("the brief carries the skills");
    assert!(brief.body.contains(
        "## Commit style\nWhen to use: Use for commit style.\nImperative subject, under 60 characters."
    ));
    assert!(!brief.body.contains("Retired"));
}

/// Starts a mission on the fake ACP agent and returns what its `session/new` carried, and its log lines.
async fn session_of(
    tmp: &std::path::Path,
    agent_args: &[&str],
    servers: Vec<Entity>,
    secrets: MemorySecrets,
) -> (serde_json::Value, Vec<String>) {
    let dump = tmp.join("session.json");
    let mut args = vec![
        "--dump-session".to_string(),
        dump.to_string_lossy().into_owned(),
    ];
    args.extend(agent_args.iter().map(|a| a.to_string()));
    let acp = Adapter::Acp {
        command: env!("CARGO_BIN_EXE_fake-acp-agent").into(),
        args,
    };
    let host = TestHost::new(base(tmp, acp, servers));
    let orch = Orchestrator::start(
        host.clone(),
        OrchestratorConfig::new(tmp.join("data"), Arc::new(secrets)),
    );
    host.command(
        &orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    );
    wait_for(&host, "the session starts", |_, _| {
        dump.exists().then_some(())
    })
    .await;
    wait_for(&host, "the mission finishes", |s, _| {
        s.results.get("res-m-1").map(|_| ())
    })
    .await;
    let params = serde_json::from_slice(&std::fs::read(&dump).expect("dump")).expect("json");
    (params, orch.logs("ma-b"))
}

fn workspace_servers() -> (Vec<Entity>, MemorySecrets) {
    let tool = McpTransport::Stdio {
        command: "sh".into(),
        args: vec!["-c".into(), "exit 0".into()],
        env: vec![
            McpValue {
                name: "TOKEN".into(),
                value: None,
            },
            McpValue {
                name: "MODE".into(),
                value: Some("fast".into()),
            },
        ],
    };
    let remote = McpTransport::Http {
        url: "https://mcp.example.com/mcp".into(),
        headers: vec![McpValue {
            name: "Authorization".into(),
            value: None,
        }],
    };
    let off = McpTransport::Stdio {
        command: "sh".into(),
        args: vec![],
        env: vec![],
    };
    // A secret nobody typed on this node.
    let unkeyed = McpTransport::Stdio {
        command: "sh".into(),
        args: vec![],
        env: vec![McpValue {
            name: "API_KEY".into(),
            value: None,
        }],
    };
    let secrets = MemorySecrets::new();
    secrets
        .set(&mcp::secret_name(&tool, "TOKEN"), "s3cret")
        .expect("set");
    secrets
        .set(&mcp::secret_name(&remote, "Authorization"), "Bearer abc")
        .expect("set");
    (
        vec![
            server("mcp-1", "tool", tool, true),
            server("mcp-2", "remote", remote, true),
            server("mcp-3", "off", off, false),
            server("mcp-4", "unkeyed", unkeyed, true),
        ],
        secrets,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_acp_session_gets_the_enabled_stdio_servers_with_their_values() {
    let tmp = tempfile::tempdir().expect("tmp");
    let (servers, secrets) = workspace_servers();
    let (params, logs) = session_of(tmp.path(), &[], servers, secrets).await;
    let sent = params["mcpServers"].as_array().expect("mcpServers");
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["name"], "tool");
    assert!(std::path::Path::new(sent[0]["command"].as_str().expect("command")).is_absolute());
    assert_eq!(sent[0]["args"], serde_json::json!(["-c", "exit 0"]));
    assert_eq!(
        sent[0]["env"],
        serde_json::json!([{"name": "TOKEN", "value": "s3cret"}, {"name": "MODE", "value": "fast"}])
    );
    // What was left out is in the agent's log, with the reason and never a value.
    let left_out: Vec<&String> = logs.iter().filter(|l| l.contains("left out")).collect();
    assert_eq!(
        left_out,
        [
            "MCP server unkeyed left out: no value for API_KEY on this runner node",
            "MCP server remote left out: this agent does not take servers over HTTP",
        ]
    );
    assert!(!logs.iter().any(|l| l.contains("Bearer abc")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_takes_http_servers_gets_those_too() {
    let tmp = tempfile::tempdir().expect("tmp");
    let (servers, secrets) = workspace_servers();
    let (params, logs) = session_of(tmp.path(), &["--mcp-http"], servers, secrets).await;
    let sent = params["mcpServers"].as_array().expect("mcpServers");
    let names: Vec<&str> = sent.iter().filter_map(|s| s["name"].as_str()).collect();
    assert_eq!(names, ["remote", "tool"]);
    assert_eq!(
        sent[0],
        serde_json::json!({
            "type": "http", "name": "remote", "url": "https://mcp.example.com/mcp",
            "headers": [{"name": "Authorization", "value": "Bearer abc"}]
        })
    );
    assert!(!logs.iter().any(|l| l.contains("over HTTP")));
}
