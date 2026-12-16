//! Work modes: `setWorkMode` keeps a mission agent to planning or chat (read-only) or lets it build again. A
//! read-only agent is told so on every turn, and its edits and commands are refused without asking anyone.

mod common;

use std::sync::{Arc, Mutex};

use astra_protocol::*;
use astra_runtime::adapters::{
    AdapterError, AgentAdapter, AgentContext, AgentControl, AgentSession, PermissionRequest,
};
use astra_runtime::{MemorySecrets, Orchestrator, OrchestratorConfig, git};
use common::*;
use tokio::sync::mpsc;

/// What reached the test agent, in order: its first prompt, the messages delivered to it, and what its probes saw.
#[derive(Debug, Clone, PartialEq)]
enum Seen {
    Text(String),
    /// `read_only()` when a message arrived, and the approver's answer if it asked for a permission.
    Probe {
        read_only: bool,
        allowed: Option<bool>,
    },
}

type Log = Arc<Mutex<Vec<Seen>>>;

/// Records every prompt and message. A message containing `probe` asks for a permission, `check` only reads
/// `read_only()`. Turns never finish, so the session stays live.
struct TestAdapter(Log);

impl AgentAdapter for TestAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let log = self.0.clone();
        log.lock()
            .expect("lock")
            .push(Seen::Text(ctx.prompt.clone()));
        tokio::spawn(async move {
            let _keep = ev_tx;
            while let Some(c) = ctl_rx.recv().await {
                match c {
                    AgentControl::Message(m) => {
                        log.lock().expect("lock").push(Seen::Text(m.clone()));
                        let read_only = ctx.approver.read_only();
                        let allowed = if m.contains("probe") {
                            Some(
                                ctx.approver
                                    .request(PermissionRequest {
                                        prompt: "Run `rm -rf build`".into(),
                                        command: Some("rm -rf build".into()),
                                        cwd: Some(ctx.worktree.clone()),
                                    })
                                    .await,
                            )
                        } else if m.contains("check") {
                            None
                        } else {
                            continue;
                        };
                        log.lock()
                            .expect("lock")
                            .push(Seen::Probe { read_only, allowed });
                    }
                    AgentControl::Cancel => break,
                    _ => {}
                }
            }
        });
        Ok(AgentSession {
            control: ctl_tx,
            events: ev_rx,
        })
    }
}

fn setup(tmp: &std::path::Path, mode: WorkMode) -> State {
    let repo_path = tmp.join("repo");
    std::fs::create_dir_all(&repo_path).expect("mkdir");
    git::init_repo(&repo_path, "main", &[("README.md", "# app\n")]).expect("init");
    let mut state = State::new("ws", "p-owner");
    let rec = Adapter::Command {
        command: "recording".into(),
        args: vec![],
    };
    let mut builder = mission_agent("ma-b", "m-1", "a-rec", Role::Builder);
    if let Entity::MissionAgent(ma) = &mut builder {
        ma.work_mode = mode;
    }
    for e in [
        person("p-owner"),
        person("p-watch"),
        repo(&repo_path),
        agent("a-rec", rec, CommandPolicy::AskMe),
        mission("m-1", MissionMode::Split, "astra/greeting"),
        builder,
        membership("m-1", "p-owner", Access::Owner),
        membership("m-1", "p-watch", Access::Watch),
    ] {
        state.insert(e);
    }
    state
}

fn start(host: Arc<TestHost>, data_dir: &std::path::Path, log: &Log) -> Orchestrator {
    let mut config = OrchestratorConfig::new(data_dir, Arc::new(MemorySecrets::new()));
    let l = log.clone();
    config.adapters = Arc::new(move |_| Box::new(TestAdapter(l.clone())));
    Orchestrator::start(host, config)
}

async fn start_mission(host: &TestHost, orch: &Orchestrator) {
    host.command(
        orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    );
    wait_for(host, "the builder working", |_, _| {
        orch.is_running("ma-b").then_some(())
    })
    .await;
}

fn set_mode(host: &TestHost, orch: &Orchestrator, actor: &str, mode: WorkMode) -> Op {
    host.command(
        orch,
        actor,
        Command::SetWorkMode {
            mission_agent_id: "ma-b".into(),
            work_mode: mode,
        },
    )
}

