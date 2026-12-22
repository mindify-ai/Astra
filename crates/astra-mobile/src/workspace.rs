//! An open workspace: a node without the agent runtime, and the views over it.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_node::{Node, NodeConfig, NodeEvent, RelayConfig};
use astra_protocol::RelayStatus;
use tokio::sync::broadcast::error::RecvError;
use tokio::time::Instant;

use crate::auth::Session;
use crate::views::{Connection, WorkspaceView, rows};
use crate::{Result, storage};

/// How long a connection may take before the person is told they are offline.
const GRACE: Duration = Duration::from_secs(5);
/// Changes within this long become one notification: a first sync applies thousands of ops.
const SETTLE: Duration = Duration::from_millis(50);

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
            watcher: Mutex::new(None),
        });
        let watcher = tokio::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(NodeEvent::Presence(_)) => continue,
                    Ok(_) | Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return,
                }
                tokio::time::sleep(SETTLE).await;
                // Everything that arrived meanwhile is in the view this notification leads to.
                events = events.resubscribe();
                listener.workspace_changed();
            }
        });
        *lock(&workspace.watcher) = Some(watcher);
        workspace.notify_after_grace();
        Ok(workspace)
    }

    /// `Connecting` turns into `Offline` by the clock alone, so it needs a notification of its own.
    fn notify_after_grace(&self) {
        let listener = Arc::downgrade(&self.listener);
        self.runtime.spawn(async move {
            tokio::time::sleep(GRACE + SETTLE).await;
            if let Some(listener) = listener.upgrade() {
                listener.workspace_changed();
            }
        });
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
        let (has_repository, lists) = self.node.with_state(|state| {
            (
                !state.repositories.is_empty(),
                astra_client_core::mission_lists(state),
            )
        });
        WorkspaceView {
            has_repository,
            active: rows(lists.active),
            done: rows(lists.done),
            archived: rows(lists.archived),
            connection: self.connection(),
        }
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
