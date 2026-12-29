//! Executes protocol commands addressed to this runner node. Every effect is expressed as ops
//! (`put`/`patch` + `commandResult`) emitted through the [`NodeHost`].

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_llm::{Provider, Router};
use astra_protocol::*;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::adapters::{
    self, AgentAdapter, AgentContext, AgentControl, AgentEvent, AgentSession, Approver,
    PermissionRequest,
};
use crate::commander;
use crate::gateway::LlmGateway;
use crate::git;
use crate::policy::{may_decide, may_manage, may_steer};
use crate::process::LogRing;
use crate::secrets::SecretStore;

/// What the orchestrator needs from its node.
pub trait NodeHost: Send + Sync + 'static {
    /// This node's id (commands addressed here are executed).
    fn node_id(&self) -> String;
    /// Read the current state.
    fn with_state(&self, f: &mut dyn FnMut(&State));
    /// Stamp, append and sync ops made by this node. Returns the stamped ops.
    fn emit(&self, bodies: Vec<OpBody>) -> Result<Vec<Op>, String>;
    /// Whether a `commandResult` exists for this command op id.
    fn has_command_result(&self, command_op: &str) -> bool;
}

fn read<R>(host: &dyn NodeHost, f: impl Fn(&State) -> R) -> R {
    let mut out = None;
    host.with_state(&mut |s| out = Some(f(s)));
    // A host that does not call back is treated as having an empty state.
    out.unwrap_or_else(|| f(&State::default()))
}

/// Builds adapters from protocol adapter configs (override in tests).
pub type AdapterFactory = Arc<dyn Fn(&Adapter) -> Box<dyn AgentAdapter> + Send + Sync>;

/// Picks the model provider that answers side questions (override in tests).
pub type SideProviderFactory = Arc<
    dyn Fn(Arc<dyn SecretStore>) -> BoxFuture<'static, Result<Arc<dyn Provider>, String>>
        + Send
        + Sync,
>;

/// The default side-question provider: the built-in agent's routing (cloud when keyed and reachable, else
/// the first local model server).
pub fn default_side_provider() -> SideProviderFactory {
    Arc::new(|secrets: Arc<dyn SecretStore>| {
        Box::pin(async move {
            let config = adapters::builtin::BuiltinAdapter {
                policy: ProviderPolicy::Auto,
                model: None,
                router_override: None,
            }
            .router_config(secrets.as_ref());
            Router::new(config)
                .select()
                .await
                .map_err(|e| e.to_string())
        })
    })
}

/// Orchestrator configuration.
#[derive(Clone)]
pub struct OrchestratorConfig {
    /// Worktrees live under `<data_dir>/worktrees`.
    pub data_dir: PathBuf,
    pub secrets: Arc<dyn SecretStore>,
    pub adapters: AdapterFactory,
    /// Answers side questions (`sendMessage` with `side`) for built-in agents, and when an agent can't.
    pub side_provider: SideProviderFactory,
    /// How long a side question may take, for each way of answering it.
    pub side_timeout: Duration,
    /// Which endpoints the Viorant agent check may call. Tests that swap in a Viorant adapter for a mock
    /// server set this too.
    pub viorant_hosts: adapters::viorant::ViorantHosts,
    /// The relay this node is signed in to (see `crate::gateway`): Astra credit and the hosted agent for Astra
    /// Agent. `None`: not signed in, so Astra Agent runs only on a key saved on this node.
    pub llm_gateway: Option<Arc<dyn LlmGateway>>,
    /// Where Astra Agent's connection check reaches each vendor (a mock server in tests).
    pub astra_agent: adapters::astra_agent::AstraAgentConfig,
    /// A folder this node may clone repositories into (a cloud sandbox, which starts with an empty disk). A
    /// mission on a repository whose `path` is under it and not there yet clones its `remoteUrl` first.
    /// `None`: a repository must already be on this machine.
    pub clone_root: Option<PathBuf>,
}

