//! An open workspace: a node without the agent runtime, and the views over it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_node::{Node, NodeConfig, NodeEvent, RelayConfig};
use astra_protocol::{Op, OpBody, RelayStatus, State};
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::time::Instant;

use crate::actions::{self, Action};
use crate::auth::Session;
use crate::views::{
    self, Connection, DiffFile, MissionView, Notice, StartOptions, WorkspaceView, rows,
};
use crate::{AstraError, Result, storage};

/// How long a connection may take before the person is told they are offline.
const GRACE: Duration = Duration::from_secs(5);
/// Changes within this long become one notification: a first sync applies thousands of ops.
const SETTLE: Duration = Duration::from_millis(50);
/// How long a computer may take to answer before the person is told it hasn't. One that is awake answers within
/// a second or two.
const ANSWER: Duration = Duration::from_secs(15);

/// What this phone asked computers to do, until they answer.
#[derive(Default)]
struct Asked {
    /// Command op id to its mission and when it was sent.
    waiting: HashMap<String, (String, Instant)>,
    /// Mission to why its computer refused the last command.
    refused: HashMap<String, String>,
}

impl Asked {
    /// Reads the computers' answers out of new ops.
    fn hear(&mut self, ops: &[Op]) {
        for op in ops {
            let OpBody::CommandResult {
                command_op,
                ok,
                error,
            } = &op.body
            else {
                continue;
            };
            let Some((mission, _)) = self.waiting.remove(command_op) else {
                continue;
            };
            if *ok {
                // The computer is there: nothing older is still worth a warning.
                self.waiting.retain(|_, (m, _)| *m != mission);
                self.refused.remove(&mission);
            } else {
                self.refused
                    .insert(mission, error.clone().unwrap_or_default());
            }
        }
    }

    fn notice(&self, mission_id: &str) -> Option<Notice> {
        if let Some(detail) = self.refused.get(mission_id) {
            return Some(Notice::Refused {
                detail: detail.clone(),
            });
        }
        let now = Instant::now();
        self.waiting
            .values()
            .any(|(mission, sent)| mission == mission_id && now >= *sent + ANSWER)
            .then_some(Notice::NoAnswer)
    }
}

/// Told when the workspace changed.
#[uniffi::export(with_foreign)]
pub trait WorkspaceListener: Send + Sync {
    /// [`Workspace::view`] may answer differently now. Called on a background thread, never twice at once.
    fn workspace_changed(&self);
}

