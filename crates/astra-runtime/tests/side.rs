//! Side questions: `sendMessage` with `side` is answered in its side thread by the agent itself, in a separate
//! read-only session on a throwaway snapshot, and never reaches the agents' live sessions.

mod common;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_llm::{
    Block, ChatMessage, ChatRole, Provider, StopReason, StreamEvent, TurnRequest, TurnResponse,
};
use astra_protocol::*;
use astra_runtime::adapters::{
    AdapterError, AgentAdapter, AgentContext, AgentControl, AgentEvent, AgentSession,
    PermissionRequest,
};
use astra_runtime::{MemorySecrets, Orchestrator, OrchestratorConfig, git};
use common::*;
use tokio::sync::mpsc;

/// What a recording agent was sent: its first prompt, then every message delivered to it.
type Received = Arc<Mutex<Vec<String>>>;

/// How the test agent behaves in a side session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    /// Answers with a fixed text.
    Answer,
    /// Asks for a permission, writes into its directory, reads the README, then answers.
    Probe,
    /// Fails to start.
    NoStart,
    /// Finishes its turn without a word.
    Empty,
    /// Never finishes.
    Hang,
}

/// What a side session saw.
#[derive(Debug, Clone)]
struct SideCall {
    prompt: String,
    worktree: PathBuf,
    policy: CommandPolicy,
    approved: Option<bool>,
    readme: Option<String>,
    cancelled: bool,
}

#[derive(Clone)]
struct Agents {
    received: Received,
    side: Arc<Mutex<Side>>,
    calls: Arc<Mutex<Vec<SideCall>>>,
}

impl Agents {
    fn new(side: Side) -> Agents {
        Agents {
            received: Arc::default(),
            side: Arc::new(Mutex::new(side)),
            calls: Arc::default(),
        }
    }
    fn calls(&self) -> Vec<SideCall> {
        self.calls.lock().expect("lock").clone()
    }
}

const AGENT_ANSWER: &str = "  The README says # app.\n";

/// Live sessions never finish their turn and record what reaches them; side sessions (their prompt is a side
/// question) behave as `side` says.
struct TestAdapter(Agents);

impl AgentAdapter for TestAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        if !ctx.prompt.starts_with("You answer a side question") {
            let received = self.0.received.clone();
            received.lock().expect("lock").push(ctx.prompt.clone());
            tokio::spawn(async move {
                let _keep = ev_tx;
                while let Some(c) = ctl_rx.recv().await {
                    match c {
                        AgentControl::Message(m) => received.lock().expect("lock").push(m),
                        AgentControl::Cancel => break,
                        _ => {}
                    }
                }
            });
            return Ok(AgentSession {
                control: ctl_tx,
                events: ev_rx,
            });
        }
        let side = *self.0.side.lock().expect("lock");
        if side == Side::NoStart {
            return Err(AdapterError::Spawn(
                "side-agent".into(),
                "not installed".into(),
            ));
        }
        let calls = self.0.calls.clone();
        let index = {
            let mut c = calls.lock().expect("lock");
            c.push(SideCall {
                prompt: ctx.prompt.clone(),
                worktree: ctx.worktree.clone(),
                policy: ctx.command_policy,
                approved: None,
                readme: None,
                cancelled: false,
            });
            c.len() - 1
        };
        tokio::spawn(async move {
            match side {
                Side::Answer => {
                    let _ = ev_tx.send(AgentEvent::Text("  The README ".into()));
                    let _ = ev_tx.send(AgentEvent::Text("says # app.\n".into()));
                    let _ = ev_tx.send(AgentEvent::TurnDone);
                }
                Side::Probe => {
                    let approved = ctx
                        .approver
                        .request(PermissionRequest {
                            prompt: "Run rm -rf".into(),
                            command: Some("rm -rf .".into()),
                            cwd: Some(ctx.worktree.clone()),
                        })
                        .await;
                    std::fs::write(ctx.worktree.join("scratch.txt"), "x").expect("write");
                    let readme = std::fs::read_to_string(ctx.worktree.join("README.md")).ok();
                    {
                        let mut c = calls.lock().expect("lock");
                        c[index].approved = Some(approved);
                        c[index].readme = readme;
                    }
                    let _ = ev_tx.send(AgentEvent::Text(AGENT_ANSWER.into()));
                    let _ = ev_tx.send(AgentEvent::TurnDone);
                }
                Side::Empty => {
                    let _ = ev_tx.send(AgentEvent::Text("  \n".into()));
                    let _ = ev_tx.send(AgentEvent::TurnDone);
                }
                Side::Hang | Side::NoStart => {}
            }
            while let Some(c) = ctl_rx.recv().await {
                if c == AgentControl::Cancel {
                    calls.lock().expect("lock")[index].cancelled = true;
                    break;
                }
            }
            let _ = ev_tx.send(AgentEvent::Exited);
        });
        Ok(AgentSession {
            control: ctl_tx,
            events: ev_rx,
        })
    }
}