impl OrchestratorConfig {
    /// Defaults with the standard adapters.
    pub fn new(data_dir: impl Into<PathBuf>, secrets: Arc<dyn SecretStore>) -> Self {
        OrchestratorConfig {
            data_dir: data_dir.into(),
            secrets,
            adapters: Arc::new(adapters::for_config),
            side_provider: default_side_provider(),
            side_timeout: SIDE_TIMEOUT,
            viorant_hosts: adapters::viorant::ViorantHosts::Viorant,
            llm_gateway: None,
            astra_agent: adapters::astra_agent::AstraAgentConfig::from_env(),
            clone_root: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct TurnState {
    /// Completed turns (done or failed).
    seq: u64,
    error: Option<String>,
    exited: bool,
}

/// Why a session is being stopped on purpose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Handoff {
    /// Its role moves to another agent, which takes over the turn in the same worktree.
    Switch,
    /// It leaves the mission; the turn ends without an error so the mission carries on.
    Remove,
    /// Its mission was archived or deleted: the turn ends and the mission's run stops quietly.
    Halt,
    /// Its agent was disconnected from Astra: the turn ends, and the mission waits for a person.
    Disconnect,
}

const STOP_TIMEOUT: Duration = Duration::from_secs(10);
/// `run_turn`'s error for an agent taken off its mission mid-turn (turned into a quiet success).
const REMOVED: &str = "removed from the mission";
/// The error a mission's run ends with when it was archived or deleted (reported nowhere).
const HALTED: &str = "the mission was archived or deleted";
/// `run_turn`'s error for a mission agent whose agent was disconnected mid-turn. `disconnect_agent` says so in
/// the thread and writes the mission agent's status itself, so whoever reports a failed turn leaves it alone.
const DISCONNECTED: &str = "its agent was disconnected";
/// What a mission agent shows after its agent was disconnected.
const DISCONNECTED_DETAIL: &str = "stopped: agent disconnected";
/// Why a mission whose team the node seats can't start.
const NO_ROSTER: &str =
    "no agent is connected on this computer. Connect one in Agents, then start the mission again";
/// How many times a review loop's builder is sent back before a person looks.
pub const LOOP_ROUNDS: usize = 3;

struct LiveAgent {
    mission_id: String,
    control: mpsc::UnboundedSender<AgentControl>,
    turns: watch::Receiver<TurnState>,
}

#[derive(Default)]
struct AgentStream {
    message_id: Option<String>,
    body: String,
    plan: Vec<PlanStep>,
    log: Vec<LogLine>,
    dirty: bool,
    turn_text: String,
    last_plan: Vec<PlanStep>,
    latest: VecDeque<LogLine>,
}

struct Inner {
    host: Arc<dyn NodeHost>,
    config: OrchestratorConfig,
    agents: Mutex<HashMap<String, LiveAgent>>,
    streams: Mutex<HashMap<String, AgentStream>>,
    logs: Mutex<HashMap<String, LogRing>>,
    task_of: Mutex<HashMap<String, String>>,
    approvals: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    executing: Mutex<HashSet<String>>,
    /// Mission agents whose session is being stopped on purpose (switched or removed): their failure isn't
    /// an error.
    stopping: Mutex<HashMap<String, Handoff>>,
    /// Mission agents inside `run_turn` (a switch hands their turn to the new agent).
    in_turn: Mutex<HashSet<String>>,
    /// Missions being deleted: nothing new may start in them.
    halted: Mutex<HashSet<String>>,
    cmd_tx: mpsc::UnboundedSender<Op>,
}

/// The command executor of a runner node.
#[derive(Clone)]
pub struct Orchestrator {
    inner: Arc<Inner>,
}

type CmdResult = Result<(), String>;

fn ulid_suffix() -> String {
    new_op_id().to_lowercase()
}

impl Orchestrator {
    /// Start the orchestrator (spawns its command loop on the current tokio runtime).
    pub fn start(host: Arc<dyn NodeHost>, config: OrchestratorConfig) -> Orchestrator {
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Op>();
        let inner = Arc::new(Inner {
            host,
            config,
            agents: Mutex::new(HashMap::new()),
            streams: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
            task_of: Mutex::new(HashMap::new()),
            approvals: Mutex::new(HashMap::new()),
            executing: Mutex::new(HashSet::new()),
            stopping: Mutex::new(HashMap::new()),
            in_turn: Mutex::new(HashSet::new()),
            halted: Mutex::new(HashSet::new()),
            cmd_tx,
        });
        let orch = Orchestrator { inner };
        let o = orch.clone();
        tokio::spawn(async move {
            while let Some(op) = cmd_rx.recv().await {
                o.execute(op).await;
            }
        });
        let o = orch.clone();
        tokio::spawn(async move {
            // Coalesce streamed agent text into message patches.
            let mut tick = tokio::time::interval(Duration::from_millis(150));
            loop {
                tick.tick().await;
                if Arc::strong_count(&o.inner) <= 2 {
                    break;
                }
                let ids: Vec<String> = o
                    .inner
                    .streams
                    .lock()
                    .map(|s| {
                        s.iter()
                            .filter(|(_, v)| v.dirty)
                            .map(|(k, _)| k.clone())
                            .collect()
                    })
                    .unwrap_or_default();
                for id in ids {
                    o.flush(&id, false);
                }
            }
        });
        orch
    }

    /// Queue an op; command ops addressed to this node are executed exactly once, in order.
    pub fn submit(&self, op: &Op) {
        if let Some((node, _)) = op.as_command()
            && node == self.inner.host.node_id()
        {
            let _ = self.inner.cmd_tx.send(op.clone());
        }
    }

    /// Recent log lines of a mission agent's process / session.
    pub fn logs(&self, mission_agent_id: &str) -> Vec<String> {
        self.inner
            .logs
            .lock()
            .ok()
            .and_then(|l| l.get(mission_agent_id).map(LogRing::lines))
            .unwrap_or_default()
    }

    /// Whether a mission agent has a live session.
    pub fn is_running(&self, mission_agent_id: &str) -> bool {
        self.inner
            .agents
            .lock()
            .map(|a| a.contains_key(mission_agent_id))
            .unwrap_or(false)
    }

    /// Mission agents this node was running when it stopped have lost their sessions: stop showing them as
    /// working. Sending one a message starts it again (see `send_message`).
    pub fn recover_interrupted(&self) {
        let me = self.host().node_id();
        let ids: Vec<String> = read(self.host(), |s| {
            s.mission_agents
                .values()
                .filter(|ma| ma.status == MissionAgentStatus::Working)
                .filter(|ma| {
                    s.missions
                        .get(&ma.mission_id)
                        .and_then(|m| m.node_id.as_deref())
                        == Some(me.as_str())
                })
                .map(|ma| ma.id.clone())
                .collect()
        });
        let ops = ids
            .iter()
            .filter(|id| !self.is_running(id))
            .map(|id| {
                OpBody::patch(
                    EntityKind::MissionAgent,
                    id,
                    [
                        ("status", json!("idle")),
                        ("statusDetail", json!("interrupted")),
                    ],
                )
            })
            .collect();
        self.emit(ops);
    }

    /// Cancel every running agent.
    pub fn shutdown(&self) {
        if let Ok(agents) = self.inner.agents.lock() {
            for a in agents.values() {
                let _ = a.control.send(AgentControl::Cancel);
            }
        }
    }

    /// Flush every in-progress agent message stream to the op log (used before a sandbox stops).
    pub fn flush_all(&self) {
        let ids: Vec<String> = self
            .inner
            .streams
            .lock()
            .map(|s| s.keys().cloned().collect())
            .unwrap_or_default();
        for id in ids {
            self.flush(&id, true);
        }
    }

    /// Post a plain notice to every active mission owned by this node (for example, a sandbox cap warning
    /// or stop reason). Uses existing `Message` ops so older apps and nodes keep decoding everything.
    pub fn announce_on_active_missions(&self, body: &str) {
        let node = self.host().node_id();
        let targets: Vec<(String, Author)> = read(self.host(), |s| {
            s.missions
                .values()
                .filter(|m| {
                    m.archived_at.is_none()
                        && m.node_id.as_deref() == Some(node.as_str())
                        && !matches!(m.status, MissionStatus::Merged | MissionStatus::Done)
                })
                .map(|m| {
                    let author = s
                        .mission_agents
                        .values()
                        .find(|ma| ma.mission_id == m.id && ma.enabled)
                        .map(|ma| Author::Agent {
                            mission_agent_id: ma.id.clone(),
                        })
                        .unwrap_or_else(|| Author::Person {
                            person_id: node.clone(),
                        });
                    (m.id.clone(), author)
                })
                .collect()
        });
        let ops: Vec<OpBody> = targets
            .into_iter()
            .map(|(mission_id, author)| {
                OpBody::put(Message {
                    id: format!("msg-{}", ulid_suffix()),
                    mission_id,
                    author,
                    steering: None,
                    to: None,
                    body: body.to_string(),
                    plan: vec![],
                    log: vec![],
                    approval_id: None,
                    at: now_rfc3339(),
                    side: None,
                })
            })
            .collect();
        self.emit(ops);
    }

    fn host(&self) -> &dyn NodeHost {
        self.inner.host.as_ref()
    }

    fn emit(&self, bodies: Vec<OpBody>) {
        if bodies.is_empty() {
            return;
        }
        if let Err(e) = self.inner.host.emit(bodies) {
            tracing::error!(error = %e, "orchestrator failed to emit ops");
        }
    }

    /// The runner's local identity is independent of the workspace's synced mission roles.
    /// A steering grant alone must never authorize starting a process on another person's node.
    fn require_runner_owner(&self, actor: &str) -> CmdResult {
        if !actor.is_empty() && read(self.host(), |s| s.me == actor) {
            Ok(())
        } else {
            Err("only the runner owner can do that on this computer".into())
        }
    }

    fn require_launch_owner(&self, mission: &Mission, actor: &str) -> CmdResult {
        self.require_runner_owner(actor)?;
        if mission.owner_id != actor {
            return Err("only the mission owner can start this mission".into());
        }
        Ok(())
    }

    async fn execute(&self, op: Op) {
        let Some((_, command)) = op.as_command() else {
            return;
        };
        if self.host().has_command_result(&op.id) {
            return;
        }
        {
            let Ok(mut ex) = self.inner.executing.lock() else {
                return;
            };
            if !ex.insert(op.id.clone()) {
                return;
            }
        }
        let command = command.clone();
        let actor = op.actor.clone();
        tracing::info!(op = %op.id, ?command, %actor, "executing command");
        let result = match command {
            Command::StartMission { mission_id } => self.start_mission(&mission_id, &actor).await,
            Command::SetTopology {
                mission_id,
                topology,
            } => self.set_topology(&mission_id, topology, &actor).await,
            Command::Approve { approval_id } => self.decide(&approval_id, &actor, true),
            Command::Deny { approval_id } => self.decide(&approval_id, &actor, false),
            Command::SendMessage {
                mission_id,
                to,
                body,
                side,
            } => {
                self.send_message(&mission_id, to.as_deref(), &body, side.as_deref(), &actor)
                    .await
            }
            Command::TakeSteering { mission_agent_id } => {
                self.take_steering(&mission_agent_id, &actor)
            }
            Command::ReleaseSteering { mission_agent_id } => {
                self.release_steering(&mission_agent_id, &actor)
            }
            Command::Pause { mission_agent_id } => self.pause(&mission_agent_id, true, &actor),
            Command::Resume { mission_agent_id } => self.pause(&mission_agent_id, false, &actor),
            Command::Merge { result_id } => self.merge(&result_id, &actor).await,
            Command::ConnectAgent { agent_id } => self.check_agent(&agent_id, true, &actor).await,
            Command::TestAgent { agent_id } => self.check_agent(&agent_id, false, &actor).await,
            Command::DisconnectAgent { agent_id } => self.disconnect_agent(&agent_id, &actor).await,
            Command::SwitchAgent {
                mission_agent_id,
                agent_id,
            } => {
                self.switch_agent(&mission_agent_id, &agent_id, &actor)
                    .await
            }
            Command::SetWorkMode {
                mission_agent_id,
                work_mode,
            } => self.set_work_mode(&mission_agent_id, work_mode, &actor),
            Command::AddAgent { mission_agent_id } => {
                self.add_agent(&mission_agent_id, &actor).await
            }
            Command::RemoveAgent { mission_agent_id } => {
                self.remove_agent(&mission_agent_id, &actor).await
            }
            Command::ArchiveMission {
                mission_id,
                archived,
            } => self.archive_mission(&mission_id, archived, &actor).await,
            Command::DeleteMission { mission_id } => self.delete_mission(&mission_id, &actor).await,
        };
        if let Err(e) = &result {
            tracing::warn!(op = %op.id, error = %e, "command failed");
        }
        self.emit(vec![OpBody::CommandResult {
            command_op: op.id.clone(),
            ok: result.is_ok(),
            error: result.err(),
        }]);
        if let Ok(mut ex) = self.inner.executing.lock() {
            ex.remove(&op.id);
        }
    }

    // ------------------------------------------------------------------------------------- approvals

    fn decide(&self, approval_id: &str, actor: &str, approve: bool) -> CmdResult {
        let (approval, allowed, tasks, other_pending) = read(self.host(), |s| {
            let a = s.approvals.get(approval_id).cloned();
            let allowed = a.as_ref().is_some_and(|a| {
                let policy = s
                    .mission_agents
                    .get(&a.mission_agent_id)
                    .and_then(|ma| s.agents.get(&ma.agent_id))
                    .map(|ag| ag.command_policy);
                may_decide(s, &a.mission_id, actor, policy)
            });
            let tasks: Vec<String> = s
                .tasks
                .values()
                .filter(|t| t.approval_id.as_deref() == Some(approval_id))
                .map(|t| t.id.clone())
                .collect();
            let other = a.as_ref().is_some_and(|a| {
                s.approvals.values().any(|o| {
                    o.mission_id == a.mission_id
                        && o.id != a.id
                        && o.state == ApprovalState::Pending
                })
            });
            (a, allowed, tasks, other)
        });
        let approval = approval.ok_or_else(|| format!("unknown approval {approval_id}"))?;
        if approval.state != ApprovalState::Pending {
            return Err(format!("approval {approval_id} was already decided"));
        }
        if !allowed {
            return Err(format!(
                "{actor} may not decide approvals in mission {}",
                approval.mission_id
            ));
        }
        let mut ops = vec![
            OpBody::patch(
                EntityKind::Approval,
                approval_id,
                [
                    ("state", json!(if approve { "approved" } else { "denied" })),
                    ("decidedBy", json!(actor)),
                    ("decidedAt", json!(now_rfc3339())),
                ],
            ),
            OpBody::patch(
                EntityKind::MissionAgent,
                &approval.mission_agent_id,
                [("status", json!(if approve { "working" } else { "idle" }))],
            ),
        ];
        for t in tasks {
            let fields: Vec<(&str, Value)> = if approve {
                vec![("column", json!("working"))]
            } else {
                vec![
                    ("column", json!("done")),
                    ("note", json!(format!("Denied by {actor}"))),
                ]
            };
            ops.push(OpBody::patch(EntityKind::Task, t, fields));
        }
        if !other_pending {
            ops.push(OpBody::patch(
                EntityKind::Mission,
                &approval.mission_id,
                [("status", json!("working"))],
            ));
        }
        self.emit(ops);
        if let Some(tx) = self
            .inner
            .approvals
            .lock()
            .ok()
            .and_then(|mut a| a.remove(approval_id))
        {
            let _ = tx.send(approve);
        }
        Ok(())
    }

    async fn request_approval(
        &self,
        mission_id: &str,
        ma_id: &str,
        req: PermissionRequest,
    ) -> bool {
        self.flush(ma_id, true);
        let approval_id = format!("ap-{}", ulid_suffix());
        let (tx, rx) = oneshot::channel();
        if let Ok(mut a) = self.inner.approvals.lock() {
            a.insert(approval_id.clone(), tx);
        }
        let task_id = self
            .inner
            .task_of
            .lock()
            .ok()
            .and_then(|t| t.get(ma_id).cloned());
        let role = read(self.host(), |s| s.mission_agents.get(ma_id).map(|m| m.role))
            .unwrap_or(Role::Builder);
        let mut ops = vec![
            OpBody::put(Approval {
                id: approval_id.clone(),
                mission_id: mission_id.into(),
                mission_agent_id: ma_id.into(),
                prompt: req.prompt.clone(),
                command: req.command.clone(),
                state: ApprovalState::Pending,
                decided_by: None,
                decided_at: None,
            }),
            OpBody::patch(
                EntityKind::MissionAgent,
                ma_id,
                [("status", json!("needsYou"))],
            ),
            OpBody::put(Message {
                id: format!("msg-{}", ulid_suffix()),
                mission_id: mission_id.into(),
                author: Author::Agent {
                    mission_agent_id: ma_id.into(),
                },
                steering: None,
                to: None,
                body: req.prompt.clone(),
                plan: vec![],
                log: vec![],
                approval_id: Some(approval_id.clone()),
                at: now_rfc3339(),
                side: None,
            }),
            OpBody::patch(
                EntityKind::Mission,
                mission_id,
                [("status", json!("needsYou"))],
            ),
        ];
        match task_id {
            Some(t) => ops.push(OpBody::patch(
                EntityKind::Task,
                t,
                [
                    ("column", json!("needsYou")),
                    ("approvalId", json!(approval_id)),
                ],
            )),
            None => ops.push(OpBody::put(Task {
                id: format!("t-{}", ulid_suffix()),
                mission_id: mission_id.into(),
                title: format!("Approve: {}", req.prompt),
                role,
                mission_agent_id: Some(ma_id.into()),
                column: TaskColumn::NeedsYou,
                note: None,
                merged_by: None,
                approval_id: Some(approval_id.clone()),
                order: 0,
            })),
        }
        self.emit(ops);
        rx.await.unwrap_or(false)
    }

    // -------------------------------------------------------------------------------------- steering

    async fn send_message(
        &self,
        mission_id: &str,
        to: Option<&str>,
        body: &str,
        side: Option<&str>,
        actor: &str,
    ) -> CmdResult {
        if mission_id == MISSION_CONTROL {
            return self.commander_question(to, body, side, actor);
        }
        let (exists, steerable, target) = read(self.host(), |s| {
            (
                s.missions
                    .get(mission_id)
                    .is_some_and(|m| m.archived_at.is_none()),
                may_steer(s, mission_id, actor),
                to.map(|t| s.mission_agents.get(t).cloned()),
            )
        });
        if !exists {
            return Err(format!("unknown or archived mission {mission_id}"));
        }
        if !steerable {
            return Err(format!("{actor} may not steer mission {mission_id}"));
        }
        if let Some(side) = side {
            self.require_runner_owner(actor)?;
            if let Some(ma_id) = to
                && !target.flatten().is_some_and(|m| m.mission_id == mission_id)
            {
                return Err(format!("unknown agent {ma_id}"));
            }
            return self.side_question(mission_id, to, body, side, actor);
        }
        match to {
            Some(ma_id) => {
                let ma = target
                    .flatten()
                    .filter(|m| m.mission_id == mission_id)
                    .ok_or_else(|| format!("unknown agent {ma_id}"))?;
                if !self.is_running(ma_id) {
                    self.require_runner_owner(actor)?;
                }
                match ma.steered_by.as_deref() {
                    Some(holder) if holder != actor => {
                        return Err(format!("steering held by {holder}"));
                    }
                    Some(_) => {}
                    None => self.emit(vec![OpBody::patch(
                        EntityKind::MissionAgent,
                        ma_id,
                        [("steeredBy", json!(actor))],
                    )]),
                }
                if !self.deliver(ma_id, body) {
                    // The running session may have stopped since the steering check.
                    self.require_runner_owner(actor)?;
                    self.restart(ma, body).await?;
                }
            }
            None => {
                let ids: Vec<String> = self
                    .inner
                    .agents
                    .lock()
                    .map(|a| {
                        a.iter()
                            .filter(|(_, l)| l.mission_id == mission_id)
                            .map(|(k, _)| k.clone())
                            .collect()
                    })
                    .unwrap_or_default();
                if !ids.is_empty() {
                    for id in ids {
                        self.deliver(&id, body);
                    }
                    return Ok(());
                }
                // Nobody is running: resume the agents that were interrupted or failed.
                self.require_runner_owner(actor)?;
                let stopped: Vec<MissionAgent> = read(self.host(), |s| {
                    s.mission_agents
                        .values()
                        .filter(|m| m.mission_id == mission_id && m.enabled)
                        .filter(|m| m.status == MissionAgentStatus::Idle)
                        .cloned()
                        .collect()
                });
                if stopped.is_empty() {
                    return Err(
                        "no agent in this mission is running; pick one under To to restart it"
                            .into(),
                    );
                }
                // One that can't be restarted doesn't hold the others back.
                let mut restarted = false;
                let mut failure = None;
                for ma in stopped {
                    match self.restart(ma, body).await {
                        Ok(()) => restarted = true,
                        Err(e) => failure = failure.or(Some(e)),
                    }
                }
                if let (false, Some(e)) = (restarted, failure) {
                    return Err(e);
                }
            }
        }
        Ok(())
    }

    /// A side question, answered in the same side thread as one agent message. The agent it is addressed to (else
    /// the planner, else the first enabled agent) answers with its own adapter, in a separate read-only session
    /// (see `ask_side_agent`); a built-in agent, or one that can't, answers with one model call instead. Nothing
    /// reaches the running agents and no steering or status changes.
    fn side_question(
        &self,
        mission_id: &str,
        to: Option<&str>,
        question: &str,
        side: &str,
        actor: &str,
    ) -> CmdResult {
        if side.is_empty() {
            return Err("the side thread id is empty".into());
        }
        let (answerer, prompt, snapshot) = read(self.host(), |s| {
            let answerer = match to {
                Some(id) => Some(id.to_string()),
                None => side_answerer(s, mission_id),
            };
            let mission = s.missions.get(mission_id);
            let prompt = mission.map(|m| side_prompt(s, m, side, question, actor));
            let snapshot = match (
                mission,
                answerer.as_ref().and_then(|a| s.mission_agents.get(a)),
            ) {
                (Some(m), Some(ma)) => side_snapshot(s, m, ma),
                _ => None,
            };
            (answerer, prompt, snapshot)
        });
        let answerer =
            answerer.ok_or_else(|| format!("mission {mission_id} has no agent to answer"))?;
        let prompt = prompt.ok_or_else(|| format!("unknown mission {mission_id}"))?;
        let o = self.clone();
        let (mission_id, side) = (mission_id.to_string(), side.to_string());
        tokio::spawn(async move {
            let by_agent = match snapshot {
                Some(snapshot) => {
                    let agent_prompt =
                        o.with_agent_type(&answerer, &format!("{SIDE_AGENT_SYSTEM}\n\n{prompt}"));
                    let answer = o
                        .ask_side_agent(&mission_id, &answerer, snapshot, agent_prompt)
                        .await;
                    if let Err(e) = &answer {
                        tracing::warn!(mission = %mission_id, agent = %answerer, error = %e, "the agent did not answer a side question; asking the model");
                    }
                    Some(answer)
                }
                None => None,
            };
            let body = match by_agent {
                Some(Ok(answer)) => answer,
                Some(Err(agent_error)) => match o.ask_side(&prompt).await {
                    Ok(answer) => answer,
                    Err(e) => {
                        tracing::warn!(mission = %mission_id, error = %e, "side question not answered");
                        format!("I can't answer side questions right now: {agent_error}; {e}")
                    }
                },
                None => match o.ask_side(&prompt).await {
                    Ok(answer) => answer,
                    Err(e) => {
                        tracing::warn!(mission = %mission_id, error = %e, "side question not answered");
                        format!("I can't answer side questions right now: {e}")
                    }
                },
            };
            // The mission may have been deleted while the agent or the model answered.
            if !read(o.host(), |s| s.missions.contains_key(&mission_id)) {
                return;
            }
            o.emit(vec![OpBody::put(Message {
                id: format!("msg-{}", ulid_suffix()),
                mission_id,
                author: Author::Agent {
                    mission_agent_id: answerer,
                },
                steering: None,
                to: None,
                body,
                plan: vec![],
                log: vec![],
                approval_id: None,
                at: now_rfc3339(),
                side: Some(side),
            })]);
        });
        Ok(())
    }

    /// Asks the mission agent itself, through its own adapter, in a separate one-shot session that never touches
    /// its live one: it is not in `agents`, its events make no ops, and it works in a throwaway snapshot of the
    /// agent's branch (removed afterwards, whatever happens), with every command and permission request refused.
    async fn ask_side_agent(
        &self,
        mission_id: &str,
        ma_id: &str,
        snapshot: SideSnapshot,
        prompt: String,
    ) -> Result<String, String> {
        let dir = self
            .inner
            .config
            .data_dir
            .join("side")
            .join(sanitize(mission_id))
            .join(ulid_suffix());
        let _cleanup = RemoveOnDrop(dir.clone());
        let d = dir.clone();
        let SideSnapshot {
            adapter,
            role,
            repo,
            revs,
        } = snapshot;
        blocking(move || {
            if let Some(repo) = repo
                && let Some(rev) = revs.iter().find(|r| git::branch_exists(&repo, r))
            {
                match git::export_tree(&repo, rev, &d) {
                    Ok(()) => return Ok(()),
                    // It can still answer from the mission's context.
                    Err(e) => {
                        tracing::warn!(dir = %d.display(), error = %e, "no snapshot for a side question");
                        let _ = std::fs::remove_dir_all(&d);
                    }
                }
            }
            std::fs::create_dir_all(&d).map_err(|e| format!("{}: {e}", d.display()))
        })
        .await?;
        let answer = self.side_session(ma_id, role, &adapter, &dir, prompt).await;
        let d = dir.clone();
        let _ = blocking(move || {
            if d.exists() {
                std::fs::remove_dir_all(&d).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await;
        answer
    }

    /// Runs one side session to its first finished turn: its text, trimmed.
    async fn side_session(
        &self,
        ma_id: &str,
        role: Role,
        adapter: &Adapter,
        dir: &std::path::Path,
        prompt: String,
    ) -> Result<String, String> {
        let config = &self.inner.config;
        let ctx = AgentContext {
            mission_agent_id: ma_id.to_string(),
            role,
            prompt,
            worktree: dir.to_path_buf(),
            command_policy: CommandPolicy::AskMe,
            approver: Arc::new(DenyAll),
            secrets: config.secrets.clone(),
            logs: LogRing::new(100),
            // A side question is answered read-only: no tools beyond the agent's own.
            mcp_servers: vec![],
            llm_gateway: config.llm_gateway.clone(),
        };
        let AgentSession {
            control,
            mut events,
        } = (config.adapters)(adapter)
            .start(ctx)
            .map_err(|e| format!("the agent could not start: {e}"))?;
        let collect = async {
            let mut text = String::new();
            while let Some(ev) = events.recv().await {
                match ev {
                    AgentEvent::Text(t) => text.push_str(&t),
                    AgentEvent::TurnDone | AgentEvent::Exited => break,
                    AgentEvent::Error(e) => return Err(format!("the agent failed: {e}")),
                    AgentEvent::Plan(_) | AgentEvent::Log(_) => {}
                }
            }
            Ok(text)
        };
        let outcome = tokio::time::timeout(config.side_timeout, collect).await;
        let _ = control.send(AgentControl::Cancel);
        // Let it end before its directory goes.
        let _ = tokio::time::timeout(SIDE_STOP_WAIT, async {
            while let Some(ev) = events.recv().await {
                if ev == AgentEvent::Exited {
                    break;
                }
            }
        })
        .await;
        let answer = outcome.map_err(|_| "the agent took too long to answer".to_string())??;
        let answer = answer.trim();
        if answer.is_empty() {
            return Err("the agent gave no answer".into());
        }
        Ok(answer.to_string())
    }

    /// One model turn without tools.
    async fn ask_side(&self, prompt: &str) -> Result<String, String> {
        let config = &self.inner.config;
        let turn = async {
            let provider = (config.side_provider)(config.secrets.clone()).await?;
            adapters::one_turn(provider.as_ref(), SIDE_SYSTEM, prompt).await
        };
        tokio::time::timeout(config.side_timeout, turn)
            .await
            .map_err(|_| "the model took too long to answer".to_string())?
    }

    /// A question for the commander in Mission Control, answered in the same conversation (`side`) by the built-in
    /// Astra Agent from a briefing on every mission. `about` is the mission the person has selected. The commander
    /// only reads: it has no tools, and nothing it says reaches a mission.
    fn commander_question(
        &self,
        about: Option<&str>,
        question: &str,
        side: Option<&str>,
        actor: &str,
    ) -> CmdResult {
        let side = side
            .filter(|s| !s.is_empty())
            .ok_or("a question for the commander needs a conversation (side)")?
            .to_string();
        let question = question.trim().to_string();
        if question.is_empty() {
            return Err("the question is empty".into());
        }
        let node = self.host().node_id();
        let now = now_rfc3339();
        let (owner, prompt, (provider, model)) = read(self.host(), |s| {
            (
                commander::owner_name(s, &node, actor),
                commander::prompt(s, &side, &question, about, actor, &now),
                commander::setup(s, &node),
            )
        });
        // It spends this node's key, or its owner's credit: only they may ask it.
        if let Some(owner) = owner {
            return Err(format!(
                "this computer's commander answers only {owner}. Open Astra on your own computer to ask yours"
            ));
        }
        let o = self.clone();
        tokio::spawn(async move {
            let config = &o.inner.config;
            let ask = config.astra_agent.ask(
                provider,
                model.as_deref(),
                config.secrets.as_ref(),
                config.llm_gateway.as_deref(),
                commander::SYSTEM,
                &prompt,
                &question,
            );
            let answer = tokio::time::timeout(config.side_timeout, ask)
                .await
                .unwrap_or_else(|_| Err("Astra Agent took too long to answer".into()));
            let (body, log) = match answer {
                Ok(reply) => (reply.text, reply.log),
                Err(e) => {
                    tracing::warn!(error = %e, "the commander did not answer");
                    (format!("I can't answer right now: {e}"), vec![])
                }
            };
            o.emit(vec![OpBody::put(Message {
                id: format!("msg-{}", ulid_suffix()),
                mission_id: MISSION_CONTROL.into(),
                author: Author::Agent {
                    mission_agent_id: COMMANDER.into(),
                },
                steering: None,
                to: None,
                body,
                plan: vec![],
                log,
                approval_id: None,
                at: now_rfc3339(),
                side: Some(side),
            })]);
        });
        Ok(())
    }

    /// Starts a new session for an agent that is not running (it finished, failed, or Astra restarted), in its
    /// mission worktree, with the mission brief and the message it was sent.
    async fn restart(&self, ma: MissionAgent, body: &str) -> CmdResult {
        let mission = read(self.host(), |s| s.missions.get(&ma.mission_id).cloned())
            .ok_or_else(|| format!("unknown mission {}", ma.mission_id))?;
        if mission.status == MissionStatus::Merged {
            // Its worktrees went with the merge, and nothing done now could be merged again.
            return Err(format!(
                "mission {} is already merged; start a new mission to keep working",
                mission.id
            ));
        }
        self.connected_agent_of(&ma)?;
        let worktree = self
            .ensure_worktree(&ma, &mission)
            .await
            .map_err(|e| format!("agent {} can't be restarted: {e}", ma.id))?;
        let prompt = format!(
            "{}\n\nYou were stopped and are now resumed in the same worktree. The person steering you says:\n\n{body}",
            prompt_for(ma.role, &mission, "")
        );
        let o = self.clone();
        tokio::spawn(async move {
            match o.run_turn(&ma, &prompt, &worktree, None).await {
                Ok(_) => o.settle_follow_up(&ma.id).await,
                Err(e) if e == HALTED || e == DISCONNECTED => {}
                Err(e) => o.emit(vec![OpBody::patch(
                    EntityKind::MissionAgent,
                    &ma.id,
                    [
                        ("status", json!("idle")),
                        ("statusDetail", json!(format!("error: {e}"))),
                    ],
                )]),
            }
        });
        Ok(())
    }

    /// Closes a turn no step of the mission was waiting for: a person wrote to an agent whose part had ended,
    /// and it has answered. The agent is done again, and what it changed joins the result on its branch, so the
    /// result shows it and a merge takes it. With no result yet there is nothing to refresh: the step still to
    /// come commits the worktree, as always.
    async fn settle_follow_up(&self, ma_id: &str) {
        let found = read(self.host(), |s| {
            let ma = s.mission_agents.get(ma_id)?.clone();
            let mission = s.missions.get(&ma.mission_id)?.clone();
            let repo = s
                .repositories
                .get(&mission.repo_id)
                .and_then(|r| r.path.clone());
            let results: Vec<MissionResult> = s
                .results
                .values()
                .filter(|r| r.mission_id == mission.id)
                .cloned()
                .collect();
            Some((ma, mission, repo, results))
        });
        let Some((ma, mission, repo, results)) = found else {
            return;
        };
        if ma.status == MissionAgentStatus::Working {
            self.emit(vec![OpBody::patch(
                EntityKind::MissionAgent,
                ma_id,
                [("status", json!("done"))],
            )]);
        }
        if mission.status == MissionStatus::Merged || mission.archived_at.is_some() {
            return;
        }
        let Some(repo) = repo.map(|p| git::expand_home(&p)) else {
            return;
        };
        // The worktree this agent works in and the branch it is on, as `ensure_worktree` names them.
        let shape = mission.shape(2);
        let (name, branch) = if shape.parallel_builders() && ma.role == Role::Builder {
            let Ok(label) = self.race_label(&ma, &mission) else {
                return;
            };
            let branch = format!("{}-{}", mission.branch, label.to_lowercase());
            (label, branch)
        } else if shape == Topology::Race {
            // A race's reviewer has a plain directory, not a branch.
            return;
        } else {
            ("main".to_string(), mission.branch.clone())
        };
        let Some(result) = results.into_iter().find(|r| r.branch == branch) else {
            return;
        };
        let dir = self.worktree_dir(&mission.id, &name);
        if !dir.join(".git").exists() {
            return;
        }
        let message = format!("astra: {} (follow-up)", mission.title);
        let (base, on) = (mission.base_branch.clone(), branch.clone());
        let refreshed = blocking(move || {
            if git::commit_all(&dir, &message)
                .map_err(|e| e.to_string())?
                .is_none()
            {
                return Ok(None);
            }
            git::diff_branch(&repo, &base, &on)
                .map(Some)
                .map_err(|e| e.to_string())
        })
        .await;
        match refreshed {
            Ok(Some((stats, diff))) => {
                let mut ops = vec![OpBody::patch(
                    EntityKind::Result,
                    &result.id,
                    [("stats", json!(stats)), ("diff", json!(diff))],
                )];
                if branch == mission.branch {
                    ops.push(OpBody::patch(
                        EntityKind::Mission,
                        &mission.id,
                        [("stats", json!(stats))],
                    ));
                }
                self.emit(ops);
            }
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(mission = %mission.id, error = %e, "a follow-up's changes were not added to the result");
            }
        }
    }

    /// The directory a mission agent works in, made again when it is not on disk: the mission stopped before
    /// creating it, or it was deleted since. A solo, pipeline or loop mission has one worktree on the mission
    /// branch. A race has one per builder on that builder's branch, and a plain directory for everyone else (the
    /// reviewer). A swarm has one per builder too, and the mission branch's worktree for everyone else. A new
    /// worktree is checked out on the same branch, so it has everything committed there so far.
    async fn ensure_worktree(
        &self,
        ma: &MissionAgent,
        mission: &Mission,
    ) -> Result<PathBuf, String> {
        // Only whether builders have branches of their own matters here, not how many agents there are.
        let shape = mission.shape(2);
        let (name, branch) = if shape.parallel_builders() && ma.role == Role::Builder {
            let label = self.race_label(ma, mission)?;
            let branch = format!("{}-{}", mission.branch, label.to_lowercase());
            (label, branch)
        } else if shape == Topology::Race {
            let dir = self.worktree_dir(&mission.id, "review");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            return Ok(dir);
        } else {
            ("main".to_string(), mission.branch.clone())
        };
        let dir = self.worktree_dir(&mission.id, &name);
        // Still there. The agent may have moved it to another branch; it is the agent's worktree all the same.
        if dir.join(".git").exists() {
            return Ok(dir);
        }
        let repo = read(self.host(), |s| {
            s.repositories
                .get(&mission.repo_id)
                .and_then(|r| r.path.clone())
        })
        .map(|p| git::expand_home(&p))
        .ok_or_else(|| {
            "its worktree is gone and the mission's repository has no local path on this node"
                .to_string()
        })?;
        let (base, b, d) = (mission.base_branch.clone(), branch.clone(), dir);
        let made = blocking(move || Ok(git::create_worktree(&repo, &base, &b, &d))).await?;
        let worktree = made.map_err(|e| match e {
            git::GitError::CheckedOut { branch, path } => {
                self.branch_in_use(mission, &branch, &path)
            }
            e => format!("its worktree is gone and could not be made again ({e})"),
        })?;
        tracing::info!(agent = %ma.id, %branch, "worktree made again");
        if ma.branch.as_deref() != Some(branch.as_str()) {
            self.emit(vec![OpBody::patch(
                EntityKind::MissionAgent,
                &ma.id,
                [("branch", json!(branch))],
            )]);
        }
        Ok(worktree)
    }

    /// Why a lost worktree can't be made again on `branch`: another checkout at `path` holds it. Names the
    /// mission when it is another mission's worktree (missions made before branches were kept unique could share
    /// one), else points at the checkout to switch away from.
    fn branch_in_use(&self, mission: &Mission, branch: &str, path: &std::path::Path) -> String {
        let root = self.inner.config.data_dir.join("worktrees");
        let canon = |p: &std::path::Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        let holder = canon(path)
            .strip_prefix(canon(&root))
            .ok()
            .and_then(|rest| rest.components().next())
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .and_then(|dir| {
                read(self.host(), |s| {
                    s.missions
                        .values()
                        .find(|m| m.id != mission.id && sanitize(&m.id) == dir)
                        .map(|m| format!("MISSION {:03} ({})", m.number, m.title))
                })
            });
        match holder {
            Some(other) => format!(
                "its worktree is gone, and its branch {branch} is now checked out by {other}. Start a new mission to keep working on this one"
            ),
            None => format!(
                "its worktree is gone, and its branch {branch} is checked out at {}. Switch that checkout to another branch, then send again",
                path.display()
            ),
        }
    }

    /// A race or swarm builder's label (`A`, `B`, ...): the one its branch ends with, or, before it has a branch,
    /// the one `run_race` or `run_swarm` gives it.
    fn race_label(&self, ma: &MissionAgent, mission: &Mission) -> Result<String, String> {
        let started = ma
            .branch
            .as_deref()
            .and_then(|b| b.strip_prefix(mission.branch.as_str()))
            .and_then(|b| b.strip_prefix('-'))
            .filter(|l| !l.is_empty());
        if let Some(label) = started {
            return Ok(label.to_uppercase());
        }
        let mut builders: Vec<String> = read(self.host(), |s| {
            s.mission_agents
                .values()
                .filter(|m| m.mission_id == mission.id && m.enabled && m.role == Role::Builder)
                .map(|m| m.id.clone())
                .collect()
        });
        builders.sort();
        builders
            .iter()
            .position(|id| *id == ma.id)
            .map(label_for)
            .ok_or_else(|| "it is no longer a builder in this mission".to_string())
    }

    fn deliver(&self, ma_id: &str, body: &str) -> bool {
        let body = with_work_mode(self.work_mode(ma_id), body);
        let sent = self
            .inner
            .agents
            .lock()
            .ok()
            .and_then(|a| {
                a.get(ma_id).map(|l| {
                    l.control
                        .send(AgentControl::Message(body.to_string()))
                        .is_ok()
                })
            })
            .unwrap_or(false);
        if sent {
            self.flush(ma_id, true);
            self.emit(vec![OpBody::patch(
                EntityKind::MissionAgent,
                ma_id,
                [("status", json!("working"))],
            )]);
        }
        sent
    }

    fn take_steering(&self, ma_id: &str, actor: &str) -> CmdResult {
        let (ma, ok) = read(self.host(), |s| {
            let ma = s.mission_agents.get(ma_id).cloned();
            let ok = ma
                .as_ref()
                .is_some_and(|m| may_steer(s, &m.mission_id, actor));
            (ma, ok)
        });
        ma.ok_or_else(|| format!("unknown agent {ma_id}"))?;
        if !ok {
            return Err(format!("{actor} may not steer this mission"));
        }
        self.emit(vec![OpBody::patch(
            EntityKind::MissionAgent,
            ma_id,
            [("steeredBy", json!(actor))],
        )]);
        Ok(())
    }

    fn release_steering(&self, ma_id: &str, actor: &str) -> CmdResult {
        let ma = read(self.host(), |s| s.mission_agents.get(ma_id).cloned())
            .ok_or_else(|| format!("unknown agent {ma_id}"))?;
        match ma.steered_by.as_deref() {
            Some(h) if h == actor => {
                self.emit(vec![OpBody::patch(
                    EntityKind::MissionAgent,
                    ma_id,
                    [("steeredBy", Value::Null)],
                )]);
                Ok(())
            }
            Some(h) => Err(format!("steering held by {h}")),
            None => Ok(()),
        }
    }

    fn pause(&self, ma_id: &str, pause: bool, actor: &str) -> CmdResult {
        self.require_runner_owner(actor)?;
        let sent = self
            .inner
            .agents
            .lock()
            .ok()
            .and_then(|a| {
                a.get(ma_id).map(|l| {
                    l.control
                        .send(if pause {
                            AgentControl::Pause
                        } else {
                            AgentControl::Resume
                        })
                        .is_ok()
                })
            })
            .unwrap_or(false);
        if !sent {
            return Err(format!("agent {ma_id} is not running"));
        }
        let fields = if pause {
            vec![("status", json!("idle")), ("statusDetail", json!("paused"))]
        } else {
            vec![("status", json!("working")), ("statusDetail", Value::Null)]
        };
        self.emit(vec![OpBody::patch(EntityKind::MissionAgent, ma_id, fields)]);
        Ok(())
    }

    // ---------------------------------------------------------------------------------------- agents

    /// The check behind CONNECT and TEST (`crate::probe`): real work against the agent, short of a session or
    /// a run. CONNECT marks the agent `connected` here or `notConnected`. A TEST that fails on an agent that was
    /// connected marks it `offline` instead: it keeps its setup and its place in missions, and the next check
    /// that passes brings it back, so one dropped connection does not take it out of use.
    async fn check_agent(&self, agent_id: &str, connect: bool, actor: &str) -> CmdResult {
        self.require_runner_owner(actor)?;
        let agent = read(self.host(), |s| s.agents.get(agent_id).cloned())
            .ok_or_else(|| format!("unknown agent {agent_id}"))?;
        let adapter = agent.adapter.clone().map(adapters::resolve);
        let check: Result<(), String> = match &adapter {
            None => Err("no adapter configured".into()),
            Some(Adapter::Acp { command, args }) => {
                match crate::process::resolve_program(command, args) {
                    Err(e) => Err(e),
                    Ok((program, args)) => crate::probe::acp(
                        &program,
                        &args,
                        command.trim(),
                        crate::probe::ACP_TIMEOUT,
                    )
                    .await
                    .map(|_| ()),
                }
            }
            Some(Adapter::Command { command, args }) => {
                crate::process::resolve_program(command, args)
                    .and_then(|(program, _)| crate::probe::executable(&program, command.trim()))
            }
            Some(Adapter::Langgraph { endpoint, graph }) => match crate::probe::http_client() {
                Ok(http) => crate::probe::langgraph(&http, endpoint, graph).await,
                Err(e) => Err(e),
            },
            Some(Adapter::Viorant { endpoint }) => {
                let has_key = self
                    .inner
                    .config
                    .secrets
                    .get(crate::secrets::names::VIORANT_RUN_KEY)
                    .is_some_and(|k| !k.trim().is_empty());
                if !has_key {
                    let id = self.host().node_id();
                    let name = read(self.host(), |s| s.nodes.get(&id).map(|n| n.name.clone()))
                        .unwrap_or(id);
                    Err(format!("No Viorant run key on {name}. Add it in Connect."))
                } else {
                    // The same allowlist as a run: the endpoint is editable by any member, so never let it
                    // point this node's requests elsewhere. Never call `/run` here: that would start (and bill)
                    // a run.
                    let hosts = self.inner.config.viorant_hosts;
                    match adapters::viorant::check_endpoint(endpoint, hosts) {
                        Err(e) => Err(e),
                        Ok(url) => match adapters::viorant::http_client(
                            hosts,
                            Some(crate::probe::HTTP_TIMEOUT),
                        ) {
                            Ok(http) => crate::probe::viorant(&http, url.as_str(), endpoint).await,
                            Err(e) => Err(e.to_string()),
                        },
                    }
                }
            }
            // Astra Agent: a key on this node that its vendor accepts, else Astra credit, else the hosted agent.
            // Nothing runs and nothing is spent.
            Some(Adapter::AstraAgent { provider, .. }) => self
                .inner
                .config
                .astra_agent
                .check(
                    *provider,
                    self.inner.config.secrets.as_ref(),
                    self.inner.config.llm_gateway.as_deref(),
                )
                .await
                .map(|_| ()),
            Some(Adapter::Builtin { provider, model }) => {
                let b = adapters::builtin::BuiltinAdapter {
                    policy: *provider,
                    model: model.clone(),
                    router_override: None,
                };
                astra_llm::Router::new(b.router_config(self.inner.config.secrets.as_ref()))
                    .select()
                    .await
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
        };
        // Re-read: a disconnect may have landed while the check ran, and must win.
        let now = read(self.host(), |s| s.agents.get(agent_id).map(|a| a.status));
        if !connect && now == Some(AgentStatus::NotConnected) {
            return check;
        }
        let status = match (&check, connect, agent.status) {
            (Ok(()), _, _) => "connected",
            (Err(_), false, AgentStatus::Connected | AgentStatus::Offline) => "offline",
            (Err(_), _, _) => "notConnected",
        };
        let mut fields = vec![("status", json!(status))];
        if connect && check.is_ok() {
            fields.push(("nodeId", json!(self.host().node_id())));
        }
        self.emit(vec![OpBody::patch(EntityKind::Agent, agent_id, fields)]);
        check
    }

    /// Disconnects an agent from Astra. It is marked not connected first, so nothing new starts on it. Then,
    /// for each mission agent this node was running on it: its pending approvals are denied, its session stops,
    /// its open task closes, and it says in the thread why it stopped. The missions stay: a person switches the
    /// role to another agent or connects this one again.
    async fn disconnect_agent(&self, agent_id: &str, actor: &str) -> CmdResult {
        self.require_runner_owner(actor)?;
        let name = read(self.host(), |s| {
            s.agents.get(agent_id).map(|a| a.name.clone())
        })
        .ok_or_else(|| format!("unknown agent {agent_id}"))?;
        self.emit(vec![OpBody::patch(
            EntityKind::Agent,
            agent_id,
            [("status", json!("notConnected"))],
        )]);
        let live: HashSet<String> = self
            .inner
            .agents
            .lock()
            .map(|a| a.keys().cloned().collect())
            .unwrap_or_default();
        let me = self.host().node_id();
        // Its sessions on this node, and the mission agents this node shows as busy on it.
        let affected: Vec<MissionAgent> = read(self.host(), |s| {
            s.mission_agents
                .values()
                .filter(|ma| ma.agent_id == agent_id)
                .filter(|ma| {
                    live.contains(&ma.id)
                        || (matches!(
                            ma.status,
                            MissionAgentStatus::Working | MissionAgentStatus::NeedsYou
                        ) && s
                            .missions
                            .get(&ma.mission_id)
                            .and_then(|m| m.node_id.as_deref())
                            == Some(me.as_str()))
                })
                .cloned()
                .collect()
        });
        let is_affected = |id: &str| affected.iter().any(|ma| ma.id == id);
        let (pending, tasks): (Vec<String>, Vec<String>) = read(self.host(), |s| {
            (
                s.approvals
                    .values()
                    .filter(|a| a.state == ApprovalState::Pending)
                    .filter(|a| is_affected(&a.mission_agent_id))
                    .map(|a| a.id.clone())
                    .collect(),
                s.tasks
                    .values()
                    .filter(|t| matches!(t.column, TaskColumn::Working | TaskColumn::NeedsYou))
                    .filter(|t| t.mission_agent_id.as_deref().is_some_and(is_affected))
                    .map(|t| t.id.clone())
                    .collect(),
            )
        });
        for id in &pending {
            if let Some(tx) = self
                .inner
                .approvals
                .lock()
                .ok()
                .and_then(|mut a| a.remove(id))
            {
                let _ = tx.send(false);
            }
            self.emit(vec![OpBody::patch(
                EntityKind::Approval,
                id,
                [
                    ("state", json!("denied")),
                    ("decidedBy", json!(actor)),
                    ("decidedAt", json!(now_rfc3339())),
                ],
            )]);
        }
        for ma in &affected {
            if let Err(e) = self.stop_session(&ma.id, Handoff::Disconnect).await {
                tracing::warn!(agent = %ma.id, error = %e, "could not stop agent");
            }
        }
        let mut ops: Vec<OpBody> = tasks
            .iter()
            .map(|id| {
                OpBody::patch(
                    EntityKind::Task,
                    id,
                    [
                        ("column", json!("done")),
                        ("note", json!(format!("Stopped: {name} was disconnected"))),
                    ],
                )
            })
            .collect();
        for ma in &affected {
            ops.push(OpBody::patch(
                EntityKind::MissionAgent,
                &ma.id,
                [
                    ("status", json!("idle")),
                    ("statusDetail", json!(DISCONNECTED_DETAIL)),
                ],
            ));
            ops.push(OpBody::put(Message {
                id: format!("msg-{}", ulid_suffix()),
                mission_id: ma.mission_id.clone(),
                author: Author::Agent {
                    mission_agent_id: ma.id.clone(),
                },
                steering: None,
                to: None,
                body: disconnected_message(&name),
                plan: vec![],
                log: vec![],
                approval_id: None,
                at: now_rfc3339(),
                side: None,
            }));
        }
        self.emit(ops);
        Ok(())
    }

    /// The agent a mission agent runs on now, unless it was disconnected from Astra.
    fn connected_agent_of(&self, ma: &MissionAgent) -> Result<Agent, String> {
        let agent = read(self.host(), |s| {
            let id = s
                .mission_agents
                .get(&ma.id)
                .map_or(&ma.agent_id, |m| &m.agent_id);
            s.agents.get(id).cloned().ok_or_else(|| id.clone())
        })
        .map_err(|id| format!("unknown agent {id}"))?;
        if agent.status == AgentStatus::NotConnected {
            return Err(format!(
                "{} is not connected. Connect it again, or switch this role to another agent",
                agent.name
            ));
        }
        Ok(agent)
    }

    fn logs_for(&self, ma_id: &str) -> LogRing {
        self.inner
            .logs
            .lock()
            .map(|mut l| {
                l.entry(ma_id.to_string())
                    .or_insert_with(|| LogRing::new(500))
                    .clone()
            })
            .unwrap_or_else(|_| LogRing::new(500))
    }

    /// Start a session for a mission agent (or reuse the live one).
    fn ensure_session(
        &self,
        ma: &MissionAgent,
        prompt: &str,
        worktree: &std::path::Path,
    ) -> Result<bool, String> {
        if self
            .inner
            .agents
            .lock()
            .map(|a| a.contains_key(&ma.id))
            .unwrap_or(false)
        {
            return Ok(false);
        }
        // The agent may have been switched since the caller read `ma`: use the current one. A disconnected
        // agent starts nothing.
        let agent = self.connected_agent_of(ma)?;
        let (agent_id, policy) = (agent.id, agent.command_policy);
        let adapter = agent
            .adapter
            .map(adapters::resolve)
            .ok_or_else(|| format!("agent {agent_id} has no adapter configured"))?;
        let approver = Arc::new(MissionApprover {
            orch: self.clone(),
            mission_id: ma.mission_id.clone(),
            ma_id: ma.id.clone(),
        });
        let logs = self.logs_for(&ma.id);
        // The workspace's MCP servers go to agents that take them: the ones spoken to over ACP.
        let takes_mcp = match &adapter {
            Adapter::Acp { .. } => true,
            Adapter::Command { command, args } => crate::process::speaks_acp(command, args),
            _ => false,
        };
        let mcp_servers = if takes_mcp {
            let secrets = self.inner.config.secrets.as_ref();
            let (ready, skipped) = read(self.host(), |s| crate::mcp::launches(s, secrets));
            for why in skipped {
                tracing::warn!(agent = %ma.id, "{why}");
                logs.push(why);
            }
            ready
        } else {
            vec![]
        };
        let ctx = AgentContext {
            mission_agent_id: ma.id.clone(),
            role: ma.role,
            prompt: with_work_mode(self.work_mode(&ma.id), prompt),
            worktree: worktree.to_path_buf(),
            command_policy: policy,
            approver,
            secrets: self.inner.config.secrets.clone(),
            logs,
            mcp_servers,
            llm_gateway: self.inner.config.llm_gateway.clone(),
        };
        let session = (self.inner.config.adapters)(&adapter)
            .start(ctx)
            .map_err(|e| e.to_string())?;
        let (turn_tx, turn_rx) = watch::channel(TurnState::default());
        if let Ok(mut a) = self.inner.agents.lock() {
            a.insert(
                ma.id.clone(),
                LiveAgent {
                    mission_id: ma.mission_id.clone(),
                    control: session.control,
                    turns: turn_rx,
                },
            );
        }
        let o = self.clone();
        let ma_id = ma.id.clone();
        let mission_id = ma.mission_id.clone();
        let mut events = session.events;
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                o.on_agent_event(&mission_id, &ma_id, ev, &turn_tx);
            }
            // Gone from the live map before anyone waiting on `exited` starts a new session.
            if let Ok(mut a) = o.inner.agents.lock() {
                a.remove(&ma_id);
            }
            turn_tx.send_modify(|t| t.exited = true);
        });
        Ok(true)
    }

    fn on_agent_event(
        &self,
        mission_id: &str,
        ma_id: &str,
        ev: AgentEvent,
        turns: &watch::Sender<TurnState>,
    ) {
        let mut flush_now = false;
        let mut extra = Vec::new();
        {
            let Ok(mut streams) = self.inner.streams.lock() else {
                return;
            };
            let st = streams.entry(ma_id.to_string()).or_default();
            match ev {
                AgentEvent::Text(t) => {
                    st.body.push_str(&t);
                    st.turn_text.push_str(&t);
                    st.dirty = true;
                }
                AgentEvent::Plan(steps) => {
                    st.plan = steps.clone();
                    st.last_plan = steps;
                    st.dirty = true;
                    flush_now = true;
                }
                AgentEvent::Log(line) => {
                    st.log.push(line.clone());
                    st.latest.push_back(line);
                    while st.latest.len() > 3 {
                        st.latest.pop_front();
                    }
                    st.dirty = true;
                    flush_now = true;
                    extra.push(OpBody::patch(
                        EntityKind::MissionAgent,
                        ma_id,
                        [(
                            "latest",
                            json!(st.latest.iter().cloned().collect::<Vec<_>>()),
                        )],
                    ));
                }
                AgentEvent::TurnDone => {
                    drop(streams);
                    self.flush(ma_id, true);
                    // Read before the turn is announced: a step that waits for it stops waiting at once.
                    let awaited = self
                        .inner
                        .in_turn
                        .lock()
                        .map(|t| t.contains(ma_id))
                        .unwrap_or(true);
                    turns.send_modify(|t| {
                        t.seq += 1;
                        t.error = None;
                    });
                    if !awaited {
                        // A message delivered to a session that had finished its part: nobody else closes it.
                        let (o, id) = (self.clone(), ma_id.to_string());
                        tokio::spawn(async move { o.settle_follow_up(&id).await });
                    }
                    return;
                }
                AgentEvent::Error(_) if self.is_stopping(ma_id) => {
                    drop(streams);
                    self.flush(ma_id, true);
                    turns.send_modify(|t| {
                        t.seq += 1;
                        t.error = Some("stopped by a person".into());
                    });
                    return;
                }
                AgentEvent::Error(e) => {
                    st.body.push_str(&format!(
                        "{}Error: {e}",
                        if st.body.is_empty() { "" } else { "\n\n" }
                    ));
                    st.dirty = true;
                    drop(streams);
                    self.flush(ma_id, true);
                    self.emit(vec![OpBody::patch(
                        EntityKind::MissionAgent,
                        ma_id,
                        [
                            ("status", json!("idle")),
                            ("statusDetail", json!(format!("error: {e}"))),
                        ],
                    )]);
                    turns.send_modify(|t| {
                        t.seq += 1;
                        t.error = Some(e);
                    });
                    return;
                }
                AgentEvent::Exited => {}
            }
        }
        let _ = mission_id;
        self.emit(extra);
        if flush_now {
            self.flush(ma_id, false);
        }
    }

    /// Write the agent's in-progress message (put on first write, then patches). `close` ends it.
    fn flush(&self, ma_id: &str, close: bool) {
        let ops = {
            let Ok(mut streams) = self.inner.streams.lock() else {
                return;
            };
            let Some(st) = streams.get_mut(ma_id) else {
                return;
            };
            let mut ops = Vec::new();
            if st.dirty {
                st.dirty = false;
                match &st.message_id {
                    Some(id) => ops.push(OpBody::patch(
                        EntityKind::Message,
                        id,
                        [
                            ("body", json!(st.body)),
                            ("plan", json!(st.plan)),
                            ("log", json!(st.log)),
                        ],
                    )),
                    None => {
                        let mission_id = read(self.host(), |s| {
                            s.mission_agents.get(ma_id).map(|m| m.mission_id.clone())
                        })
                        .unwrap_or_default();
                        let id = format!("msg-{}", ulid_suffix());
                        ops.push(OpBody::put(Message {
                            id: id.clone(),
                            mission_id,
                            author: Author::Agent {
                                mission_agent_id: ma_id.into(),
                            },
                            steering: None,
                            to: None,
                            body: st.body.trim_end().to_string(),
                            plan: st.plan.clone(),
                            log: st.log.clone(),
                            approval_id: None,
                            at: now_rfc3339(),
                            side: None,
                        }));
                        st.message_id = Some(id);
                    }
                }
            }
            if close {
                st.message_id = None;
                st.body.clear();
                st.plan.clear();
                st.log.clear();
            }
            ops
        };
        self.emit(ops);
    }

    fn take_turn_text(&self, ma_id: &str) -> (String, Vec<PlanStep>) {
        self.inner
            .streams
            .lock()
            .ok()
            .and_then(|mut s| {
                s.get_mut(ma_id)
                    .map(|st| (std::mem::take(&mut st.turn_text), st.last_plan.clone()))
            })
            .unwrap_or_default()
    }

    /// Run one prompt turn of a mission agent in `worktree` and wait for it to finish.
    async fn run_turn(
        &self,
        ma: &MissionAgent,
        prompt: &str,
        worktree: &std::path::Path,
        task_id: Option<&str>,
    ) -> Result<String, String> {
        self.run_turn_as(ma, prompt, worktree, task_id, None).await
    }

    /// `run_turn`, with what the agent's status says while the turn runs (`round 2 of 3`, `slice B`).
    async fn run_turn_as(
        &self,
        ma: &MissionAgent,
        prompt: &str,
        worktree: &std::path::Path,
        task_id: Option<&str>,
        detail: Option<&str>,
    ) -> Result<String, String> {
        if let Some(t) = task_id {
            if let Ok(mut m) = self.inner.task_of.lock() {
                m.insert(ma.id.clone(), t.to_string());
            }
            self.emit(vec![OpBody::patch(
                EntityKind::Task,
                t,
                [("column", json!("working"))],
            )]);
        }
        let mut fields = vec![
            ("status", json!("working")),
            ("statusDetail", json!(detail)),
        ];
        if ma.started_at.is_none() {
            fields.push(("startedAt", json!(now_rfc3339())));
        }
        self.emit(vec![OpBody::patch(
            EntityKind::MissionAgent,
            &ma.id,
            fields,
        )]);
        if self.is_halted(&ma.mission_id) {
            return Err(HALTED.into());
        }
        let _ = self.take_turn_text(&ma.id);
        if let Ok(mut t) = self.inner.in_turn.lock() {
            t.insert(ma.id.clone());
        }
        let mut prompt = self.with_agent_type(&ma.id, &self.with_skills(prompt));
        let outcome = loop {
            let outcome = self.turn_once(ma, &prompt, worktree).await;
            if outcome.is_ok() {
                break outcome;
            }
            match self.take_handoff(&ma.id) {
                Some(Handoff::Switch) => {
                    // The new agent picks the turn up where the old one stopped.
                    self.wait_stopped(&ma.id).await;
                    self.emit(vec![OpBody::patch(
                        EntityKind::MissionAgent,
                        &ma.id,
                        [("status", json!("working"))],
                    )]);
                    prompt = format!(
                        "{prompt}\n\nAnother agent started this task in this worktree and was stopped part-way. \
                         Check what is already done (git status, git diff), then finish the task."
                    );
                }
                Some(Handoff::Remove) => break Err(REMOVED.to_string()),
                Some(Handoff::Halt) => break Err(HALTED.to_string()),
                Some(Handoff::Disconnect) => break Err(DISCONNECTED.to_string()),
                None => break outcome,
            }
        };
        if let Ok(mut t) = self.inner.in_turn.lock() {
            t.remove(&ma.id);
        }
        if matches!(&outcome, Err(e) if e == DISCONNECTED) {
            // `disconnect_agent` closes its task and says why in the thread: write nothing more here.
            let _ = self.take_turn_text(&ma.id);
            return Err(DISCONNECTED.into());
        }
        if matches!(&outcome, Err(e) if e == HALTED) {
            // Archived or deleted: write nothing more about this turn.
            let _ = self.take_turn_text(&ma.id);
            return Err(HALTED.into());
        }
        if matches!(&outcome, Err(e) if e == REMOVED) {
            // Leaving the mission is not a failure: its task closes and the mission carries on.
            if let Some(t) = task_id {
                self.emit(vec![OpBody::patch(
                    EntityKind::Task,
                    t,
                    [
                        ("column", json!("done")),
                        ("note", json!("Removed from the mission")),
                    ],
                )]);
            }
            let (text, _) = self.take_turn_text(&ma.id);
            return Ok(text);
        }
        let (text, _) = self.take_turn_text(&ma.id);
        match &outcome {
            Ok(()) => {
                let mut ops = vec![OpBody::patch(
                    EntityKind::MissionAgent,
                    &ma.id,
                    [("status", json!("done"))],
                )];
                if let Some(t) = task_id {
                    ops.push(OpBody::patch(
                        EntityKind::Task,
                        t,
                        [("column", json!("done"))],
                    ));
                }
                self.emit(ops);
            }
            Err(e) => {
                if let Some(t) = task_id {
                    self.emit(vec![OpBody::patch(
                        EntityKind::Task,
                        t,
                        [("note", json!(format!("Failed: {e}")))],
                    )]);
                }
            }
        }
        outcome.map(|_| text)
    }

    /// Adds the workspace's enabled skills to a brief (see `crate::skills`). Every adapter takes a brief, so
    /// this is how a skill reaches any vendor's agent.
    fn with_skills(&self, prompt: &str) -> String {
        match read(self.host(), crate::skills::brief) {
            Some(skills) => format!("{prompt}\n\n{skills}"),
            None => prompt.to_string(),
        }
    }

    /// Adds the instructions of the mission agent's custom agent type (if any) to its brief.
    fn with_agent_type(&self, ma_id: &str, prompt: &str) -> String {
        let ty = read(self.host(), |s| {
            s.mission_agents
                .get(ma_id)
                .and_then(|m| m.agent_type_id.as_ref())
                .and_then(|id| s.agent_types.get(id))
                .cloned()
        });
        match ty {
            Some(t) if !t.instructions.trim().is_empty() => format!(
                "{prompt}\n\nYou are working as \"{}\". Follow these instructions:\n{}",
                t.name,
                t.instructions.trim()
            ),
            _ => prompt.to_string(),
        }
    }

    /// One attempt at a turn on the mission agent's current agent.
    async fn turn_once(
        &self,
        ma: &MissionAgent,
        prompt: &str,
        worktree: &std::path::Path,
    ) -> Result<(), String> {
        let fresh = self.ensure_session(ma, prompt, worktree)?;
        let mut rx = self
            .inner
            .agents
            .lock()
            .ok()
            .and_then(|a| a.get(&ma.id).map(|l| l.turns.clone()))
            .ok_or_else(|| "agent session ended".to_string())?;
        let before = rx.borrow().seq;
        if !fresh && !self.deliver(&ma.id, prompt) {
            return Err("agent session ended".into());
        }
        loop {
            {
                let t = rx.borrow();
                if t.seq > before {
                    return match &t.error {
                        Some(e) => Err(e.clone()),
                        None => Ok(()),
                    };
                }
                if t.exited {
                    return Err("agent exited before finishing".to_string());
                }
            }
            if rx.changed().await.is_err() {
                return Err("agent exited before finishing".to_string());
            }
        }
    }

    fn is_stopping(&self, ma_id: &str) -> bool {
        self.inner
            .stopping
            .lock()
            .map(|s| s.contains_key(ma_id))
            .unwrap_or(false)
    }

    fn take_handoff(&self, ma_id: &str) -> Option<Handoff> {
        self.inner.stopping.lock().ok()?.remove(ma_id)
    }

    /// Waits (bounded) until the mission agent has no live session.
    async fn wait_stopped(&self, ma_id: &str) {
        let deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
        while self.is_running(ma_id) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// Ends a mission agent's live session on purpose. A turn in progress sees `why` (see `run_turn`); with no
    /// turn in progress the mark is cleared once the session is gone. Returns whether a session was running.
    async fn stop_session(&self, ma_id: &str, why: Handoff) -> Result<bool, String> {
        let live = self
            .inner
            .agents
            .lock()
            .ok()
            .and_then(|a| a.get(ma_id).map(|l| (l.control.clone(), l.turns.clone())));
        let Some((control, mut turns)) = live else {
            return Ok(false);
        };
        if let Ok(mut s) = self.inner.stopping.lock() {
            s.insert(ma_id.to_string(), why);
        }
        let _ = control.send(AgentControl::Cancel);
        // Wait for this session to end (a handed-over turn may already be starting the next one).
        let stopped = tokio::time::timeout(STOP_TIMEOUT, async {
            while !turns.borrow().exited {
                if turns.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .is_ok();
        let in_turn = self
            .inner
            .in_turn
            .lock()
            .map(|t| t.contains(ma_id))
            .unwrap_or(false);
        if !in_turn {
            self.take_handoff(ma_id);
        }
        if !stopped {
            return Err(format!(
                "agent {ma_id} did not stop within {} s",
                STOP_TIMEOUT.as_secs()
            ));
        }
        Ok(true)
    }

    /// Checks shared by the commands that change a mission's agents: the mission exists, isn't merged, and
    /// the actor may steer it.
    fn editable_mission(&self, mission_id: &str, actor: &str) -> Result<Mission, String> {
        let (mission, steer) = read(self.host(), |s| {
            (
                s.missions.get(mission_id).cloned(),
                may_steer(s, mission_id, actor),
            )
        });
        let mission = mission.ok_or_else(|| format!("unknown mission {mission_id}"))?;
        if !steer {
            return Err(format!("{actor} may not steer mission {mission_id}"));
        }
        if mission.status == MissionStatus::Merged {
            return Err("the mission is already merged".into());
        }
        if mission.archived_at.is_some() {
            return Err("the mission is archived".into());
        }
        Ok(mission)
    }

    /// A connected agent with an adapter, ready to take a role.
    fn usable_agent(&self, agent_id: &str) -> Result<Agent, String> {
        let agent = read(self.host(), |s| s.agents.get(agent_id).cloned())
            .ok_or_else(|| format!("unknown agent {agent_id}"))?;
        if agent.adapter.is_none() {
            return Err(format!("{} has no adapter configured", agent.name));
        }
        if agent.status != AgentStatus::Connected {
            return Err(format!("{} is not connected", agent.name));
        }
        Ok(agent)
    }

    fn has_pending_approval(&self, ma_id: &str) -> bool {
        read(self.host(), |s| {
            s.approvals
                .values()
                .any(|a| a.mission_agent_id == ma_id && a.state == ApprovalState::Pending)
        })
    }

    /// Runs a mission agent's role on another agent (vendor or harness). A turn in progress is handed over in
    /// the same worktree; an agent that hasn't started yet simply starts on the new one.
    /// Lets a mission agent build, or keeps it to planning or chat. Nothing restarts: the next turn is briefed in
    /// the new mode, and from now on a read-only agent's edits and commands are refused (see `MissionApprover`).
    fn set_work_mode(&self, ma_id: &str, work_mode: WorkMode, actor: &str) -> CmdResult {
        let ma = read(self.host(), |s| s.mission_agents.get(ma_id).cloned())
            .ok_or_else(|| format!("unknown agent {ma_id}"))?;
        self.editable_mission(&ma.mission_id, actor)?;
        if ma.work_mode != work_mode {
            self.emit(vec![OpBody::patch(
                EntityKind::MissionAgent,
                ma_id,
                [("workMode", json!(work_mode))],
            )]);
        }
        Ok(())
    }

    /// The mission agent's work mode, as this node last saw it (build when it is gone).
    fn work_mode(&self, ma_id: &str) -> WorkMode {
        read(self.host(), |s| {
            s.mission_agents
                .get(ma_id)
                .map(|m| m.work_mode)
                .unwrap_or_default()
        })
    }

    async fn switch_agent(&self, ma_id: &str, agent_id: &str, actor: &str) -> CmdResult {
        let ma = read(self.host(), |s| s.mission_agents.get(ma_id).cloned())
            .ok_or_else(|| format!("unknown agent {ma_id}"))?;
        self.editable_mission(&ma.mission_id, actor)?;
        self.require_runner_owner(actor)?;
        let agent = self.usable_agent(agent_id)?;
        if ma.agent_id == agent_id {
            return Ok(());
        }
        if self.has_pending_approval(ma_id) {
            return Err("decide its pending approval first".into());
        }
        let old = read(self.host(), |s| {
            s.agents.get(&ma.agent_id).map(|a| a.name.clone())
        })
        .unwrap_or_else(|| ma.agent_id.clone());
        // Switch first, so whoever starts the next session (a handed-over turn included) uses the new agent.
        self.emit(vec![OpBody::patch(
            EntityKind::MissionAgent,
            ma_id,
            [
                ("agentId", json!(agent.id)),
                ("statusDetail", json!(format!("switched from {old}"))),
            ],
        )]);
        self.stop_session(ma_id, Handoff::Switch).await?;
        Ok(())
    }

    /// Whether nothing may run in this mission any more: it is archived, deleted, or being deleted.
    fn is_halted(&self, mission_id: &str) -> bool {
        self.inner
            .halted
            .lock()
            .map(|h| h.contains(mission_id))
            .unwrap_or(false)
            || read(self.host(), |s| {
                s.missions
                    .get(mission_id)
                    .is_none_or(|m| m.archived_at.is_some())
            })
    }

    /// Stops everything running in a mission: pending approvals are denied (the agents waiting on them give
    /// up) and live sessions end. Returns the mission agents that were running.
    async fn stop_mission(&self, mission_id: &str, actor: &str) -> Vec<String> {
        let pending: Vec<String> = read(self.host(), |s| {
            s.approvals
                .values()
                .filter(|a| a.mission_id == mission_id && a.state == ApprovalState::Pending)
                .map(|a| a.id.clone())
                .collect()
        });
        for id in &pending {
            if let Some(tx) = self
                .inner
                .approvals
                .lock()
                .ok()
                .and_then(|mut a| a.remove(id))
            {
                let _ = tx.send(false);
            }
            self.emit(vec![OpBody::patch(
                EntityKind::Approval,
                id,
                [
                    ("state", json!("denied")),
                    ("decidedBy", json!(actor)),
                    ("decidedAt", json!(now_rfc3339())),
                ],
            )]);
        }
        let live: Vec<String> = self
            .inner
            .agents
            .lock()
            .map(|a| {
                a.iter()
                    .filter(|(_, l)| l.mission_id == mission_id)
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default();
        for id in &live {
            if let Err(e) = self.stop_session(id, Handoff::Halt).await {
                tracing::warn!(agent = %id, error = %e, "could not stop agent");
            }
        }
        live
    }

    fn owned_mission(&self, mission_id: &str, actor: &str) -> Result<Mission, String> {
        let (mission, manage) = read(self.host(), |s| {
            (
                s.missions.get(mission_id).cloned(),
                may_manage(s, mission_id, actor),
            )
        });
        let mission = mission.ok_or_else(|| format!("unknown mission {mission_id}"))?;
        if !manage {
            return Err(format!(
                "only the owner can archive or delete mission {mission_id}"
            ));
        }
        Ok(mission)
    }

    /// Archives a mission (its agents stop; it leaves the active lists) or brings it back.
    async fn archive_mission(&self, mission_id: &str, archived: bool, actor: &str) -> CmdResult {
        let mission = self.owned_mission(mission_id, actor)?;
        if !archived {
            if mission.archived_at.is_some() {
                self.emit(vec![OpBody::patch(
                    EntityKind::Mission,
                    mission_id,
                    [("archivedAt", Value::Null)],
                )]);
            }
            return Ok(());
        }
        if mission.archived_at.is_some() {
            return Ok(());
        }
        // Archive first, so nothing new starts while the running agents stop.
        let mut fields = vec![("archivedAt", json!(now_rfc3339()))];
        if mission.status == MissionStatus::Working {
            fields.push(("status", json!("needsYou")));
        }
        self.emit(vec![OpBody::patch(EntityKind::Mission, mission_id, fields)]);
        let stopped = self.stop_mission(mission_id, actor).await;
        self.emit(
            stopped
                .iter()
                .map(|id| {
                    OpBody::patch(
                        EntityKind::MissionAgent,
                        id,
                        [
                            ("status", json!("idle")),
                            ("statusDetail", json!("stopped: archived")),
                        ],
                    )
                })
                .collect(),
        );
        Ok(())
    }

    /// Deletes a mission and everything in it. Its worktrees are removed; its branches stay in the repository.
    async fn delete_mission(&self, mission_id: &str, actor: &str) -> CmdResult {
        let mission = self.owned_mission(mission_id, actor)?;
        if let Ok(mut h) = self.inner.halted.lock() {
            h.insert(mission_id.to_string());
        }
        let stopped = self.stop_mission(mission_id, actor).await;
        if let Ok(mut streams) = self.inner.streams.lock() {
            for id in &stopped {
                streams.remove(id);
            }
        }
        let repo_path = read(self.host(), |s| {
            s.repositories
                .get(&mission.repo_id)
                .and_then(|r| r.path.clone())
        })
        .map(|p| git::expand_home(&p));
        let wt_root = self
            .inner
            .config
            .data_dir
            .join("worktrees")
            .join(sanitize(mission_id));
        let _ = blocking(move || -> Result<(), String> {
            if let (Some(repo), Ok(rd)) = (repo_path, std::fs::read_dir(&wt_root)) {
                for e in rd.flatten() {
                    let _ = git::remove_worktree(&repo, &e.path());
                }
            }
            let _ = std::fs::remove_dir_all(&wt_root);
            Ok(())
        })
        .await;
        let mut ops: Vec<OpBody> = read(self.host(), |s| {
            let mut ids: Vec<(EntityKind, String)> = Vec::new();
            ids.extend(
                s.mission_agents
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::MissionAgent, e.id.clone())),
            );
            ids.extend(
                s.tasks
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::Task, e.id.clone())),
            );
            ids.extend(
                s.messages
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::Message, e.id.clone())),
            );
            ids.extend(
                s.approvals
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::Approval, e.id.clone())),
            );
            ids.extend(
                s.results
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::Result, e.id.clone())),
            );
            ids.extend(
                s.merges
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::Merge, e.id.clone())),
            );
            ids.extend(
                s.memberships
                    .values()
                    .filter(|e| e.mission_id == mission_id)
                    .map(|e| (EntityKind::Membership, e.id.clone())),
            );
            ids.into_iter()
                .map(|(entity_kind, id)| OpBody::Delete { entity_kind, id })
                .collect()
        });
        ops.push(OpBody::Delete {
            entity_kind: EntityKind::Mission,
            id: mission_id.to_string(),
        });
        self.emit(ops);
        Ok(())
    }

    /// Starts an agent the client just put on a mission that is already under way. One added before the
    /// mission starts is picked up by `startMission`.
    async fn add_agent(&self, ma_id: &str, actor: &str) -> CmdResult {
        let ma = read(self.host(), |s| s.mission_agents.get(ma_id).cloned())
            .ok_or_else(|| format!("unknown agent {ma_id}"))?;
        let mission = self.editable_mission(&ma.mission_id, actor)?;
        self.require_runner_owner(actor)?;
        self.usable_agent(&ma.agent_id)?;
        if mission.status == MissionStatus::Draft {
            return Ok(());
        }
        match mission.shape(2) {
            Topology::Race => return Err("a race's entrants are fixed once it starts".into()),
            Topology::Swarm if ma.role == Role::Builder => {
                return Err("a swarm's slices are fixed once it starts".into());
            }
            _ => {}
        }
        let worktree = self
            .ensure_worktree(&ma, &mission)
            .await
            .map_err(|e| format!("agent {} can't be started: {e}", ma.id))?;
        let prompt = prompt_for(ma.role, &mission, "");
        let o = self.clone();
        tokio::spawn(async move {
            match o.run_turn(&ma, &prompt, &worktree, None).await {
                Ok(_) => o.settle_follow_up(&ma.id).await,
                Err(e) if e == HALTED || e == DISCONNECTED => {}
                Err(e) => o.emit(vec![OpBody::patch(
                    EntityKind::MissionAgent,
                    &ma.id,
                    [
                        ("status", json!("idle")),
                        ("statusDetail", json!(format!("error: {e}"))),
                    ],
                )]),
            }
        });
        Ok(())
    }

    /// Takes an agent off a mission: its session stops, it stays in the thread's history, and the mission
    /// carries on without it.
    async fn remove_agent(&self, ma_id: &str, actor: &str) -> CmdResult {
        let ma = read(self.host(), |s| s.mission_agents.get(ma_id).cloned())
            .ok_or_else(|| format!("unknown agent {ma_id}"))?;
        self.editable_mission(&ma.mission_id, actor)?;
        if !ma.enabled {
            return Ok(());
        }
        let others = read(self.host(), |s| {
            s.mission_agents
                .values()
                .filter(|m| m.mission_id == ma.mission_id && m.enabled && m.id != ma_id)
                .count()
        });
        if others == 0 {
            return Err("a mission needs at least one agent".into());
        }
        if self.has_pending_approval(ma_id) {
            return Err("decide its pending approval first".into());
        }
        self.emit(vec![OpBody::patch(
            EntityKind::MissionAgent,
            ma_id,
            [
                ("enabled", json!(false)),
                ("status", json!("done")),
                ("statusDetail", json!("removed")),
                ("steeredBy", Value::Null),
            ],
        )]);
        self.stop_session(ma_id, Handoff::Remove).await?;
        Ok(())
    }

    // -------------------------------------------------------------------------------------- missions

    fn mission_context(
        &self,
        mission_id: &str,
    ) -> Result<(Mission, Repository, Vec<MissionAgent>, PathBuf), String> {
        let (mission, repo, agents, adapters_ok) = read(self.host(), |s| {
            let m = s.missions.get(mission_id).cloned();
            let r = m
                .as_ref()
                .and_then(|m| s.repositories.get(&m.repo_id).cloned());
            let mut a: Vec<MissionAgent> = s
                .mission_agents
                .values()
                .filter(|ma| ma.mission_id == mission_id && ma.enabled)
                .cloned()
                .collect();
            a.sort_by_key(|ma| (role_rank(ma.role), ma.id.clone()));
            let missing: Vec<String> = a
                .iter()
                .filter(|ma| {
                    s.agents
                        .get(&ma.agent_id)
                        .and_then(|ag| ag.adapter.as_ref())
                        .is_none()
                })
                .map(|ma| ma.agent_id.clone())
                .collect();
            (m, r, a, missing)
        });
        let mission = mission.ok_or_else(|| format!("unknown mission {mission_id}"))?;
        let repo = repo.ok_or_else(|| format!("unknown repository {}", mission.repo_id))?;
        let path = repo
            .path
            .as_deref()
            .map(git::expand_home)
            .ok_or_else(|| format!("repository {} has no local path", repo.name))?;
        if !adapters_ok.is_empty() {
            return Err(format!(
                "agents without an adapter: {}",
                adapters_ok.join(", ")
            ));
        }
        if agents.is_empty() {
            return Err("the mission has no enabled agents".into());
        }
        for ma in &agents {
            self.connected_agent_of(ma)?;
        }
        git2_check(&path, &mission.base_branch)?;
        Ok((mission, repo, agents, path))
    }

    fn worktree_dir(&self, mission_id: &str, name: &str) -> PathBuf {
        self.inner
            .config
            .data_dir
            .join("worktrees")
            .join(sanitize(mission_id))
            .join(sanitize(name))
    }

    /// Starts a mission. One that asks for a decision (`decision.state: pending`) is decided first: by the
    /// decision model through the relay when it asked for one and the relay offers it, else by the rules. An
    /// answer the model is not sure of stops here and waits for a person (`setTopology`). A decided mission with
    /// no agents gets its team seated on this node's connected agents; one that came with agents runs as given.
    async fn start_mission(&self, mission_id: &str, actor: &str) -> CmdResult {
        let mission = read(self.host(), |s| s.missions.get(mission_id).cloned())
            .ok_or_else(|| format!("unknown mission {mission_id}"))?;
        self.require_launch_owner(&mission, actor)?;
        if mission.archived_at.is_some() {
            return Err("the mission is archived".into());
        }
        if !matches!(
            mission.status,
            MissionStatus::Draft | MissionStatus::NeedsYou | MissionStatus::Working
        ) {
            return Err(format!("mission {mission_id} is {:?}", mission.status));
        }
        self.fetch_repository(&mission).await?;
        match mission.decision.as_ref().map(|d| (d.state, d.source)) {
            Some((DecisionState::Review, _)) => {
                return Err("choose how to run this mission first".into());
            }
            Some((DecisionState::Pending, source)) => {
                let roster = self.roster();
                if roster.is_empty() && !self.has_team(mission_id) {
                    return Err(NO_ROSTER.into());
                }
                let decision = self.decide_topology(&mission, source, roster.len()).await;
                if decision.state == DecisionState::Review {
                    self.ask_topology(&mission, &decision);
                    return Ok(());
                }
                self.assemble(&mission, &decision, &roster)?;
            }
            Some((DecisionState::Decided, _)) if !self.has_team(mission_id) => {
                let roster = self.roster();
                let decision = mission.decision.clone().unwrap_or_else(|| {
                    // Unreachable: this arm matched a decision.
                    Decision::pending(DecisionSource::Rules)
                });
                self.assemble(&mission, &decision, &roster)?;
            }
            _ => {}
        }
        self.launch(mission_id)
    }

    /// This node's connected agents that can take a role, in id order.
    fn roster(&self) -> Vec<RosterAgent> {
        let node = self.host().node_id();
        let mut roster = read(self.host(), |s| {
            s.agents
                .values()
                .filter(|a| {
                    a.adapter.is_some()
                        && a.status == AgentStatus::Connected
                        && a.node_id.as_deref().is_none_or(|n| n == node)
                })
                .map(|a| RosterAgent {
                    id: a.id.clone(),
                    name: a.name.clone(),
                })
                .collect::<Vec<_>>()
        });
        roster.sort_by(|a, b| a.id.cmp(&b.id));
        roster
    }

    fn has_team(&self, mission_id: &str) -> bool {
        read(self.host(), |s| {
            s.mission_agents
                .values()
                .any(|ma| ma.mission_id == mission_id && ma.enabled)
        })
    }

    /// Asks the decision model when the mission asked for it, and falls back to the rules on any failure: a
    /// mission never waits on the relay. The model's name is logged, never the goal.
    async fn decide_topology(
        &self,
        mission: &Mission,
        source: DecisionSource,
        agents: usize,
    ) -> Decision {
        let input = DecisionInput::new(&mission.goal, mission.spec.as_ref(), agents);
        if source == DecisionSource::Jev
            && let Some(gateway) = self.inner.config.llm_gateway.as_deref()
        {
            match gateway.decide(&input).await {
                Ok(answer) => {
                    tracing::info!(
                        mission = %mission.id,
                        topology = answer.topology.as_str(),
                        confidence = answer.confidence,
                        "topology decided by the decision model"
                    );
                    return decision_from(&answer, DecisionSource::Jev, &now_rfc3339());
                }
                Err(e) => {
                    tracing::info!(mission = %mission.id, error = %e, "decision model not used: deciding by rules");
                }
            }
        }
        decision_from(
            &decide_by_rules(&input),
            DecisionSource::Rules,
            &now_rfc3339(),
        )
    }

    /// Records a decision the model is not sure of and waits for a person to choose.
    fn ask_topology(&self, mission: &Mission, decision: &Decision) {
        self.emit(vec![
            OpBody::patch(
                EntityKind::Mission,
                &mission.id,
                [
                    ("decision", json!(decision)),
                    ("status", json!("needsYou")),
                    ("nodeId", json!(self.host().node_id())),
                ],
            ),
            OpBody::put(Task {
                id: topology_task_id(&mission.id),
                mission_id: mission.id.clone(),
                title: "Choose how to run this".into(),
                role: Role::Planner,
                mission_agent_id: None,
                column: TaskColumn::NeedsYou,
                note: None,
                merged_by: None,
                approval_id: None,
                order: 0,
            }),
        ]);
    }

    /// Writes a decided decision to the mission and, when it has no agents yet, seats its team.
    fn assemble(
        &self,
        mission: &Mission,
        decision: &Decision,
        roster: &[RosterAgent],
    ) -> CmdResult {
        let topology = decision
            .topology
            .ok_or_else(|| "the decision names no topology".to_string())?;
        let mut ops = Vec::new();
        if !self.has_team(&mission.id) {
            let seats = team_for(decision, roster);
            if seats.is_empty() {
                return Err(NO_ROSTER.into());
            }
            for (i, seat) in seats.iter().enumerate() {
                ops.push(OpBody::put(MissionAgent {
                    id: format!("{}-ma-{i}", mission.id),
                    mission_id: mission.id.clone(),
                    agent_id: seat.agent_id.clone(),
                    role: seat.role,
                    enabled: true,
                    status: MissionAgentStatus::Queued,
                    status_detail: None,
                    steered_by: None,
                    task: None,
                    started_at: None,
                    branch: None,
                    latest: vec![],
                    agent_type_id: None,
                    work_mode: mission.work_mode,
                }));
            }
        }
        ops.push(OpBody::patch(
            EntityKind::Mission,
            &mission.id,
            [
                ("decision", json!(decision)),
                ("topology", json!(topology)),
                ("mode", json!(topology.mode())),
            ],
        ));
        self.emit(ops);
        Ok(())
    }

    /// A person names the topology of a mission whose decision waits for them. The team is seated and the
    /// mission starts.
    async fn set_topology(&self, mission_id: &str, topology: Topology, actor: &str) -> CmdResult {
        let mission = self.editable_mission(mission_id, actor)?;
        self.require_launch_owner(&mission, actor)?;
        let before = mission
            .decision
            .as_ref()
            .filter(|d| d.state == DecisionState::Review)
            .ok_or_else(|| "this mission is not waiting for a topology".to_string())?;
        let roster = self.roster();
        if roster.is_empty() && !self.has_team(mission_id) {
            return Err(NO_ROSTER.into());
        }
        let input = DecisionInput::new(&mission.goal, mission.spec.as_ref(), roster.len());
        let decision = decision_by_person(topology, Some(before), &input, actor, &now_rfc3339());
        self.assemble(&mission, &decision, &roster)?;
        self.emit(vec![OpBody::patch(
            EntityKind::Task,
            topology_task_id(mission_id),
            [
                ("column", json!("done")),
                ("note", json!(topology.as_str())),
            ],
        )]);
        self.launch(mission_id)
    }

    /// On a node with a clone root (a cloud sandbox): clones the mission's repository when its folder under
    /// that root is not there yet, and fetches the mission's published branch (and base branch) so a
    /// handed-off mission resumes from its pushed commits instead of starting over from the default branch.
    async fn fetch_repository(&self, mission: &Mission) -> CmdResult {
        let Some(root) = self.inner.config.clone_root.clone() else {
            return Ok(());
        };
        let Some(repo) = read(self.host(), |s| {
            s.repositories.get(&mission.repo_id).cloned()
        }) else {
            return Ok(());
        };
        let Some(path) = repo.path.as_deref().map(git::expand_home) else {
            return Ok(());
        };
        let dest = git::clone_destination(&root, &path)?;
        let url = repo
            .remote_url
            .as_deref()
            .ok_or_else(|| format!("repository {} has no address to clone it from", repo.name))?;
        if !path.exists() {
            git::clone_remote(url, &dest, &repo.default_branch).await?;
        }
        // Keep the mission's base branch available locally for diffs and merges.
        if !mission.base_branch.is_empty()
            && mission.base_branch != repo.default_branch
            && !git::branch_exists(&dest, &mission.base_branch)
        {
            let _ = git::fetch_branch(&dest, url, &mission.base_branch).await;
        }
        // If this mission's branch was published to the remote (handoff from a laptop), fetch it into
        // refs/heads/<branch> so create_worktree reuses it. A brand-new mission's branch won't exist on
        // origin yet, which is fine.
        if !mission.branch.is_empty()
            && mission.branch != repo.default_branch
            && !git::branch_exists(&dest, &mission.branch)
        {
            match git::fetch_branch(&dest, url, &mission.branch).await {
                Ok(true) => {
                    tracing::info!(mission = %mission.id, branch = %mission.branch, "fetched mission branch");
                }
                Ok(false) => {}
                Err(e) => {
                    tracing::warn!(mission = %mission.id, branch = %mission.branch, error = %e, "could not fetch mission branch");
                }
            }
        }
        Ok(())
    }

    /// Runs a mission whose team is in place, in the engine of its shape.
    fn launch(&self, mission_id: &str) -> CmdResult {
        let (mission, repo, agents, path) = self.mission_context(mission_id)?;
        let shape = mission.shape(agents.len());
        if shape.parallel_builders() && !agents.iter().any(|a| a.role == Role::Builder) {
            return Err(format!("a {} needs at least one builder", shape.as_str()));
        }
        self.emit(vec![OpBody::patch(
            EntityKind::Mission,
            mission_id,
            [
                ("status", json!("working")),
                ("nodeId", json!(self.host().node_id())),
            ],
        )]);
        let o = self.clone();
        tokio::spawn(async move {
            let r = match shape {
                Topology::Solo | Topology::Pipeline => {
                    o.run_split(&mission, &repo, &agents, &path).await
                }
                Topology::Race => o.run_race(&mission, &repo, &agents, &path).await,
                Topology::Loop => o.run_loop(&mission, &agents, &path).await,
                Topology::Swarm => o.run_swarm(&mission, &agents, &path).await,
            };
            if let Err(e) = r {
                if e == HALTED {
                    tracing::info!(mission = %mission.id, "mission stopped: archived or deleted");
                    return;
                }
                if e == DISCONNECTED {
                    // The agent's own message in the thread says what happened and what to do.
                    tracing::info!(mission = %mission.id, "mission stopped: an agent was disconnected");
                    o.emit(vec![OpBody::patch(
                        EntityKind::Mission,
                        &mission.id,
                        [("status", json!("needsYou"))],
                    )]);
                    return;
                }
                tracing::warn!(mission = %mission.id, error = %e, "mission failed");
                let author = agents.first().map(|a| a.id.clone()).unwrap_or_default();
                o.emit(vec![
                    OpBody::put(Message {
                        id: format!("msg-{}", ulid_suffix()),
                        mission_id: mission.id.clone(),
                        author: Author::Agent {
                            mission_agent_id: author,
                        },
                        steering: None,
                        to: None,
                        body: format!("The mission stopped: {e}"),
                        plan: vec![],
                        log: vec![],
                        approval_id: None,
                        at: now_rfc3339(),
                        side: None,
                    }),
                    OpBody::patch(
                        EntityKind::Mission,
                        &mission.id,
                        [("status", json!("needsYou"))],
                    ),
                ]);
            }
        });
        Ok(())
    }

    fn new_task(
        &self,
        mission: &Mission,
        ma: Option<&MissionAgent>,
        role: Role,
        title: String,
        column: TaskColumn,
        order: i64,
    ) -> String {
        let id = format!("t-{}", ulid_suffix());
        self.emit(vec![OpBody::put(Task {
            id: id.clone(),
            mission_id: mission.id.clone(),
            title,
            role,
            mission_agent_id: ma.map(|m| m.id.clone()),
            column,
            note: None,
            merged_by: None,
            approval_id: None,
            order,
        })]);
        id
    }

    async fn run_split(
        &self,
        mission: &Mission,
        _repo: &Repository,
        agents: &[MissionAgent],
        path: &std::path::Path,
    ) -> CmdResult {
        let worktree = self.mission_worktree(mission, agents.iter(), path).await?;

        let mut plan_text = String::new();
        let mut order = 1;
        if let Some(planner) = agents.iter().find(|a| a.role == Role::Planner) {
            let title = planner
                .task
                .clone()
                .unwrap_or_else(|| format!("Plan: {}", mission.title));
            let task = self.new_task(
                mission,
                Some(planner),
                Role::Planner,
                title,
                TaskColumn::Queued,
                order,
            );
            order += 1;
            let text = self
                .run_turn(
                    planner,
                    &prompt_for(Role::Planner, mission, ""),
                    &worktree,
                    Some(&task),
                )
                .await?;
            let (_, plan) = self.take_turn_text(&planner.id);
            plan_text = render_plan(&plan, &text);
        }
        let workers: Vec<&MissionAgent> =
            agents.iter().filter(|a| a.role != Role::Planner).collect();
        let mut queue = Vec::new();
        for ma in &workers {
            let title = ma
                .task
                .clone()
                .unwrap_or_else(|| default_task_title(ma.role, &mission.title));
            let task = self.new_task(mission, Some(ma), ma.role, title, TaskColumn::Queued, order);
            order += 1;
            queue.push(((*ma).clone(), task));
        }
        let mut result_agent = agents.first().map(|a| a.id.clone()).unwrap_or_default();
        for (ma, task) in queue {
            if ma.role == Role::Reviewer {
                // Commit first so the reviewer sees the full diff.
                let (wt, msg) = (worktree.clone(), format!("astra: {}", mission.title));
                blocking(move || git::commit_all(&wt, &msg).map_err(|e| e.to_string())).await?;
            } else if ma.role == Role::Builder {
                result_agent = ma.id.clone();
            }
            self.run_turn(
                &ma,
                &prompt_for(ma.role, mission, &plan_text),
                &worktree,
                Some(&task),
            )
            .await?;
        }

        self.finish_single(mission, path, &worktree, result_agent, order, None)
            .await
    }

    /// The mission's own worktree, on the mission branch, and that branch written to the agents who work in it.
    async fn mission_worktree<'a>(
        &self,
        mission: &Mission,
        agents: impl Iterator<Item = &'a MissionAgent>,
        path: &std::path::Path,
    ) -> Result<PathBuf, String> {
        let (p, base, branch, d) = (
            path.to_path_buf(),
            mission.base_branch.clone(),
            mission.branch.clone(),
            self.worktree_dir(&mission.id, "main"),
        );
        let worktree = blocking(move || {
            git::create_worktree(&p, &base, &branch, &d).map_err(|e| e.to_string())
        })
        .await?;
        self.emit(
            agents
                .map(|a| {
                    OpBody::patch(
                        EntityKind::MissionAgent,
                        &a.id,
                        [("branch", json!(mission.branch))],
                    )
                })
                .collect(),
        );
        Ok(worktree)
    }

    /// Ends a mission that has one result: commits what is in its worktree, writes the result and asks a person
    /// to review and merge. `note` is what that person should know first.
    async fn finish_single(
        &self,
        mission: &Mission,
        path: &std::path::Path,
        worktree: &std::path::Path,
        result_agent: String,
        order: i64,
        note: Option<String>,
    ) -> CmdResult {
        let (wt, msg) = (worktree.to_path_buf(), format!("astra: {}", mission.title));
        blocking(move || git::commit_all(&wt, &msg).map_err(|e| e.to_string())).await?;
        let (p, base, branch) = (
            path.to_path_buf(),
            mission.base_branch.clone(),
            mission.branch.clone(),
        );
        let (stats, diff) =
            blocking(move || git::diff_branch(&p, &base, &branch).map_err(|e| e.to_string()))
                .await?;
        self.emit(vec![
            OpBody::put(MissionResult {
                id: format!("res-{}", mission.id),
                mission_id: mission.id.clone(),
                label: "A".into(),
                mission_agent_id: result_agent,
                branch: mission.branch.clone(),
                stats,
                checks: Checks::None,
                reviewer_pick: false,
                diff,
            }),
            OpBody::patch(
                EntityKind::Mission,
                &mission.id,
                [("stats", json!(stats)), ("status", json!("needsYou"))],
            ),
        ]);
        let task = self.new_task(
            mission,
            None,
            Role::Reviewer,
            format!("Review and merge {}", mission.short_name),
            TaskColumn::NeedsYou,
            order,
        );
        if let Some(note) = note {
            self.emit(vec![OpBody::patch(
                EntityKind::Task,
                &task,
                [("note", json!(note))],
            )]);
        }
        Ok(())
    }

    /// A review loop: the builder makes the change, the reviewer answers `Verdict: pass` or `Verdict: changes`,
    /// and on `changes` the builder gets the review and goes again, at most `LOOP_ROUNDS` times. A review with
    /// no verdict ends the loop, so a person looks rather than the agents going round. Without a reviewer the
    /// builder runs once.
    async fn run_loop(
        &self,
        mission: &Mission,
        agents: &[MissionAgent],
        path: &std::path::Path,
    ) -> CmdResult {
        let worktree = self.mission_worktree(mission, agents.iter(), path).await?;
        let builder = agents
            .iter()
            .find(|a| a.role == Role::Builder)
            .or_else(|| agents.first())
            .ok_or_else(|| "the mission has no enabled agents".to_string())?;
        let reviewer = agents
            .iter()
            .find(|a| a.role == Role::Reviewer && a.id != builder.id);
        let mut order = 1;
        let mut notes = String::new();
        let mut open = false;
        for round in 1..=LOOP_ROUNDS {
            let detail = format!("round {round} of {LOOP_ROUNDS}");
            let (title, prompt) = if round == 1 {
                (
                    builder
                        .task
                        .clone()
                        .unwrap_or_else(|| mission.title.clone()),
                    prompt_for(Role::Builder, mission, ""),
                )
            } else {
                (
                    format!("Round {round}: address the review"),
                    rework_prompt(mission, &notes),
                )
            };
            let task = self.new_task(
                mission,
                Some(builder),
                Role::Builder,
                title,
                TaskColumn::Queued,
                order,
            );
            order += 1;
            self.run_turn_as(builder, &prompt, &worktree, Some(&task), Some(&detail))
                .await?;
            let Some(reviewer) = reviewer else { break };
            let (wt, msg) = (worktree.clone(), format!("astra: {}", mission.title));
            blocking(move || git::commit_all(&wt, &msg).map_err(|e| e.to_string())).await?;
            let title = if round == 1 {
                reviewer
                    .task
                    .clone()
                    .unwrap_or_else(|| format!("Review: {}", mission.title))
            } else {
                format!("Round {round}: review")
            };
            let task = self.new_task(
                mission,
                Some(reviewer),
                Role::Reviewer,
                title,
                TaskColumn::Queued,
                order,
            );
            order += 1;
            let review = self
                .run_turn_as(
                    reviewer,
                    &loop_review_prompt(mission, round),
                    &worktree,
                    Some(&task),
                    Some(&detail),
                )
                .await?;
            open = parse_verdict(&review) == Some(false);
            if !open {
                break;
            }
            notes = review;
        }
        let note =
            open.then(|| format!("The reviewer still asks for changes after {LOOP_ROUNDS} rounds"));
        self.finish_single(mission, path, &worktree, builder.id.clone(), order, note)
            .await
    }

    /// A swarm: the planner cuts the work into one slice per builder, the builders work their slices at the
    /// same time on branches of their own (`<branch>-a`, `-b`, ...), each branch is merged into the mission
    /// branch, and the tester and reviewer then work on the merged tree. One result, on the mission branch. A
    /// slice that fails or does not merge stops the mission for a person; its branch keeps the work.
    async fn run_swarm(
        &self,
        mission: &Mission,
        agents: &[MissionAgent],
        path: &std::path::Path,
    ) -> CmdResult {
        let worktree = self
            .mission_worktree(
                mission,
                agents.iter().filter(|a| a.role != Role::Builder),
                path,
            )
            .await?;
        let builders: Vec<&MissionAgent> =
            agents.iter().filter(|a| a.role == Role::Builder).collect();
        let labels: Vec<String> = (0..builders.len()).map(label_for).collect();

        let mut order = 1;
        let mut plan_text = String::new();
        if let Some(planner) = agents.iter().find(|a| a.role == Role::Planner) {
            let title = planner
                .task
                .clone()
                .unwrap_or_else(|| format!("Slice: {}", mission.title));
            let task = self.new_task(
                mission,
                Some(planner),
                Role::Planner,
                title,
                TaskColumn::Queued,
                order,
            );
            order += 1;
            let text = self
                .run_turn(
                    planner,
                    &swarm_plan_prompt(mission, &labels),
                    &worktree,
                    Some(&task),
                )
                .await?;
            let (_, plan) = self.take_turn_text(&planner.id);
            // The slices are read from what the planner wrote; a plan tool's steps come first when it used one.
            plan_text = match render_plan(&plan, "") {
                steps if steps.is_empty() => text.trim().to_string(),
                steps => format!("{steps}\n\n{}", text.trim()),
            };
        }
        let slices = parse_slices(&plan_text, &labels);

        let mut runs = Vec::new();
        let mut entries = Vec::new();
        for (ma, label) in builders.iter().zip(&labels) {
            let branch = format!("{}-{}", mission.branch, label.to_lowercase());
            let (p, base, b, d) = (
                path.to_path_buf(),
                mission.base_branch.clone(),
                branch.clone(),
                self.worktree_dir(&mission.id, label),
            );
            let wt = blocking(move || {
                git::create_worktree(&p, &base, &b, &d).map_err(|e| e.to_string())
            })
            .await?;
            self.emit(vec![OpBody::patch(
                EntityKind::MissionAgent,
                &ma.id,
                [("branch", json!(branch))],
            )]);
            let slice = slices.get(label).cloned();
            let title = ma.task.clone().unwrap_or_else(|| match &slice {
                Some(text) => format!("Slice {label}: {}", clip(text, 80)),
                None => format!("Slice {label}: {}", mission.title),
            });
            let task = self.new_task(
                mission,
                Some(ma),
                Role::Builder,
                title,
                TaskColumn::Queued,
                order,
            );
            order += 1;
            entries.push((label.clone(), branch, wt.clone()));
            let o = self.clone();
            let ma = (*ma).clone();
            let prompt = slice_prompt(mission, &plan_text, label, slice.as_deref(), labels.len());
            let detail = format!("slice {label}");
            runs.push(async move {
                o.run_turn_as(&ma, &prompt, &wt, Some(&task), Some(&detail))
                    .await
            });
        }
        let outcomes = futures::future::join_all(runs).await;
        if self.is_halted(&mission.id) {
            return Err(HALTED.into());
        }
        for ((label, _, _), outcome) in entries.iter().zip(&outcomes) {
            match outcome {
                Ok(_) => {}
                Err(e) if e == HALTED || e == DISCONNECTED => return Err(e.clone()),
                Err(e) => return Err(format!("slice {label} did not finish ({e})")),
            }
        }

        // Whatever the planner left in the mission's worktree is committed first, so the merges start clean.
        let (wt, msg) = (worktree.clone(), format!("astra: {}", mission.title));
        blocking(move || git::commit_all(&wt, &msg).map_err(|e| e.to_string())).await?;
        for (label, branch, wt) in &entries {
            let (w, msg) = (
                wt.clone(),
                format!("astra: {} (slice {label})", mission.title),
            );
            blocking(move || git::commit_all(&w, &msg).map_err(|e| e.to_string())).await?;
            // Merged in the mission's worktree, where the mission branch is checked out, so its files follow.
            let (w, b, into, msg) = (
                worktree.clone(),
                branch.clone(),
                mission.branch.clone(),
                format!("astra: merge slice {label}"),
            );
            let merged = blocking(move || Ok(git::merge_branch(&w, &b, &into, &msg))).await?;
            match merged {
                Ok(_) => {}
                Err(git::GitError::Conflict { .. }) => {
                    return Err(format!(
                        "slice {label} conflicts with the slices merged before it. Its work is on {branch}: \
                         merge it into {} by hand, or start a mission to resolve the conflict",
                        mission.branch
                    ));
                }
                Err(e) => return Err(format!("slice {label} could not be merged ({e})")),
            }
        }

        let mut result_agent = builders
            .first()
            .map(|a| a.id.clone())
            .or_else(|| agents.first().map(|a| a.id.clone()))
            .unwrap_or_default();
        if builders.is_empty()
            && let Some(first) = agents.iter().find(|a| a.role != Role::Planner)
        {
            result_agent = first.id.clone();
        }
        let after: Vec<&MissionAgent> = agents
            .iter()
            .filter(|a| !matches!(a.role, Role::Planner | Role::Builder))
            .collect();
        let mut queue = Vec::new();
        for ma in after {
            let title = ma
                .task
                .clone()
                .unwrap_or_else(|| default_task_title(ma.role, &mission.title));
            let task = self.new_task(mission, Some(ma), ma.role, title, TaskColumn::Queued, order);
            order += 1;
            queue.push((ma.clone(), task));
        }
        for (ma, task) in queue {
            if ma.role == Role::Reviewer {
                let (wt, msg) = (worktree.clone(), format!("astra: {}", mission.title));
                blocking(move || git::commit_all(&wt, &msg).map_err(|e| e.to_string())).await?;
            }
            self.run_turn(
                &ma,
                &prompt_for(ma.role, mission, &plan_text),
                &worktree,
                Some(&task),
            )
            .await?;
        }
        self.finish_single(mission, path, &worktree, result_agent, order, None)
            .await
    }

    async fn run_race(
        &self,
        mission: &Mission,
        _repo: &Repository,
        agents: &[MissionAgent],
        path: &std::path::Path,
    ) -> CmdResult {
        let builders: Vec<&MissionAgent> =
            agents.iter().filter(|a| a.role == Role::Builder).collect();
        let mut runs = Vec::new();
        let mut entries = Vec::new();
        for (i, ma) in builders.iter().enumerate() {
            let label = label_for(i);
            let branch = format!("{}-{}", mission.branch, label.to_lowercase());
            let dir = self.worktree_dir(&mission.id, &label);
            let (p, base, b, d) = (
                path.to_path_buf(),
                mission.base_branch.clone(),
                branch.clone(),
                dir,
            );
            let wt = blocking(move || {
                git::create_worktree(&p, &base, &b, &d).map_err(|e| e.to_string())
            })
            .await?;
            self.emit(vec![OpBody::patch(
                EntityKind::MissionAgent,
                &ma.id,
                [("branch", json!(branch))],
            )]);
            let title = ma.task.clone().unwrap_or_else(|| mission.title.clone());
            let task = self.new_task(
                mission,
                Some(ma),
                Role::Builder,
                title,
                TaskColumn::Queued,
                i as i64 + 1,
            );
            entries.push(((*ma).clone(), label, branch, wt.clone()));
            let o = self.clone();
            let ma = (*ma).clone();
            let prompt = prompt_for(Role::Builder, mission, "");
            runs.push(async move { o.run_turn(&ma, &prompt, &wt, Some(&task)).await });
        }
        let outcomes = futures::future::join_all(runs).await;
        if self.is_halted(&mission.id) {
            return Err(HALTED.into());
        }

        let mut results = Vec::new();
        for ((ma, label, branch, wt), outcome) in entries.into_iter().zip(outcomes) {
            if let Err(e) = outcome {
                tracing::warn!(agent = %ma.id, error = %e, "race builder failed");
                continue;
            }
            let msg = format!("astra: {} ({label})", mission.title);
            let w = wt.clone();
            blocking(move || git::commit_all(&w, &msg).map_err(|e| e.to_string())).await?;
            let (p, base, b) = (
                path.to_path_buf(),
                mission.base_branch.clone(),
                branch.clone(),
            );
            let (stats, diff) =
                blocking(move || git::diff_branch(&p, &base, &b).map_err(|e| e.to_string()))
                    .await?;
            let r = MissionResult {
                id: format!("res-{}-{}", mission.id, label.to_lowercase()),
                mission_id: mission.id.clone(),
                label,
                mission_agent_id: ma.id.clone(),
                branch,
                stats,
                checks: Checks::None,
                reviewer_pick: false,
                diff,
            };
            self.emit(vec![OpBody::put(r.clone())]);
            results.push(r);
        }
        if results.is_empty() {
            return Err("every builder failed".into());
        }

        if let Some(reviewer) = agents.iter().find(|a| a.role == Role::Reviewer) {
            let dir = self.worktree_dir(&mission.id, "review");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let title = reviewer
                .task
                .clone()
                .unwrap_or_else(|| format!("Compare the {} results", results.len()));
            let task = self.new_task(
                mission,
                Some(reviewer),
                Role::Reviewer,
                title,
                TaskColumn::Queued,
                results.len() as i64 + 1,
            );
            let prompt = review_prompt(mission, &results);
            match self.run_turn(reviewer, &prompt, &dir, Some(&task)).await {
                Ok(text) => {
                    let labels: Vec<String> = results.iter().map(|r| r.label.clone()).collect();
                    if let Some(pick) = parse_pick(&text, &labels)
                        && let Some(r) = results.iter().find(|r| r.label == pick)
                    {
                        self.emit(vec![OpBody::patch(
                            EntityKind::Result,
                            &r.id,
                            [("reviewerPick", json!(true))],
                        )]);
                    }
                }
                Err(e) => tracing::warn!(error = %e, "reviewer failed"),
            }
        }
        self.new_task(
            mission,
            None,
            Role::Reviewer,
            format!("Pick one of {} results", results.len()),
            TaskColumn::NeedsYou,
            results.len() as i64 + 2,
        );
        self.emit(vec![OpBody::patch(
            EntityKind::Mission,
            &mission.id,
            [("status", json!("needsYou"))],
        )]);
        Ok(())
    }

    async fn merge(&self, result_id: &str, actor: &str) -> CmdResult {
        let (result, mission, repo, others, tasks, allowed) = read(self.host(), |s| {
            let r = s.results.get(result_id).cloned();
            let m = r
                .as_ref()
                .and_then(|r| s.missions.get(&r.mission_id).cloned());
            let repo = m
                .as_ref()
                .and_then(|m| s.repositories.get(&m.repo_id).cloned());
            let others: Vec<String> = r
                .as_ref()
                .map(|r| {
                    s.results
                        .values()
                        .filter(|o| o.mission_id == r.mission_id && o.id != r.id)
                        .map(|o| o.branch.clone())
                        .collect()
                })
                .unwrap_or_default();
            let tasks: Vec<String> = r
                .as_ref()
                .map(|r| {
                    s.tasks
                        .values()
                        .filter(|t| {
                            t.mission_id == r.mission_id
                                && t.column == TaskColumn::NeedsYou
                                && t.approval_id.is_none()
                        })
                        .map(|t| t.id.clone())
                        .collect()
                })
                .unwrap_or_default();
            let allowed = r
                .as_ref()
                .is_some_and(|r| may_decide(s, &r.mission_id, actor, None));
            (r, m, repo, others, tasks, allowed)
        });
        let result = result.ok_or_else(|| format!("unknown result {result_id}"))?;
        let mission = mission.ok_or_else(|| format!("unknown mission {}", result.mission_id))?;
        let repo = repo.ok_or_else(|| format!("unknown repository {}", mission.repo_id))?;
        if !allowed {
            return Err(format!("{actor} may not merge in mission {}", mission.id));
        }
        if mission.status == MissionStatus::Merged {
            return Err(format!("mission {} is already merged", mission.id));
        }
        let path = repo
            .path
            .as_deref()
            .map(git::expand_home)
            .ok_or_else(|| format!("repository {} has no local path", repo.name))?;

        // Stop the mission's agents and remove its worktrees (branches are kept).
        let live: Vec<String> = self
            .inner
            .agents
            .lock()
            .map(|a| {
                a.iter()
                    .filter(|(_, l)| l.mission_id == mission.id)
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default();
        for id in live {
            if let Some(l) = self
                .inner
                .agents
                .lock()
                .ok()
                .and_then(|mut a| a.remove(&id))
            {
                let _ = l.control.send(AgentControl::Cancel);
            }
        }
        let message = format!(
            "Merge {} (mission {}: {})",
            result.branch, mission.number, mission.title
        );
        let (p, b, into) = (
            path.clone(),
            result.branch.clone(),
            mission.base_branch.clone(),
        );
        blocking(move || git::merge_branch(&p, &b, &into, &message).map_err(|e| e.to_string()))
            .await?;
        let wt_root = self
            .inner
            .config
            .data_dir
            .join("worktrees")
            .join(sanitize(&mission.id));
        let p = path.clone();
        let _ = blocking(move || -> Result<(), String> {
            if let Ok(rd) = std::fs::read_dir(&wt_root) {
                for e in rd.flatten() {
                    let _ = git::remove_worktree(&p, &e.path());
                }
            }
            let _ = std::fs::remove_dir_all(&wt_root);
            Ok(())
        })
        .await;

        let mut ops = vec![
            OpBody::put(Merge {
                id: mission.id.clone(),
                mission_id: mission.id.clone(),
                result_id: Some(result.id.clone()),
                into: format!("{} · {}", repo.name, mission.base_branch),
                stats: result.stats,
                checks: result.checks,
                approved_by: actor.into(),
                note: None,
                kept_branches: others,
                at: now_rfc3339(),
            }),
            OpBody::patch(
                EntityKind::Mission,
                &mission.id,
                [("status", json!("merged")), ("stats", json!(result.stats))],
            ),
        ];
        for t in tasks {
            ops.push(OpBody::patch(
                EntityKind::Task,
                t,
                [("column", json!("done")), ("mergedBy", json!(actor))],
            ));
        }
        self.emit(ops);
        Ok(())
    }
}

/// The approver given to each agent session.
struct MissionApprover {
    orch: Orchestrator,
    mission_id: String,
    ma_id: String,
}

#[async_trait::async_trait]
impl Approver for MissionApprover {
    async fn request(&self, req: PermissionRequest) -> bool {
        // Kept to planning or chat: refused without asking anyone.
        if self.read_only() {
            self.orch
                .logs_for(&self.ma_id)
                .push(format!("refused (read-only): {}", req.prompt));
            return false;
        }
        self.orch
            .request_approval(&self.mission_id, &self.ma_id, req)
            .await
    }

    fn read_only(&self) -> bool {
        self.orch.work_mode(&self.ma_id).read_only()
    }
}

/// A turn's text in the agent's work mode: as it is to build; with a note first that keeps it to planning or chat.
/// The note is what keeps an agent Astra can't refuse tools to (a plain command) from changing things.
fn with_work_mode(mode: WorkMode, text: &str) -> String {
    match mode {
        WorkMode::Build => text.to_string(),
        WorkMode::Plan => format!("{PLAN_ONLY_NOTE}\n\n{text}"),
        WorkMode::Chat => format!("{CHAT_ONLY_NOTE}\n\n{text}"),
    }
}

/// Put before every turn of an agent kept to planning.
const PLAN_ONLY_NOTE: &str = "[Astra: plan only] Do not change anything: no file edits, no commands that \
modify the repository. Read the code you need, then answer with a concrete plan: the steps, the files each \
touches, and the risks. Astra refuses every edit and command until people switch you back to build.";

/// Put before every turn of an agent kept to chat.
const CHAT_ONLY_NOTE: &str = "[Astra: chat only] Do not change anything: no file edits, no commands. Answer \
in conversation, reading files only when you need them to answer. Astra refuses every edit and command until \
people switch you back to build.";

/// The approver of side sessions: refuses everything, and asks nobody.
struct DenyAll;

#[async_trait::async_trait]
impl Approver for DenyAll {
    async fn request(&self, _req: PermissionRequest) -> bool {
        false
    }
}

/// Removes a directory when dropped, unless it is already gone (a backstop for side sessions).
struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

/// How a mission agent answers side questions in its own session.
struct SideSnapshot {
    adapter: Adapter,
    role: Role,
    /// The repository's local path on this node.
    repo: Option<PathBuf>,
    /// Branches to snapshot, the first that exists: the agent's, the mission's, its base.
    revs: Vec<String>,
}

/// What a mission agent says in its thread when its agent is disconnected under it.
fn disconnected_message(agent: &str) -> String {
    format!(
        "Stopped: {agent} was disconnected from Astra. Connect it again or switch this role to another agent, \
         then send a message to carry on."
    )
}

/// A side session for this agent, or `None` when it has no adapter or is built in (the model answers then).
fn side_snapshot(s: &State, mission: &Mission, ma: &MissionAgent) -> Option<SideSnapshot> {
    let agent = s.agents.get(&ma.agent_id)?;
    let adapter = adapters::resolve(agent.adapter.clone()?);
    // A disconnected agent is never started, not even to answer on the side.
    if matches!(adapter, Adapter::Builtin { .. }) || agent.status == AgentStatus::NotConnected {
        return None;
    }
    let repo = s
        .repositories
        .get(&mission.repo_id)
        .and_then(|r| r.path.as_deref())
        .map(git::expand_home);
    let revs = ma
        .branch
        .iter()
        .chain([&mission.branch, &mission.base_branch])
        .filter(|b| !b.is_empty())
        .cloned()
        .collect();
    Some(SideSnapshot {
        adapter,
        role: ma.role,
        repo,
        revs,
    })
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

fn git2_check(path: &std::path::Path, base: &str) -> Result<(), String> {
    if !git::branch_exists(path, base) {
        return Err(format!(
            "{} is not a git repository with branch {base}",
            path.display()
        ));
    }
    Ok(())
}

/// The system prompt for side questions answered by one model call.
const SIDE_SYSTEM: &str = "You answer a side question about a coding mission in Astra, asked in a side chat next to \
the mission's main thread. The mission's agents keep working and never see this side chat. You are read-only: you \
cannot read files, run commands, message the agents or take any other action, so never offer to. Answer from the \
mission context you are given, concisely and plainly. If the context does not tell, say so instead of guessing.";
/// What a mission agent is told when it answers a side question in its own separate session.
const SIDE_AGENT_SYSTEM: &str = "You answer a side question about a coding mission in Astra, asked in a side chat \
next to the mission's main thread. This is a separate session: your work on the mission carries on elsewhere and \
never sees this side chat. You may read files in your working directory, a snapshot of your branch's last commit, \
to answer. This session is read-only: anything you change there is thrown away, and every command and permission \
request is refused, so do not try to change anything, and never offer to. Answer in text, concisely and plainly, \
from the mission context below and what you read. If neither tells, say so instead of guessing.";
/// How long a side question may take.
const SIDE_TIMEOUT: Duration = Duration::from_secs(180);
/// How long a side session may take to end once cancelled, before its directory is removed.
const SIDE_STOP_WAIT: Duration = Duration::from_secs(5);
/// Main-thread messages included in a side question's context.
const SIDE_CONTEXT_MESSAGES: usize = 30;

/// Who answers a side question not addressed to an agent: the planner, else the first enabled agent.
fn side_answerer(s: &State, mission_id: &str) -> Option<String> {
    let mut agents: Vec<&MissionAgent> = s
        .mission_agents
        .values()
        .filter(|m| m.mission_id == mission_id)
        .collect();
    agents.sort_by_key(|m| (!m.enabled, m.role != Role::Planner, role_rank(m.role)));
    agents.first().map(|m| m.id.clone())
}

pub(crate) fn role_title(r: Role) -> &'static str {
    match r {
        Role::Planner => "Planner",
        Role::Builder => "Builder",
        Role::Tester => "Tester",
        Role::Writer => "Writer",
        Role::Reviewer => "Reviewer",
    }
}

pub(crate) fn author_name(s: &State, author: &Author) -> String {
    match author {
        Author::Person { person_id } => s
            .people
            .get(person_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| person_id.clone()),
        Author::Agent { mission_agent_id } => match s.mission_agents.get(mission_agent_id) {
            Some(ma) => match s.agents.get(&ma.agent_id) {
                Some(a) => format!("{} ({})", role_title(ma.role), a.name),
                None => role_title(ma.role).to_string(),
            },
            None => "Agent".into(),
        },
    }
}

pub(crate) fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text.to_string(),
    }
}