/// A workspace that is open and syncing.
#[derive(uniffi::Object)]
pub struct Workspace {
    node: Node,
    session: Session,
    runtime: tokio::runtime::Handle,
    listener: Arc<dyn WorkspaceListener>,
    /// Until when a missing connection counts as still being made.
    grace: Mutex<Instant>,
    asked: Arc<Mutex<Asked>>,
    watcher: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Workspace {
    pub(crate) async fn open(
        dir: PathBuf,
        node_id: String,
        session: Session,
        listener: Arc<dyn WorkspaceListener>,
    ) -> Result<Arc<Self>> {
        let mut config = NodeConfig::new(dir, node_id, &session.workspace_id, &session.person_id);
        config.relay = Some(RelayConfig {
            url: session.server.clone(),
            token: session.token.clone(),
        });
        let node = Node::open(config).await.map_err(storage)?;
        let mut events = node.subscribe();
        let workspace = Arc::new(Workspace {
            node,
            session,
            runtime: tokio::runtime::Handle::current(),
            listener: listener.clone(),
            grace: Mutex::new(Instant::now() + GRACE),
            asked: Arc::default(),
            watcher: Mutex::new(None),
        });
        let asked = workspace.asked.clone();
        let watcher = tokio::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(NodeEvent::Presence(_)) => continue,
                    Ok(NodeEvent::Ops { ops, .. }) => lock(&asked).hear(&ops),
                    Ok(NodeEvent::Connectivity(_)) => {}
                    // An answer may have been among what was missed, so nothing waits any more.
                    Err(RecvError::Lagged(_)) => lock(&asked).waiting.clear(),
                    Err(RecvError::Closed) => return,
                }
                tokio::time::sleep(SETTLE).await;
                // Everything that arrived meanwhile is in the view this notification leads to.
                loop {
                    match events.try_recv() {
                        Ok(NodeEvent::Ops { ops, .. }) => lock(&asked).hear(&ops),
                        Ok(_) => {}
                        Err(TryRecvError::Lagged(_)) => lock(&asked).waiting.clear(),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Closed) => return,
                    }
                }
                listener.workspace_changed();
            }
        });
        *lock(&workspace.watcher) = Some(watcher);
        workspace.notify_after_grace();
        Ok(workspace)
    }

    /// `Connecting` turns into `Offline` by the clock alone, so it needs a notification of its own.
    fn notify_after_grace(&self) {
        self.notify_after(GRACE);
    }

    fn notify_after(&self, wait: Duration) {
        let listener = Arc::downgrade(&self.listener);
        self.runtime.spawn(async move {
            tokio::time::sleep(wait + SETTLE).await;
            if let Some(listener) = listener.upgrade() {
                listener.workspace_changed();
            }
        });
    }

    /// Writes what `action` makes of the state, as the signed-in person, and remembers the command so its answer
    /// can be told. Returns the mission it was about, or `None` when there was nothing to do.
    fn act(&self, action: impl FnOnce(&State) -> Option<Action>) -> Result<Option<String>> {
        let Some(Action { mission_id, bodies }) = self.node.with_state(action) else {
            return Ok(None);
        };
        let ops: Vec<Op> = bodies
            .into_iter()
            .map(|body| self.node.make_op(self.session.person_id.clone(), body))
            .collect();
        {
            let mut asked = lock(&self.asked);
            asked.refused.remove(&mission_id);
            for op in &ops {
                if matches!(op.body, OpBody::Command { .. }) {
                    asked
                        .waiting
                        .insert(op.id.clone(), (mission_id.clone(), Instant::now()));
                }
            }
        }
        self.node.apply_ops(ops).map_err(storage)?;
        // `NoAnswer` appears by the clock alone.
        self.notify_after(ANSWER);
        Ok(Some(mission_id))
    }

    fn connection(&self) -> Connection {
        if self.session.expired() {
            return Connection::SignedOut;
        }
        match self.node.connectivity().relay {
            RelayStatus::Connected => Connection::Online,
            RelayStatus::ProRequired => Connection::MembersOnly,
            RelayStatus::Disconnected | RelayStatus::Disabled => {
                if Instant::now() < *lock(&self.grace) {
                    Connection::Connecting
                } else {
                    Connection::Offline
                }
            }
        }
    }
}

#[uniffi::export]
impl Workspace {
    /// The Missions screen as it is now. Reads every mission, so call it off the main thread.
    pub fn view(&self) -> WorkspaceView {
        let (has_repository, lists, conversation, can_ask) = self.node.with_state(|state| {
            (
                !state.repositories.is_empty(),
                astra_client_core::mission_lists(state),
                crate::control::messages(state),
                crate::control::available(state),
            )
        });
        WorkspaceView {
            has_repository,
            conversation,
            can_ask,
            control_notice: lock(&self.asked).notice(astra_protocol::MISSION_CONTROL),
            active: rows(lists.active),
            done: rows(lists.done),
            archived: rows(lists.archived),
            connection: self.connection(),
        }
    }

    /// One mission's screen as it is now, or `None` when the mission is gone. Call it off the main thread.
    pub fn mission(&self, mission_id: String) -> Option<MissionView> {
        let thread = self.node.with_state(|state| {
            astra_client_core::mission_thread(state, &mission_id, &self.session.person_id)
        })?;
        let notice = lock(&self.asked).notice(&mission_id);
        Some(views::mission(thread, notice))
    }

    /// What a result changed, file by file. Empty when the result is gone. Call it off the main thread.
    pub fn result_diff(&self, result_id: String) -> Vec<DiffFile> {
        self.node.with_state(|state| {
            state
                .results
                .get(&result_id)
                .map(|r| views::diff(&r.diff))
                .unwrap_or_default()
        })
    }