fn say(host: &TestHost, orch: &Orchestrator, body: &str) -> Op {
    host.command(
        orch,
        "p-owner",
        Command::SendMessage {
            mission_id: "m-1".into(),
            to: Some("ma-b".into()),
            body: body.into(),
            side: None,
        },
    )
}

async fn nth_probe(log: &Log, host: &TestHost, n: usize) -> Seen {
    wait_for(host, "the agent's probe", |_, _| {
        log.lock()
            .expect("lock")
            .iter()
            .filter(|s| matches!(s, Seen::Probe { .. }))
            .nth(n)
            .cloned()
    })
    .await
}

fn texts(log: &Log) -> Vec<String> {
    log.lock()
        .expect("lock")
        .iter()
        .filter_map(|s| match s {
            Seen::Text(t) => Some(t.clone()),
            Seen::Probe { .. } => None,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plan_only_refuses_commands_without_asking_and_build_lets_them_through_again() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path(), WorkMode::Build));
    let log: Log = Arc::default();
    let orch = start(host.clone(), &tmp.path().join("data"), &log);
    start_mission(&host, &orch).await;
    assert!(
        !texts(&log)[0].contains("[Astra:"),
        "a builder is briefed as before"
    );

    let set = set_mode(&host, &orch, "p-owner", WorkMode::Plan);
    wait_for(&host, "the mode is set", |_, ops| result_in(ops, &set)).await;
    assert_eq!(host.result_of(&set), Some((true, None)));
    assert_eq!(
        host.state().mission_agents["ma-b"].work_mode,
        WorkMode::Plan
    );

    say(&host, &orch, "probe the build folder");
    assert_eq!(
        nth_probe(&log, &host, 0).await,
        Seen::Probe {
            read_only: true,
            allowed: Some(false)
        }
    );
    let last = texts(&log).pop().expect("a message");
    assert!(last.starts_with("[Astra: plan only]"), "{last}");
    assert!(last.ends_with("probe the build folder"), "{last}");
    // Refused without asking anyone: no approval, and the agent is not waiting on people.
    let s = host.state();
    assert!(s.approvals.is_empty());
    assert_ne!(
        s.mission_agents["ma-b"].status,
        MissionAgentStatus::NeedsYou
    );

    let back = set_mode(&host, &orch, "p-owner", WorkMode::Build);
    wait_for(&host, "build again", |_, ops| result_in(ops, &back)).await;
    say(&host, &orch, "check again");
    assert_eq!(
        nth_probe(&log, &host, 1).await,
        Seen::Probe {
            read_only: false,
            allowed: None
        }
    );
    assert_eq!(texts(&log).pop().as_deref(), Some("check again"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_put_in_chat_only_is_briefed_so_from_its_first_turn() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path(), WorkMode::Chat));
    let log: Log = Arc::default();
    let orch = start(host.clone(), &tmp.path().join("data"), &log);
    start_mission(&host, &orch).await;
    let first = texts(&log).remove(0);
    assert!(first.starts_with("[Astra: chat only]"), "{first}");
    say(&host, &orch, "check");
    assert_eq!(
        nth_probe(&log, &host, 0).await,
        Seen::Probe {
            read_only: true,
            allowed: None
        }
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_people_who_steer_set_the_work_mode() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path(), WorkMode::Build));
    let log: Log = Arc::default();
    let orch = start(host.clone(), &tmp.path().join("data"), &log);
    let watch = set_mode(&host, &orch, "p-watch", WorkMode::Chat);
    wait_for(&host, "refused", |_, ops| result_in(ops, &watch)).await;
    let (ok, error) = host.result_of(&watch).expect("a result");
    assert!(!ok);
    assert!(error.expect("why").contains("may not steer"));
    assert_eq!(
        host.state().mission_agents["ma-b"].work_mode,
        WorkMode::Build
    );

    let unknown = host.command(
        &orch,
        "p-owner",
        Command::SetWorkMode {
            mission_agent_id: "ma-nope".into(),
            work_mode: WorkMode::Plan,
        },
    );
    wait_for(&host, "refused", |_, ops| result_in(ops, &unknown)).await;
    assert_eq!(
        host.result_of(&unknown),
        Some((false, Some("unknown agent ma-nope".into())))
    );
}