/// One thread message as context lines: `Name: body`, then its plan and activity in brief.
pub(crate) fn side_line(s: &State, m: &Message) -> String {
    let mut line = format!("{}: {}", author_name(s, &m.author), clip(&m.body, 1200));
    if !m.plan.is_empty() {
        let plan: Vec<String> = m
            .plan
            .iter()
            .enumerate()
            .map(|(i, p)| format!("{}. {}", i + 1, clip(&p.text, 160)))
            .collect();
        line.push_str(&format!("\n  plan: {}", plan.join("; ")));
    }
    if !m.log.is_empty() {
        let shown: Vec<String> = m
            .log
            .iter()
            .take(8)
            .map(|l| format!("{} {}", l.verb, clip(&l.target, 120)))
            .collect();
        let more = m.log.len().saturating_sub(shown.len());
        let more = if more > 0 {
            format!(" (+{more} more)")
        } else {
            String::new()
        };
        line.push_str(&format!("\n  activity: {}{more}", shown.join("; ")));
    }
    line
}

/// The one-shot prompt for a side question: the mission, its agents, the recent main thread, this side thread
/// so far and the question.
fn side_prompt(s: &State, mission: &Mission, side: &str, question: &str, asker: &str) -> String {
    let mut thread: Vec<&Message> = s
        .messages
        .values()
        .filter(|m| m.mission_id == mission.id)
        .collect();
    thread.sort_by(|a, b| (&a.at, &a.id).cmp(&(&b.at, &b.id)));
    let main: Vec<&Message> = thread
        .iter()
        .copied()
        .filter(|m| m.side.is_none())
        .collect();
    let main = &main[main.len().saturating_sub(SIDE_CONTEXT_MESSAGES)..];
    let mut earlier: Vec<&Message> = thread
        .iter()
        .copied()
        .filter(|m| m.side.as_deref() == Some(side))
        .collect();
    // The client puts the question itself before the command; it is quoted below instead.
    if let Some(i) = earlier.iter().rposition(|m| {
        matches!(&m.author, Author::Person { .. }) && m.body.trim() == question.trim()
    }) {
        earlier.remove(i);
    }

    let status = serde_json::to_value(mission.status)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    let mut out = format!(
        "Mission #{}: {}\nGoal: {}\nStatus: {status}\n",
        mission.number, mission.title, mission.goal
    );
    let mut agents: Vec<&MissionAgent> = s
        .mission_agents
        .values()
        .filter(|m| m.mission_id == mission.id && m.enabled)
        .collect();
    agents.sort_by_key(|m| (role_rank(m.role), m.id.clone()));
    if !agents.is_empty() {
        out.push_str("\nAgents:\n");
        for ma in agents {
            let status = serde_json::to_value(ma.status)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            out.push_str(&format!(
                "- {}: {status}",
                author_name(
                    s,
                    &Author::Agent {
                        mission_agent_id: ma.id.clone()
                    }
                )
            ));
            if let Some(task) = &ma.task {
                out.push_str(&format!(", on: {}", clip(task, 200)));
            }
            if let Some(detail) = &ma.status_detail {
                out.push_str(&format!(" ({})", clip(detail, 200)));
            }
            out.push('\n');
        }
    }
    out.push_str("\nMain thread, oldest first:\n");
    if main.is_empty() {
        out.push_str("(no messages yet)\n");
    }
    for m in main {
        out.push_str(&side_line(s, m));
        out.push('\n');
    }
    if !earlier.is_empty() {
        out.push_str("\nThis side chat so far:\n");
        for m in earlier {
            out.push_str(&side_line(s, m));
            out.push('\n');
        }
    }
    let asker = s
        .people
        .get(asker)
        .map(|p| p.name.clone())
        .unwrap_or_else(|| asker.to_string());
    out.push_str(&format!(
        "\nSide question from {asker}:\n{}",
        question.trim()
    ));
    out
}