/// A model that answers every question the same way and records the requests.
#[derive(Default)]
struct FakeModel {
    requests: Mutex<Vec<(String, usize, String)>>,
}

#[async_trait::async_trait]
impl Provider for FakeModel {
    fn name(&self) -> String {
        "fake".into()
    }
    async fn turn(
        &self,
        req: TurnRequest<'_>,
        _on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> astra_llm::Result<TurnResponse> {
        let prompt = req
            .messages
            .iter()
            .map(ChatMessage::text)
            .collect::<Vec<_>>()
            .join("\n");
        self.requests
            .lock()
            .expect("lock")
            .push((req.system.to_string(), req.tools.len(), prompt));
        Ok(TurnResponse {
            message: ChatMessage {
                role: ChatRole::Assistant,
                blocks: vec![Block::Text {
                    text: "  The builder is adding hello.txt.\n".into(),
                }],
                raw: None,
            },
            stop_reason: StopReason::EndTurn,
            tool_calls: vec![],
            refusal: None,
        })
    }
}

fn setup(tmp: &std::path::Path) -> State {
    let repo_path = tmp.join("repo");
    std::fs::create_dir_all(&repo_path).expect("mkdir");
    git::init_repo(&repo_path, "main", &[("README.md", "# app\n")]).expect("init");
    let mut state = State::new("ws", "p-owner");
    let rec = Adapter::Command {
        command: "recording".into(),
        args: vec![],
    };
    for e in [
        person("p-owner"),
        person("p-watch"),
        repo(&repo_path),
        agent("a-rec", rec, CommandPolicy::Auto),
        agent(
            "a-built",
            Adapter::Builtin {
                provider: ProviderPolicy::Auto,
                model: None,
            },
            CommandPolicy::Auto,
        ),
        mission("m-1", MissionMode::Split, "astra/greeting"),
        mission_agent("ma-p", "m-1", "a-rec", Role::Planner),
        mission_agent("ma-b", "m-1", "a-rec", Role::Builder),
        mission_agent("ma-w", "m-1", "a-built", Role::Writer),
        membership("m-1", "p-owner", Access::Owner),
        membership("m-1", "p-watch", Access::Watch),
    ] {
        state.insert(e);
    }
    state
}

fn start(
    host: Arc<TestHost>,
    data_dir: &Path,
    agents: &Agents,
    model: Result<Arc<FakeModel>, String>,
) -> Orchestrator {
    start_with_timeout(host, data_dir, agents, model, Duration::from_secs(10))
}

fn start_with_timeout(
    host: Arc<TestHost>,
    data_dir: &Path,
    agents: &Agents,
    model: Result<Arc<FakeModel>, String>,
    side_timeout: Duration,
) -> Orchestrator {
    let mut config = OrchestratorConfig::new(data_dir, Arc::new(MemorySecrets::new()));
    let a = agents.clone();
    config.adapters = Arc::new(move |_| Box::new(TestAdapter(a.clone())));
    config.side_provider = Arc::new(move |_secrets| {
        let model = model.clone();
        Box::pin(async move { model.map(|m| m as Arc<dyn Provider>) })
    });
    config.side_timeout = side_timeout;
    Orchestrator::start(host, config)
}

/// Side session directories still on disk.
fn side_dirs_left(data_dir: &Path) -> usize {
    std::fs::read_dir(data_dir.join("side").join("m-1"))
        .map(|d| d.count())
        .unwrap_or(0)
}

/// The person's side message (the client writes it), then the command.
fn ask(host: &TestHost, orch: &Orchestrator, to: Option<&str>, body: &str) -> Op {
    host.client_op(
        "p-owner",
        OpBody::put(Message {
            id: format!("msg-{}", new_op_id().to_lowercase()),
            mission_id: "m-1".into(),
            author: Author::Person {
                person_id: "p-owner".into(),
            },
            steering: None,
            to: to.map(str::to_string),
            body: body.into(),
            plan: vec![],
            log: vec![],
            approval_id: None,
            at: now_rfc3339(),
            side: Some("side-1".into()),
        }),
    );
    host.command(
        orch,
        "p-owner",
        Command::SendMessage {
            mission_id: "m-1".into(),
            to: to.map(str::to_string),
            body: body.into(),
            side: Some("side-1".into()),
        },
    )
}

fn side_replies(s: &State) -> Vec<Message> {
    let mut v: Vec<Message> = s
        .messages
        .values()
        .filter(|m| m.side.is_some() && matches!(m.author, Author::Agent { .. }))
        .cloned()
        .collect();
    v.sort_by(|a, b| a.at.cmp(&b.at));
    v
}

fn author(ma: &str) -> Author {
    Author::Agent {
        mission_agent_id: ma.into(),
    }
}

async fn start_mission(host: &TestHost, orch: &Orchestrator) {
    host.command(
        orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    );
    wait_for(host, "the planner working", |_, _| {
        orch.is_running("ma-p").then_some(())
    })
    .await;
}

async fn nth_reply(host: &TestHost, n: usize) -> Message {
    wait_for(host, "a side reply", |s, _| side_replies(s).get(n).cloned()).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_agent_answers_a_side_question_itself_without_reaching_its_session() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data = tmp.path().join("data");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::Answer);
    let model = Arc::new(FakeModel::default());
    let orch = start(host.clone(), &data, &agents, Ok(model.clone()));
    start_mission(&host, &orch).await;
    let before = host.state();
    let main_before = before
        .messages
        .values()
        .filter(|m| m.side.is_none())
        .count();