    /// The repositories and computers a new mission can be started with.
    pub fn start_options(&self) -> StartOptions {
        views::start_options(
            self.node.with_state(|state| {
                astra_client_core::start_options(state, &self.session.person_id)
            }),
        )
    }

    /// Starts a mission on a computer, which picks the agents for it. Returns the new mission's id. Everything
    /// here works offline too: it is written on the phone and reaches the computer when both are connected.
    pub fn start_mission(
        &self,
        goal: String,
        repository_id: String,
        computer_id: String,
    ) -> Result<String> {
        self.act(|state| actions::start_mission(state, &goal, &repository_id, &computer_id))?
            .ok_or(AstraError::CannotStart)
    }

    /// Ask about the workspace without steering a mission. Replies arrive via the workspace listener.
    pub fn ask_commander(&self, question: String, new_chat: bool) -> Result<()> {
        self.act(|state| crate::control::ask(state, &question, new_chat))?
            .map(drop)
            .ok_or(AstraError::CannotStart)
    }

    /// Writes to the mission's thread; its agents read it and carry on from there.
    pub fn send_message(&self, mission_id: String, body: String) -> Result<()> {
        self.act(|state| actions::send_message(state, &mission_id, &body))
            .map(drop)
    }

    /// Answers an approval: lets the agent go on, or tells it not to.
    pub fn decide(&self, approval_id: String, allow: bool) -> Result<()> {
        self.act(|state| actions::decide(state, &approval_id, allow))
            .map(drop)
    }

    /// Merges a result into the mission's base branch, on the computer.
    pub fn merge(&self, result_id: String) -> Result<()> {
        self.act(|state| actions::merge(state, &result_id))
            .map(drop)
    }

    /// The app is in front again. The system may have cut the connection while it slept without telling it, so
    /// this always connects afresh and catches up from where it stopped.
    pub fn came_to_front(&self) {
        *lock(&self.grace) = Instant::now() + GRACE;
        self.node.reconnect();
        self.notify_after_grace();
    }

    /// The device has a network again: connects now if it isn't connected.
    pub fn network_available(&self) {
        if self.node.connectivity().relay != RelayStatus::Connected {
            self.node.reconnect();
        }
    }

    /// Stops syncing. The listener may still hear a notification that was already on its way.
    pub fn stop(&self) {
        if let Some(watcher) = lock(&self.watcher).take() {
            watcher.abort();
        }
        self.node.shutdown();
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        self.stop();
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(command_op: &str, error: Option<&str>) -> Op {
        let hlc = astra_protocol::HlcClock::new("n-computer").tick();
        Op::new(
            hlc,
            "n-computer",
            OpBody::CommandResult {
                command_op: command_op.into(),
                ok: error.is_none(),
                error: error.map(Into::into),
            },
        )
    }

    #[test]
    fn tells_a_slow_computer_from_one_that_said_no() {
        let long_ago = Instant::now()
            .checked_sub(ANSWER)
            .expect("a clock that has run longer than a computer may take to answer");
        let mut asked = Asked::default();
        asked
            .waiting
            .insert("op-1".into(), ("m-1".into(), long_ago));
        asked
            .waiting
            .insert("op-2".into(), ("m-2".into(), Instant::now()));
        asked
            .waiting
            .insert("op-3".into(), ("m-3".into(), long_ago));
        assert_eq!(asked.notice("m-1"), Some(Notice::NoAnswer));
        assert_eq!(asked.notice("m-2"), None, "not worth a warning yet");

        // Someone else's command, then a refusal, then an older command of the same mission that worked.
        asked.hear(&[answer("op-other", Some("no"))]);
        assert_eq!(asked.notice("m-1"), Some(Notice::NoAnswer));
        asked.hear(&[answer("op-3", Some("the mission is archived"))]);
        assert_eq!(
            asked.notice("m-3"),
            Some(Notice::Refused {
                detail: "the mission is archived".into()
            })
        );
        asked
            .waiting
            .insert("op-4".into(), ("m-1".into(), long_ago));
        asked.hear(&[answer("op-4", None)]);
        assert_eq!(asked.notice("m-1"), None, "the computer is back");
        assert!(asked.waiting.keys().all(|id| id == "op-2"));
    }
}