pub(crate) fn role_rank(r: Role) -> u8 {
    match r {
        Role::Planner => 0,
        Role::Builder => 1,
        Role::Tester => 2,
        Role::Writer => 3,
        Role::Reviewer => 4,
    }
}

fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// `A`, `B`, ... `Z`, `AA`, ...
pub fn label_for(i: usize) -> String {
    let mut n = i;
    let mut s = String::new();
    loop {
        s.insert(0, (b'A' + (n % 26) as u8) as char);
        if n < 26 {
            break;
        }
        n = n / 26 - 1;
    }
    s
}

fn default_task_title(role: Role, title: &str) -> String {
    match role {
        Role::Planner => format!("Plan: {title}"),
        Role::Builder => title.to_string(),
        Role::Tester => format!("Test: {title}"),
        Role::Reviewer => format!("Review: {title}"),
        Role::Writer => format!("Document: {title}"),
    }
}

fn render_plan(plan: &[PlanStep], text: &str) -> String {
    if plan.is_empty() {
        return text.trim().to_string();
    }
    plan.iter()
        .enumerate()
        .map(|(i, p)| format!("{}. {}", i + 1, p.text))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The mission's spec as it is put in a brief: what must be true when the work is done, and what must hold
/// throughout. Empty when the mission has none.
fn spec_brief(mission: &Mission) -> String {
    let Some(spec) = mission.spec.as_ref().filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let mut out = String::new();
    for (heading, lines) in [
        ("Done when", &spec.done_when),
        ("Constraints", &spec.constraints),
    ] {
        if lines.is_empty() {
            continue;
        }
        out.push_str(&format!("\n\n{heading}:"));
        for line in lines {
            out.push_str(&format!("\n- {line}"));
        }
    }
    out
}

/// The prompt for a role.
pub fn prompt_for(role: Role, mission: &Mission, plan: &str) -> String {
    let plan = if plan.is_empty() {
        String::new()
    } else {
        format!("\n\nThe plan:\n{plan}")
    };
    let goal = format!("Goal: {}{}", mission.goal, spec_brief(mission));
    match role {
        Role::Planner => format!(
            "{goal}\n\nYou are the planner. Read the code and write a short, numbered plan that the builder, tester \
             and reviewer will follow. Do not change files."
        ),
        Role::Builder => {
            format!("{goal}{plan}\n\nYou are the builder. Make the change in this worktree.")
        }
        Role::Tester => format!(
            "{goal}{plan}\n\nYou are the tester. Add or run tests for the change and fix what fails."
        ),
        Role::Writer => {
            format!("{goal}{plan}\n\nYou are the writer. Update the documentation for the change.")
        }
        Role::Reviewer => format!(
            "{goal}{plan}\n\nYou are the reviewer. Review the change on this branch and point out problems."
        ),
    }
}

/// The reviewer's brief in a review loop. Its last line is what `parse_verdict` reads.
fn loop_review_prompt(mission: &Mission, round: usize) -> String {
    format!(
        "Goal: {}{}\n\nYou are the reviewer in a review loop (round {round} of {LOOP_ROUNDS}). Review the change \
         committed on this branch against the goal, and against each \"Done when\" line and constraint if there are \
         any. Do not change files. List what must change, most important first. End with one line: \
         `Verdict: pass` when it can be merged as it is, or `Verdict: changes` when the builder must fix something.",
        mission.goal,
        spec_brief(mission)
    )
}

/// The builder's brief for another round of a review loop.
fn rework_prompt(mission: &Mission, review: &str) -> String {
    format!(
        "Goal: {}{}\n\nYou are the builder. The reviewer asked for changes:\n\n{}\n\nMake them in this worktree.",
        mission.goal,
        spec_brief(mission),
        review.trim()
    )
}

/// The reviewer's verdict in a review loop: `Some(true)` for pass, `Some(false)` for changes, `None` when it
/// gave none. The last verdict in the text counts.
pub fn parse_verdict(text: &str) -> Option<bool> {
    let re = regex::Regex::new(
        r"(?i)\bverdict\b[^A-Za-z]*(pass(?:ed|es)?|approved?|changes?|fail(?:ed|s)?|reject(?:ed)?)\b",
    )
    .ok()?;
    re.captures_iter(text).last().and_then(|c| {
        let word = c.get(1)?.as_str().to_ascii_lowercase();
        Some(word.starts_with("pass") || word.starts_with("approve"))
    })
}

/// The planner's brief in a swarm: one slice per builder, each on a line `parse_slices` reads.
fn swarm_plan_prompt(mission: &Mission, labels: &[String]) -> String {
    let lines = labels
        .iter()
        .map(|l| format!("Slice {l}: <what this builder does, and the files it owns>"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "Goal: {}{}\n\nYou are the planner of a swarm. {} builders will work at the same time, each on a branch of \
         its own, and their branches are merged afterwards. Read the code and cut the work into {} slices that \
         can be built independently: no two slices may edit the same file. Do not change files. Answer with one \
         line per slice, exactly in this form:\n{lines}",
        mission.goal,
        spec_brief(mission),
        labels.len(),
        labels.len()
    )
}

/// The slices a swarm's planner wrote, by label (`Slice A: ...`). A label it did not write has no entry.
pub fn parse_slices(text: &str, labels: &[String]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(re) =
        regex::Regex::new(r"(?im)^[\s>*#\-\d.)]*slice\s+([A-Za-z]{1,2})\b\**\s*[:.\-]\s*(.+)$")
    else {
        return out;
    };
    for c in re.captures_iter(text) {
        let (Some(label), Some(body)) = (c.get(1), c.get(2)) else {
            continue;
        };
        let label = label.as_str().to_uppercase();
        let body = body.as_str().trim().trim_matches('*').trim();
        if labels.contains(&label) && !body.is_empty() {
            out.entry(label).or_insert_with(|| body.to_string());
        }
    }
    out
}

/// A swarm builder's brief: its slice, and that others are building the rest.
fn slice_prompt(
    mission: &Mission,
    plan: &str,
    label: &str,
    slice: Option<&str>,
    builders: usize,
) -> String {
    let plan = if plan.is_empty() {
        String::new()
    } else {
        format!("\n\nThe plan:\n{plan}")
    };
    let yours = match slice {
        Some(text) => format!("Your slice is {label}: {text}"),
        None => format!(
            "No slice was written for you: take part {label} of {builders} roughly equal parts of the goal, in the \
             order the goal lists them."
        ),
    };
    format!(
        "Goal: {}{}{plan}\n\nYou are builder {label} of {builders} in a swarm. The others build the other slices \
         at the same time on their own branches, and all branches are merged afterwards. {yours}\nMake only your \
         slice's change in this worktree, and leave files of the other slices alone.",
        mission.goal,
        spec_brief(mission)
    )
}

/// The id of the task that asks a person to choose a mission's topology. Fixed, so `setTopology` closes it.
pub fn topology_task_id(mission_id: &str) -> String {
    format!("t-{mission_id}-topology")
}

fn review_prompt(mission: &Mission, results: &[MissionResult]) -> String {
    let mut s = format!(
        "Goal: {}{}\n\nSeveral agents raced on this goal. Compare their results and say which one to merge. \
         Answer with a line `Pick: <label>` and a short reason.\n",
        mission.goal,
        spec_brief(mission)
    );
    for r in results {
        s.push_str(&format!(
            "\n## Result {} (branch {}, {} files, +{} -{})\n",
            r.label, r.branch, r.stats.files, r.stats.additions, r.stats.deletions
        ));
        for f in &r.diff {
            s.push_str(&format!("--- {}\n", f.path));
            for l in f.lines.iter().take(400) {
                let p = match l.kind {
                    DiffLineKind::Add => '+',
                    DiffLineKind::Del => '-',
                    DiffLineKind::Ctx => ' ',
                };
                s.push(p);
                s.push_str(&l.text);
                s.push('\n');
            }
        }
    }
    s
}

/// Find the reviewer's pick (`Pick: B`, `merge A`, ...) among `labels`.
pub fn parse_pick(text: &str, labels: &[String]) -> Option<String> {
    let alts = labels
        .iter()
        .map(|l| regex::escape(l))
        .collect::<Vec<_>>()
        .join("|");
    let strong = regex::Regex::new(&format!(
        r"(?i)\b(?:pick|merge|choose|prefer|recommend|go with)\b[^A-Za-z0-9]*(?:result\s+)?\b({alts})\b"
    ))
    .ok()?;
    if let Some(c) = strong.captures(text) {
        let found = c.get(1)?.as_str();
        return labels
            .iter()
            .find(|l| l.eq_ignore_ascii_case(found))
            .cloned();
    }
    let weak = regex::Regex::new(&format!(r"\b(?:result\s+)?({alts})\b")).ok()?;
    weak.captures(text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_and_picks() {
        assert_eq!(label_for(0), "A");
        assert_eq!(label_for(1), "B");
        assert_eq!(label_for(26), "AA");
        let labels = vec!["A".to_string(), "B".to_string()];
        assert_eq!(
            parse_pick("Pick: B\nIt is smaller.", &labels).as_deref(),
            Some("B")
        );
        assert_eq!(
            parse_pick("I would merge A now and keep B as a follow-up.", &labels).as_deref(),
            Some("A")
        );
        assert_eq!(
            parse_pick("Result B is cleaner.", &labels).as_deref(),
            Some("B")
        );
        assert_eq!(parse_pick("no idea", &labels), None);
    }

    fn message(id: &str, author: Author, body: &str, at: &str, side: Option<&str>) -> Entity {
        Entity::Message(Message {
            id: id.into(),
            mission_id: "m-1".into(),
            author,
            steering: None,
            to: None,
            body: body.into(),
            plan: vec![],
            log: vec![LogLine {
                verb: "edit".into(),
                target: "src/hello.rs".into(),
            }],
            approval_id: None,
            at: at.into(),
            side: side.map(str::to_string),
        })
    }

    #[test]
    fn side_prompt_has_the_main_thread_this_side_thread_and_the_question() {
        let mut s = State::new("ws", "p-owner");
        let mission: Mission = serde_json::from_value(json!({
            "id": "m-1", "number": 7, "title": "Add a greeting", "shortName": "GREETING",
            "goal": "Add a greeting file.", "mode": "split", "repoId": "r-1", "baseBranch": "main",
            "branch": "astra/greeting", "status": "working", "approvalPolicy": "owner", "ownerId": "p-owner",
            "nodeId": null, "stats": null, "createdAt": "2026-11-21T09:00:00Z", "archivedAt": null
        }))
        .expect("mission");
        let ma: MissionAgent = serde_json::from_value(json!({
            "id": "ma-b", "missionId": "m-1", "agentId": "a-1", "role": "builder", "enabled": true,
            "status": "working", "statusDetail": null, "steeredBy": null, "task": "Add hello.rs",
            "startedAt": null, "branch": null, "latest": [], "agentTypeId": null
        }))
        .expect("mission agent");
        let person = |id: &str, name: &str| {
            Entity::Person(Person {
                id: id.into(),
                name: name.into(),
                initials: "X".into(),
            })
        };
        let me = || Author::Person {
            person_id: "p-owner".into(),
        };
        let builder = || Author::Agent {
            mission_agent_id: "ma-b".into(),
        };
        for e in [
            Entity::Mission(mission.clone()),
            Entity::MissionAgent(ma),
            person("p-owner", "Mark"),
            message(
                "msg-1",
                me(),
                "Please add a greeting",
                "2026-11-21T09:01:00Z",
                None,
            ),
            message(
                "msg-2",
                builder(),
                "Adding it now",
                "2026-11-21T09:02:00Z",
                None,
            ),
            message(
                "msg-3",
                me(),
                "Earlier side question",
                "2026-11-21T09:03:00Z",
                Some("side-a"),
            ),
            message(
                "msg-4",
                builder(),
                "Earlier side answer",
                "2026-11-21T09:03:30Z",
                Some("side-a"),
            ),
            message(
                "msg-5",
                me(),
                "Another side thread",
                "2026-11-21T09:04:00Z",
                Some("side-b"),
            ),
            message(
                "msg-6",
                me(),
                "Is it done yet?",
                "2026-11-21T09:05:00Z",
                Some("side-a"),
            ),
        ] {
            s.insert(e);
        }
        let p = side_prompt(&s, &mission, "side-a", "Is it done yet?", "p-owner");
        assert!(p.starts_with(
            "Mission #7: Add a greeting\nGoal: Add a greeting file.\nStatus: working"
        ));
        assert!(p.contains("- Builder: working, on: Add hello.rs"));
        assert!(p.contains("Mark: Please add a greeting"));
        assert!(p.contains("Builder: Adding it now\n  activity: edit src/hello.rs"));
        assert!(p.contains("This side chat so far:\nMark: Earlier side question"));
        assert!(p.contains("Builder: Earlier side answer"));
        assert!(!p.contains("Another side thread"));
        // The question is quoted once, at the end, not as part of the side chat so far.
        assert_eq!(p.matches("Is it done yet?").count(), 1);
        assert!(p.ends_with("Side question from Mark:\nIs it done yet?"));
        let main_at = p.find("Main thread").expect("main");
        assert!(p.find("Please add a greeting").expect("msg-1") > main_at);
        assert!(
            p.find("Earlier side question").expect("msg-3")
                > p.find("Adding it now").expect("msg-2")
        );
    }
}
