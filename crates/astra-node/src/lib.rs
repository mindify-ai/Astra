//! The embeddable Astra node used by the desktop shell (Tauri), mobile builds and `astrad`.
//!
//! A node owns a SQLite store, reduces ops into [`State`], fans changes out to local subscribers, syncs with
//! a relay over WebSocket when configured, and (feature `runtime`) executes `command` ops addressed to its
//! node id with the agent runtime.
//!
//! Cursor semantics for local clients: `snapshot().cursor` and `NodeEvent::Ops.cursor` are the node's local
//! op-log sequence (not the relay's), so a LAN client can resume with [`Node::ops_since`].

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use astra_protocol::{HlcClock, Op, OpBody, Presence, RelayStatus, Seed, Snapshot, State};
use astra_store::{Origin, Store};
use astra_sync::{SyncClient, SyncConfig, SyncHandle, SyncHost};

pub use astra_sync::Connector;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

pub mod hub;
pub mod noise;
pub mod pairing;
pub mod remote;
mod ws;

pub use noise::NoiseWsConnector;
pub use ws::WsConnector;

#[cfg(feature = "runtime")]
pub use astra_runtime;

/// Node errors.
#[derive(Debug, thiserror::Error)]
pub enum NodeError {
    #[error("store: {0}")]
    Store(#[from] astra_store::StoreError),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("seed: {0}")]
    Seed(String),
    #[error("{0}")]
    Other(String),
}

/// Result alias.
pub type Result<T> = std::result::Result<T, NodeError>;

/// Relay (SaaS server or another node) to sync with.
#[derive(Debug, Clone)]
pub struct RelayConfig {
    /// WebSocket URL of the sync endpoint, e.g. `wss://astra.example.com/v1/sync`.
    pub url: String,
    /// Bearer token sent in `hello`.
    pub token: String,
}

/// The relay session of this node right now: its HTTP base (`https://astra.example.com`, no trailing slash) and
/// the session token, or `None` when nobody is signed in. The same type as `astra_runtime::RelaySession`,
/// named here too so a build without the runtime can still fill [`NodeConfig`].
pub type RelaySession = Arc<dyn Fn() -> Option<(String, String)> + Send + Sync>;

/// Node configuration.
#[derive(Clone)]
pub struct NodeConfig {
    pub data_dir: PathBuf,
    pub node_id: String,
    pub workspace_id: String,
    /// The local person id.
    pub me: String,
    /// Run the agent runtime (requires feature `runtime`).
    pub runtime: bool,
    pub relay: Option<RelayConfig>,
    /// Load this seed document when the store is empty.
    pub seed_if_empty: Option<PathBuf>,
    /// The name a runner node shows under in the workspace (default: this machine's host name).
    pub name: Option<String>,
    /// The relay that runs Astra Agent: the one this person is signed in to, asked each time the agent
    /// starts, so signing in or out needs no new node. `None`: `relay`, when set, is used; a node with
    /// neither does not run Astra Agent.
    pub llm_session: Option<RelaySession>,
    /// A folder this node may clone repositories into (a cloud sandbox); see the runtime's `clone_root`.
    pub clone_root: Option<PathBuf>,
}

impl NodeConfig {
    /// A config with runtime off, no relay, no seed.
    pub fn new(
        data_dir: impl Into<PathBuf>,
        node_id: impl Into<String>,
        workspace_id: impl Into<String>,
        me: impl Into<String>,
    ) -> Self {
        NodeConfig {
            data_dir: data_dir.into(),
            node_id: node_id.into(),
            workspace_id: workspace_id.into(),
            me: me.into(),
            runtime: false,
            relay: None,
            seed_if_empty: None,
            name: None,
            llm_session: None,
            clone_root: None,
        }
    }
}

/// The relay's HTTP base for the address a node was given: `wss://host/v1/sync` → `https://host`, `ws://` →
/// `http://`, and the `http(s)://host` form `astrad --relay-url` also takes stays as it is. `None` for anything
/// else, and for an address without a host.
#[cfg_attr(not(feature = "runtime"), allow(dead_code))]
fn http_base(sync_url: &str) -> Option<String> {
    let url = sync_url.trim();
    let (scheme, rest) = url.split_once("://")?;
    let scheme = match scheme.to_ascii_lowercase().as_str() {
        "wss" | "https" => "https",
        "ws" | "http" => "http",
        _ => return None,
    };
    // No query or fragment, and not the sync path: what is left is where the relay's HTTP API starts.
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix("/v1/sync").unwrap_or(rest);
    let rest = rest.trim_end_matches('/');
    let host = rest.split('/').next().unwrap_or_default();
    // User info in the address would end up in front of every request.
    if host.is_empty() || host.contains('@') {
        return None;
    }
    Some(format!("{scheme}://{rest}"))
}

/// This machine's host name without its domain (`build-01.example.com` → `build-01`).
#[cfg(feature = "runtime")]
fn host_name() -> Option<String> {
    let from_env = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok();
    let raw = from_env.or_else(|| {
        std::process::Command::new("hostname")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
    })?;
    let name = raw.trim().split('.').next().unwrap_or_default().trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Relay connectivity (`astra://connectivity` payload: `{online, relay}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connectivity {
    pub online: bool,
    pub relay: RelayStatus,
}

/// Events for local clients (Tauri: `astra://ops` `{ops, cursor}`, `astra://presence` `Presence[]`,
/// `astra://connectivity` `{online, relay}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeEvent {
    /// New ops (local or remote), in log order; `cursor` is the node's local sequence after them.
    Ops { ops: Vec<Op>, cursor: u64 },
    /// Everyone's presence.
    Presence(Vec<Presence>),
    /// Relay connectivity.
    Connectivity(Connectivity),
}

struct Inner {
    config: NodeConfig,
    store: Mutex<Store>,
    clock: Mutex<HlcClock>,
    events: broadcast::Sender<NodeEvent>,
    sync: Mutex<Option<SyncHandle>>,
    /// Bumped whenever the sync slot changes hands, so a replaced sync client's late callbacks are ignored.
    sync_gen: AtomicU64,
    /// Presence by source (`local`, `lan:<id>`, ...).
    presence: Mutex<BTreeMap<String, Vec<Presence>>>,
    remote_presence: Mutex<Option<Vec<Presence>>>,
    connectivity: Mutex<Connectivity>,
    #[cfg(feature = "runtime")]
    orchestrator: Mutex<Option<astra_runtime::Orchestrator>>,
}

/// An Astra node.
#[derive(Clone)]
pub struct Node {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A poisoned lock only means another thread panicked mid-update; the data is still usable.
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Node {
    /// Open (or create) the node in `config.data_dir`. Must be called inside a tokio runtime.
    ///
    /// Runner nodes keep agent secrets in the OS keychain (feature `keyring`), else in memory; both fall back
    /// to environment variables. Use [`Node::open_with_secrets`] to supply a store.
    pub async fn open(config: NodeConfig) -> Result<Node> {
        Self::open_inner(
            config,
            #[cfg(feature = "runtime")]
            None,
        )
        .await
    }

    /// [`Node::open`] with an explicit secret store for agents.
    #[cfg(feature = "runtime")]
    pub async fn open_with_secrets(
        config: NodeConfig,
        secrets: Arc<dyn astra_runtime::SecretStore>,
    ) -> Result<Node> {
        Self::open_inner(config, Some(secrets)).await
    }

    async fn open_inner(
        config: NodeConfig,
        #[cfg(feature = "runtime")] secrets: Option<Arc<dyn astra_runtime::SecretStore>>,
    ) -> Result<Node> {
        std::fs::create_dir_all(&config.data_dir)?;
        let mut store = Store::open(config.data_dir.join("astra.db"))?;
        if let Some(seed_path) = &config.seed_if_empty
            && store.op_count()? == 0
            && store.state().is_empty()
        {
            let text = std::fs::read_to_string(seed_path)?;
            let seed: Seed =
                serde_json::from_str(&text).map_err(|e| NodeError::Seed(e.to_string()))?;
            store.seed(&seed)?;
        }
        store.set_identity(&config.workspace_id, &config.me)?;
        let mut clock = HlcClock::new(config.node_id.clone());
        if let Some((_, op)) = store
            .ops_since(store.head_seq()?.saturating_sub(1), 1)?
            .into_iter()
            .next()
        {
            clock.observe(&op.hlc);
        }
        let (events, _) = broadcast::channel(1024);
        let relay_status = if config.relay.is_some() {
            RelayStatus::Disconnected
        } else {
            RelayStatus::Disabled
        };
        let inner = Arc::new(Inner {
            config: config.clone(),
            store: Mutex::new(store),
            clock: Mutex::new(clock),
            events,
            sync: Mutex::new(None),
            sync_gen: AtomicU64::new(0),
            presence: Mutex::new(BTreeMap::new()),
            remote_presence: Mutex::new(None),
            connectivity: Mutex::new(Connectivity {
                online: false,
                relay: relay_status,
            }),
            #[cfg(feature = "runtime")]
            orchestrator: Mutex::new(None),
        });
        let node = Node { inner };

        if config.runtime {
            #[cfg(feature = "runtime")]
            {
                node.start_runtime(secrets)?;
                // Announce this runner node so clients can choose it as the place an agent runs. Queued
                // before the relay connects, so it syncs with the first push.
                node.announce()?;
            }
            #[cfg(not(feature = "runtime"))]
            return Err(NodeError::Other(
                "this build has no agent runtime (feature `runtime`)".into(),
            ));
        }

        if let Some(relay) = &config.relay {
            node.start_sync(
                Arc::new(WsConnector::new(relay.url.clone())),
                Some(relay.token.clone()),
            );
        }
        Ok(node)
    }

    /// Fills the upstream sync slot with a client of `connector` (replacing any previous one).
    fn start_sync(&self, connector: Arc<dyn Connector>, token: Option<String>) {
        let config = &self.inner.config;
        let generation = self.inner.sync_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let host: Arc<dyn SyncHost> = Arc::new(NodeSyncHost {
            node: self.clone(),
            generation,
        });
        let (client, handle) = SyncClient::new(
            SyncConfig::new(config.workspace_id.clone(), config.node_id.clone(), token),
            host,
        );
        let ours: Vec<Presence> = lock(&self.inner.presence)
            .values()
            .flatten()
            .cloned()
            .collect();
        if !ours.is_empty() {
            handle.set_presence(ours);
        }
        if let Some(old) = lock(&self.inner.sync).replace(handle) {
            old.shutdown();
        }
        tokio::spawn(client.run(connector));
    }

    /// Syncs through another node (an `astrad --serve-lan` hub, e.g. over an SSH tunnel) instead of a relay:
    /// fills this node's one upstream sync slot at runtime, replacing a previous peer. `peer_id` names the
    /// peer stably (its key fingerprint); a different peer than last time gets a full catch-up both ways
    /// ([`Store::bind_peer`]). `token` goes in `hello` (`pair:<code>` the first time). Must be called inside a
    /// tokio runtime. Fails when a relay is configured: that slot is taken.
    pub fn connect_peer(
        &self,
        peer_id: &str,
        connector: Arc<dyn Connector>,
        token: Option<String>,
    ) -> Result<()> {
        if self.inner.config.relay.is_some() {
            return Err(NodeError::Other(
                "this node syncs with a relay; it cannot also sync through a peer".into(),
            ));
        }
        lock(&self.inner.store).bind_peer(peer_id)?;
        self.set_connectivity(Connectivity {
            online: false,
            relay: RelayStatus::Disconnected,
        });
        self.start_sync(connector, token);
        Ok(())
    }

    /// Stops syncing with the peer set by [`Node::connect_peer`] (no-op without one, or with a relay).
    pub fn disconnect_peer(&self) {
        if self.inner.config.relay.is_some() {
            return;
        }
        self.inner.sync_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(h) = lock(&self.inner.sync).take() {
            h.shutdown();
        }
        *lock(&self.inner.remote_presence) = None;
        self.set_connectivity(Connectivity {
            online: false,
            relay: RelayStatus::Disabled,
        });
        let _ = self.inner.events.send(NodeEvent::Presence(self.presence()));
    }

    /// Connects to the relay (or peer) again now instead of waiting out the backoff, e.g. when a phone app comes
    /// back to the foreground. No-op when nothing is configured.
    pub fn reconnect(&self) {
        if let Some(h) = lock(&self.inner.sync).as_ref() {
            h.reconnect();
        }
    }

    fn set_connectivity(&self, next: Connectivity) {
        let changed = {
            let mut c = lock(&self.inner.connectivity);
            let changed = *c != next;
            *c = next;
            changed
        };
        if changed {
            let _ = self.inner.events.send(NodeEvent::Connectivity(next));
        }
    }

    #[cfg(feature = "runtime")]
    fn start_runtime(&self, secrets: Option<Arc<dyn astra_runtime::SecretStore>>) -> Result<()> {
        use astra_runtime::secrets::{MemorySecrets, WithEnvFallback};
        let secrets: Arc<dyn astra_runtime::SecretStore> = match secrets {
            Some(s) => s,
            None => {
                #[cfg(feature = "keyring")]
                {
                    Arc::new(WithEnvFallback(
                        astra_runtime::secrets::KeyringSecrets::new("ai.mindify.astra"),
                    ))
                }
                #[cfg(not(feature = "keyring"))]
                {
                    Arc::new(WithEnvFallback(MemorySecrets::new()))
                }
            }
        };
        #[cfg(feature = "keyring")]
        let _ = MemorySecrets::new;
        let host: Arc<dyn astra_runtime::NodeHost> = Arc::new(RuntimeHost {
            node: Arc::downgrade(&self.inner),
        });
        let config = &self.inner.config;
        let mut runtime = astra_runtime::OrchestratorConfig::new(config.data_dir.clone(), secrets);
        // Astra Agent runs on the relay the node was told about, else the one it syncs with.
        let session = config.llm_session.clone().or_else(|| {
            let relay = config.relay.as_ref()?;
            let base = http_base(&relay.url)?;
            let token = relay.token.clone();
            Some(Arc::new(move || Some((base.clone(), token.clone()))) as RelaySession)
        });
        runtime.clone_root = config.clone_root.clone();
        runtime.llm_gateway = session.map(|session| {
            Arc::new(astra_runtime::RelayGateway::new(session))
                as Arc<dyn astra_runtime::LlmGateway>
        });
        let orch = astra_runtime::Orchestrator::start(host, runtime);
        // Recover commands that arrived but were never executed (e.g. the node stopped mid-way).
        for op in lock(&self.inner.store).unexecuted_commands(&self.inner.config.node_id)? {
            orch.submit(&op);
        }
        orch.recover_interrupted();
        *lock(&self.inner.orchestrator) = Some(orch);
        Ok(())
    }

    /// This node's id.
    /// Puts this runner node's `node` entity (name, owner, platform, start time).
    #[cfg(feature = "runtime")]
    fn announce(&self) -> Result<()> {
        let config = &self.inner.config;
        let entity = astra_protocol::RunnerNode {
            id: config.node_id.clone(),
            name: config
                .name
                .clone()
                .filter(|n| !n.trim().is_empty())
                .or_else(host_name)
                .unwrap_or_else(|| config.node_id.clone()),
            owner_id: config.me.clone(),
            platform: std::env::consts::OS.to_string(),
            started_at: astra_protocol::now_rfc3339(),
        };
        let op = self.make_op(config.node_id.clone(), OpBody::put(entity));
        self.apply_ops(vec![op])?;
        Ok(())
    }

    pub fn node_id(&self) -> &str {
        &self.inner.config.node_id
    }

    /// The configuration.
    pub fn config(&self) -> &NodeConfig {
        &self.inner.config
    }

    /// State (with merged presence) and the local cursor.
    pub async fn snapshot(&self) -> Result<Snapshot> {
        self.snapshot_now()
    }

    /// [`Node::snapshot`] without awaiting.
    pub fn snapshot_now(&self) -> Result<Snapshot> {
        let (mut state, cursor) = {
            let store = lock(&self.inner.store);
            (store.state().clone(), store.head_seq()?)
        };
        state.presence = self.presence();
        Ok(Snapshot { state, cursor })
    }

    /// Read the state without cloning it.
    pub fn with_state<R>(&self, f: impl FnOnce(&State) -> R) -> R {
        f(lock(&self.inner.store).state())
    }

    /// Append ops made by local clients and sync them.
    pub async fn apply(&self, ops: Vec<Op>) -> Result<()> {
        self.apply_ops(ops).map(|_| ())
    }

    /// Append ops made by local clients (or LAN peers) and sync them. Returns the ops that were new.
    pub fn apply_ops(&self, ops: Vec<Op>) -> Result<Vec<Op>> {
        {
            let mut clock = lock(&self.inner.clock);
            for op in &ops {
                clock.observe(&op.hlc);
            }
        }
        let fresh = self.append(&ops, Origin::Local)?;
        if !fresh.is_empty()
            && let Some(h) = lock(&self.inner.sync).as_ref()
        {
            h.notify_local();
        }
        Ok(fresh)
    }

    /// Stamp an op with this node's clock, as `actor`.
    pub fn make_op(&self, actor: impl Into<String>, body: OpBody) -> Op {
        let hlc = lock(&self.inner.clock).tick();
        Op::new(hlc, actor, body)
    }

    fn append(&self, ops: &[Op], origin: Origin) -> Result<Vec<Op>> {
        let (fresh, cursor) = {
            let mut store = lock(&self.inner.store);
            let fresh = store.append(ops, origin)?;
            (fresh, store.head_seq()?)
        };
        if !fresh.is_empty() {
            let _ = self.inner.events.send(NodeEvent::Ops {
                ops: fresh.clone(),
                cursor,
            });
            #[cfg(feature = "runtime")]
            if let Some(orch) = lock(&self.inner.orchestrator).as_ref() {
                for op in &fresh {
                    orch.submit(op);
                }
            }
        }
        Ok(fresh)
    }

    /// Ops after local sequence `cursor` (for LAN clients), oldest first.
    pub fn ops_since(&self, cursor: u64, limit: usize) -> Result<Vec<(u64, Op)>> {
        Ok(lock(&self.inner.store).ops_since(cursor, limit)?)
    }

    /// The local head sequence.
    pub fn cursor(&self) -> Result<u64> {
        Ok(lock(&self.inner.store).head_seq()?)
    }

    /// Subscribe to node events.
    pub fn subscribe(&self) -> broadcast::Receiver<NodeEvent> {
        self.inner.events.subscribe()
    }

    /// Set (or clear, with `None`) this device's presence.
    pub async fn set_presence(&self, presence: Option<Presence>) -> Result<()> {
        self.set_presence_for("local", presence.into_iter().collect());
        Ok(())
    }

    /// Set presence on behalf of a source (e.g. a LAN peer). Empty clears it.
    pub fn set_presence_for(&self, source: &str, presence: Vec<Presence>) {
        {
            let mut p = lock(&self.inner.presence);
            if presence.is_empty() {
                p.remove(source);
            } else {
                p.insert(source.to_string(), presence);
            }
        }
        let ours: Vec<Presence> = lock(&self.inner.presence)
            .values()
            .flatten()
            .cloned()
            .collect();
        if let Some(h) = lock(&self.inner.sync).as_ref() {
            h.set_presence(ours);
        }
        let _ = self.inner.events.send(NodeEvent::Presence(self.presence()));
    }

    /// Everyone's presence: the relay's view when connected, merged with this node's own sources.
    pub fn presence(&self) -> Vec<Presence> {
        let ours: Vec<Presence> = lock(&self.inner.presence)
            .values()
            .flatten()
            .cloned()
            .collect();
        match lock(&self.inner.remote_presence).as_ref() {
            Some(remote) => {
                let mut all = remote.clone();
                for p in ours {
                    if !all.contains(&p) {
                        all.push(p);
                    }
                }
                all
            }
            None => ours,
        }
    }

    /// Current connectivity.
    pub fn connectivity(&self) -> Connectivity {
        *lock(&self.inner.connectivity)
    }

    /// Recent process logs of a mission agent (runtime nodes).
    pub fn agent_logs(&self, mission_agent_id: &str) -> Vec<String> {
        #[cfg(feature = "runtime")]
        if let Some(o) = lock(&self.inner.orchestrator).as_ref() {
            return o.logs(mission_agent_id);
        }
        let _ = mission_agent_id;
        vec![]
    }

    /// Flush active agent streams to the op log (used before a sandbox stops).
    pub fn flush_all(&self) {
        #[cfg(feature = "runtime")]
        if let Some(o) = lock(&self.inner.orchestrator).as_ref() {
            o.flush_all();
        }
    }

    /// Post a notice on every active mission owned by this node (for example, a sandbox warning or stop reason).
    pub fn announce_on_active_missions(&self, body: &str) {
        #[cfg(feature = "runtime")]
        if let Some(o) = lock(&self.inner.orchestrator).as_ref() {
            o.announce_on_active_missions(body);
        }
        #[cfg(not(feature = "runtime"))]
        let _ = body;
    }

    /// Stop syncing and cancel running agents.
    pub fn shutdown(&self) {
        self.inner.sync_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(h) = lock(&self.inner.sync).take() {
            h.shutdown();
        }
        #[cfg(feature = "runtime")]
        if let Some(o) = lock(&self.inner.orchestrator).take() {
            o.shutdown();
        }
    }
}

struct NodeSyncHost {
    node: Node,
    /// The sync slot generation this client was started for.
    generation: u64,
}

impl NodeSyncHost {
    /// False once the slot moved on to another client (a replaced or disconnected peer).
    fn current(&self) -> bool {
        self.node.inner.sync_gen.load(Ordering::SeqCst) == self.generation
    }
    fn stale() -> astra_sync::SyncError {
        astra_sync::SyncError::Closed
    }
}

impl SyncHost for NodeSyncHost {
    fn cursor(&self) -> astra_sync::Result<u64> {
        Ok(lock(&self.node.inner.store).cursor()?)
    }
    fn pending(&self) -> astra_sync::Result<Vec<Op>> {
        Ok(lock(&self.node.inner.store).pending_outbound()?)
    }
    fn apply_remote(&self, ops: Vec<Op>, cursor: u64) -> astra_sync::Result<()> {
        if !self.current() {
            return Err(Self::stale());
        }
        {
            let mut clock = lock(&self.node.inner.clock);
            for op in &ops {
                clock.observe(&op.hlc);
            }
        }
        self.node
            .append(&ops, Origin::Remote)
            .map_err(|e| astra_sync::SyncError::Storage(e.to_string()))?;
        lock(&self.node.inner.store).set_cursor(cursor)?;
        Ok(())
    }
    fn acked(&self, ids: &[String]) -> astra_sync::Result<()> {
        if !self.current() {
            return Err(Self::stale());
        }
        Ok(lock(&self.node.inner.store).mark_acked(ids, None)?)
    }
    fn remote_presence(&self, presence: Vec<Presence>) {
        if !self.current() {
            return;
        }
        *lock(&self.node.inner.remote_presence) = Some(presence);
        let _ = self
            .node
            .inner
            .events
            .send(NodeEvent::Presence(self.node.presence()));
    }
    fn connectivity(&self, online: bool) {
        if !self.current() {
            return;
        }
        let status = if online {
            RelayStatus::Connected
        } else {
            RelayStatus::Disconnected
        };
        if !online {
            *lock(&self.node.inner.remote_presence) = None;
        }
        self.node.set_connectivity(Connectivity {
            online,
            relay: status,
        });
    }
    fn pro_required(&self) {
        if !self.current() {
            return;
        }
        self.node.set_connectivity(Connectivity {
            online: false,
            relay: RelayStatus::ProRequired,
        });
    }
}

#[cfg(feature = "runtime")]
struct RuntimeHost {
    node: std::sync::Weak<Inner>,
}

#[cfg(feature = "runtime")]
impl astra_runtime::NodeHost for RuntimeHost {
    fn node_id(&self) -> String {
        self.node
            .upgrade()
            .map(|n| n.config.node_id.clone())
            .unwrap_or_default()
    }
    fn with_state(&self, f: &mut dyn FnMut(&State)) {
        match self.node.upgrade() {
            Some(n) => f(lock(&n.store).state()),
            None => f(&State::default()),
        }
    }
    fn emit(&self, bodies: Vec<OpBody>) -> std::result::Result<Vec<Op>, String> {
        let inner = self.node.upgrade().ok_or("node closed")?;
        let node = Node { inner };
        let actor = node.inner.config.node_id.clone();
        let ops: Vec<Op> = bodies
            .into_iter()
            .map(|b| node.make_op(actor.clone(), b))
            .collect();
        node.apply_ops(ops.clone()).map_err(|e| e.to_string())?;
        Ok(ops)
    }
    fn has_command_result(&self, command_op: &str) -> bool {
        self.node.upgrade().is_some_and(|n| {
            lock(&n.store)
                .has_command_result(command_op)
                .unwrap_or(false)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::http_base;

    #[test]
    fn the_relays_http_base_comes_from_its_sync_url() {
        for (sync, base) in [
            (
                "wss://astra.example.com/v1/sync",
                "https://astra.example.com",
            ),
            ("ws://127.0.0.1:8080/v1/sync", "http://127.0.0.1:8080"),
            (
                "wss://astra.example.com/v1/sync/",
                "https://astra.example.com",
            ),
            (
                "wss://astra.example.com/v1/sync?format=json",
                "https://astra.example.com",
            ),
            (
                "WSS://astra.example.com/v1/sync",
                "https://astra.example.com",
            ),
            ("wss://astra.example.com", "https://astra.example.com"),
            ("wss://astra.example.com/", "https://astra.example.com"),
            ("ws://[::1]:7420/v1/sync", "http://[::1]:7420"),
            // A relay served under a path keeps it.
            (
                "wss://example.com/astra/v1/sync",
                "https://example.com/astra",
            ),
            // The plain web address a node may be started with.
            ("https://astra.example.com", "https://astra.example.com"),
            ("http://127.0.0.1:8787", "http://127.0.0.1:8787"),
            (
                "https://astra.example.com/v1/sync",
                "https://astra.example.com",
            ),
        ] {
            assert_eq!(http_base(sync).as_deref(), Some(base), "{sync}");
        }
    }

    #[test]
    fn only_relay_addresses_with_a_host_have_one() {
        for sync in [
            "",
            "astra.example.com/v1/sync",
            "ftp://astra.example.com/v1/sync",
            "wss:///v1/sync",
            "wss://",
            "wss://someone:secret@astra.example.com/v1/sync",
        ] {
            assert_eq!(http_base(sync), None, "{sync}");
        }
    }
}