    // Not addressed: the planner answers.
    let q1 = ask(&host, &orch, None, "What is the builder doing?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(host.result_of(&q1), Some((true, None)));
    assert_eq!(reply.side.as_deref(), Some("side-1"));
    assert_eq!(reply.author, author("ma-p"));
    assert_eq!(reply.body, "The README says # app.");
    assert_eq!(
        (
            reply.steering.as_ref(),
            reply.to.as_ref(),
            reply.approval_id.as_ref()
        ),
        (None, None, None)
    );
    assert!(reply.plan.is_empty() && reply.log.is_empty());

    // Addressed to the builder, which is not running: it answers in a side session, and it is not started.
    let q2 = ask(&host, &orch, Some("ma-b"), "And after that?");
    nth_reply(&host, 1).await;
    assert_eq!(host.result_of(&q2), Some((true, None)));
    let s = host.state();
    let replies = side_replies(&s);
    assert_eq!(replies.len(), 2, "exactly one reply per question");
    assert_eq!(replies[1].author, author("ma-b"));
    assert!(!orch.is_running("ma-b"));

    // Nothing reached the live sessions: the planner only ever got its brief.
    assert_eq!(agents.received.lock().expect("lock").len(), 1);
    // No steering, status, approval or main-thread change.
    for id in ["ma-p", "ma-b"] {
        let (was, now) = (&before.mission_agents[id], &s.mission_agents[id]);
        assert_eq!(now.steered_by, None);
        assert_eq!((now.status, &now.latest), (was.status, &was.latest));
    }
    assert!(s.approvals.is_empty());
    assert_eq!(
        s.messages.values().filter(|m| m.side.is_none()).count(),
        main_before
    );

    // One read-only side session per question, with the mission's context and the side thread so far; no
    // model call.
    let calls = agents.calls();
    assert_eq!(calls.len(), 2);
    assert!(
        calls
            .iter()
            .all(|c| c.policy == CommandPolicy::AskMe && c.cancelled && !c.worktree.exists())
    );
    assert!(calls[0].prompt.contains("read-only"));
    assert!(calls[1].prompt.contains("Goal: Add a greeting file."));
    assert!(calls[1].prompt.contains("What is the builder doing?"));
    assert!(calls[1].prompt.contains("The README says # app."));
    assert!(calls[1].prompt.ends_with("And after that?"));
    assert!(model.requests.lock().expect("lock").is_empty());
    assert_eq!(side_dirs_left(&data), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn side_sessions_refuse_permissions_and_throw_away_their_snapshot() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data = tmp.path().join("data");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::Probe);
    let orch = start(
        host.clone(),
        &data,
        &agents,
        Ok(Arc::new(FakeModel::default())),
    );
    start_mission(&host, &orch).await;
    let mission_worktree = data.join("worktrees").join("m-1").join("main");
    assert!(mission_worktree.join("README.md").exists());

    ask(&host, &orch, Some("ma-b"), "What does the README say?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(reply.body, AGENT_ANSWER.trim());
    let call = agents.calls().remove(0);
    // Refused, without asking anyone.
    assert_eq!(call.approved, Some(false));
    assert_eq!(call.policy, CommandPolicy::AskMe);
    let s = host.state();
    assert!(s.approvals.is_empty());
    assert!(!host.ops().iter().any(
        |o| matches!(&o.body, OpBody::Put { entity } if matches!(entity, Entity::Approval(_)))
    ));
    // A snapshot of the branch, apart from the mission's worktree and the repository, and gone afterwards.
    assert_eq!(call.readme.as_deref(), Some("# app\n"));
    assert!(call.worktree.starts_with(data.join("side").join("m-1")));
    assert!(!call.worktree.exists());
    assert!(!mission_worktree.join("scratch.txt").exists());
    assert!(!tmp.path().join("repo").join("scratch.txt").exists());
    assert_eq!(side_dirs_left(&data), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_cannot_answer_leaves_it_to_the_model() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data = tmp.path().join("data");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::NoStart);
    let model = Arc::new(FakeModel::default());
    let orch = start(host.clone(), &data, &agents, Ok(model.clone()));

    ask(&host, &orch, None, "Where are we?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(reply.author, author("ma-p"));
    assert_eq!(reply.body, "The builder is adding hello.txt.");

    *agents.side.lock().expect("lock") = Side::Empty;
    ask(&host, &orch, None, "And now?");
    let reply = nth_reply(&host, 1).await;
    assert_eq!(reply.body, "The builder is adding hello.txt.");

    let requests = model.requests.lock().expect("lock").clone();
    assert_eq!(requests.len(), 2);
    assert!(
        requests
            .iter()
            .all(|(system, tools, _)| *tools == 0 && system.contains("read-only"))
    );
    assert_eq!(agents.calls().len(), 1, "the one that started");
    assert_eq!(side_dirs_left(&data), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_side_question_nobody_can_answer_gets_a_reply_saying_why() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::NoStart);
    let orch = start(
        host.clone(),
        &tmp.path().join("data"),
        &agents,
        Err("no model configured".into()),
    );
    let q = ask(&host, &orch, None, "Where are we?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(host.result_of(&q), Some((true, None)));
    assert_eq!(
        reply.body,
        "I can't answer side questions right now: the agent could not start: failed to start \
         side-agent: not installed; no model configured"
    );
    assert_eq!(reply.side.as_deref(), Some("side-1"));
    assert_eq!(side_replies(&host.state()).len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_side_session_that_takes_too_long_is_stopped_and_the_model_answers() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data = tmp.path().join("data");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::Hang);
    let model = Arc::new(FakeModel::default());
    let orch = start_with_timeout(
        host.clone(),
        &data,
        &agents,
        Ok(model.clone()),
        Duration::from_millis(300),
    );
    ask(&host, &orch, Some("ma-b"), "Still there?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(reply.author, author("ma-b"));
    assert_eq!(reply.body, "The builder is adding hello.txt.");
    let calls = agents.calls();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].cancelled);
    assert!(!calls[0].worktree.exists());
    assert_eq!(side_dirs_left(&data), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_built_in_agent_answers_with_one_model_call() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::Answer);
    let model = Arc::new(FakeModel::default());
    let orch = start(
        host.clone(),
        &tmp.path().join("data"),
        &agents,
        Ok(model.clone()),
    );
    ask(&host, &orch, Some("ma-w"), "What will you write?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(reply.author, author("ma-w"));
    assert_eq!(reply.body, "The builder is adding hello.txt.");
    assert!(agents.calls().is_empty());
    assert_eq!(model.requests.lock().expect("lock").len(), 1);

    // And without a model, the reply says so.
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path()));
    let orch = start(
        host.clone(),
        &tmp.path().join("data"),
        &agents,
        Err("no model configured".into()),
    );
    ask(&host, &orch, Some("ma-w"), "What will you write?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(
        reply.body,
        "I can't answer side questions right now: no model configured"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn side_questions_are_checked_like_messages() {
    let tmp = tempfile::tempdir().expect("tmp");
    let host = TestHost::new(setup(tmp.path()));
    let agents = Agents::new(Side::Answer);
    let model = Arc::new(FakeModel::default());
    let orch = start(
        host.clone(),
        &tmp.path().join("data"),
        &agents,
        Ok(model.clone()),
    );
    let side = |actor: &str, to: Option<&str>| {
        host.command(
            &orch,
            actor,
            Command::SendMessage {
                mission_id: "m-1".into(),
                to: to.map(str::to_string),
                body: "hi".into(),
                side: Some("side-1".into()),
            },
        )
    };
    let watcher = side("p-watch", None);
    let r = wait_for(&host, "watcher rejected", |_, ops| result_in(ops, &watcher)).await;
    assert!(!r.0 && r.1.expect("error").contains("may not steer"));
    let unknown = side("p-owner", Some("ma-nope"));
    let r = wait_for(&host, "unknown agent rejected", |_, ops| {
        result_in(ops, &unknown)
    })
    .await;
    assert_eq!(r, (false, Some("unknown agent ma-nope".into())));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(side_replies(&host.state()).is_empty());
    assert!(agents.calls().is_empty());
    assert!(model.requests.lock().expect("lock").is_empty());
}

/// A real command agent answers from its snapshot, which holds the branch's files and is removed afterwards.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_agent_answers_from_its_snapshot() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data = tmp.path().join("data");
    let mut state = setup(tmp.path());
    state.insert(agent(
        "a-sh",
        Adapter::Command {
            command: "sh".into(),
            args: vec![
                "-c".into(),
                "cat > /dev/null; touch scratch.txt; echo; cat README.md".into(),
            ],
        },
        CommandPolicy::Auto,
    ));
    state.insert(mission_agent("ma-t", "m-1", "a-sh", Role::Tester));
    let host = TestHost::new(state);
    let mut config = OrchestratorConfig::new(&data, Arc::new(MemorySecrets::new()));
    config.side_provider = Arc::new(|_secrets| Box::pin(async { Err("no model".to_string()) }));
    let orch = Orchestrator::start(host.clone(), config);
    ask(&host, &orch, Some("ma-t"), "What is the title?");
    let reply = nth_reply(&host, 0).await;
    assert_eq!(reply.author, author("ma-t"));
    assert_eq!(reply.body, "# app");
    assert!(!orch.is_running("ma-t"));
    assert!(!tmp.path().join("repo").join("scratch.txt").exists());
    assert_eq!(side_dirs_left(&data), 0);
}
