//! Remote SSH hosts as runner nodes, the way an editor's remote-SSH extension works: pick a host from
//! `~/.ssh/config` (or type `user@host[:port]`), and Astra uses the system `ssh` to start `astrad` there and
//! keeps it connected. The host then shows up as a runner node, so agents can run on it.
//!
//! - **Local-only workspace** ([`Upstream::Peer`]): the host's `astrad` serves LAN sync on its loopback only;
//!   an `ssh -L` tunnel reaches it, and this desktop syncs through it ([`astra_node::Node::connect_peer`],
//!   pairing with a one-time code the first time). One host at a time: the node has one upstream slot.
//! - **Signed in** ([`Upstream::Relay`]): the host's `astrad` syncs with the sync server on its own, so any
//!   number of hosts can run at once, and they keep running when this app closes.
//!
//! GitHub Codespaces connect the same way ([`codespaces`]): `codespace:<name>` is reached through your own
//! `gh codespace ssh`, which starts the codespace and tunnels `ssh` to it, and becomes a runner node like any
//! other host.
//!
//! Once a host is connected, its ports can be forwarded here ([`ports`]): Astra lists what listens on the
//! host's `localhost`, and forwards one to the same port on this machine's loopback, so a dev server running in
//! a codespace opens in this machine's browser at `http://localhost:<port>`.
//!
//! Nothing here asks for a password: `ssh` runs with `BatchMode=yes`, using your keys, agent and config.
//! A host without `astrad` is an error ([`SshStatus::missing`] says what the host runs), unless the connect
//! may install it ([`Remotes::connect_with`]): then Astra builds it there first, in your home directory.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use astra_node::Node;
use astra_node::noise::{self, NoiseWsConnector, StaticKey};
use serde::{Deserialize, Serialize};
use tokio::task::JoinHandle;

pub mod codespaces;
mod desktop;
pub mod files;
mod hosts;
pub mod ports;
mod script;
mod transport;

pub use codespaces::{
    CodespaceEntry, Gh, SystemGh, codespace_alias, codespace_name, valid_codespace_name,
};
pub use desktop::{DEFAULT_DESKTOP_PORT, DesktopView, Desktops};
pub use files::{RemoteEntry, RemoteKind, Session};
pub use hosts::{
    Destination, config_hosts, home_dir, parse_destination, ssh_node_id, valid_destination,
};
pub use ports::{ForwardedPort, ListeningPort};
pub use script::{ASTRAD_SOURCE, Upstream};
pub use transport::{CommandLine, HostRef, SystemSsh, Transport, Tunnel};

use hosts::SavedHosts;
use script::{InstallResult, Start, StartResult};

#[derive(Debug, thiserror::Error)]
pub enum RemoteError {
    #[error("Not an SSH destination: {0}")]
    Invalid(String),
    #[error("Unknown host: {0}")]
    Unknown(String),
    #[error("{0}")]
    Ssh(String),
    #[error("{0}")]
    Node(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T, E = RemoteError> = std::result::Result<T, E>;

/// Where a host is listed from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    /// A `Host` in `~/.ssh/config`.
    Config,
    /// Added in Astra.
    Saved,
    /// A GitHub codespace, from `gh codespace list`.
    Codespace,
}

/// A host you can connect to (`SshHostEntry` in `@astra/client`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostEntry {
    pub alias: String,
    pub source: Source,
    /// The runner node id the host gets in this workspace.
    pub node_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshState {
    Idle,
    Connecting,
    /// Building `astrad` on a host that has none; `detail` says what it is doing.
    Installing,
    Starting,
    Connected,
    Error,
}

/// `astrad` is not installed on the host: what it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshMissing {
    pub os: String,
    pub arch: String,
}

/// Where a connection is (`SshStatus` in `@astra/client`; optional values are explicit `null`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshStatus {
    pub alias: String,
    pub state: SshState,
    pub detail: Option<String>,
    pub missing: Option<SshMissing>,
}

impl SshStatus {
    fn new(alias: &str, state: SshState) -> SshStatus {
        SshStatus {
            alias: alias.into(),
            state,
            detail: None,
            missing: None,
        }
    }
    fn detail(mut self, detail: impl Into<String>) -> SshStatus {
        self.detail = Some(detail.into());
        self
    }
}

/// What [`Remotes`] needs to know.
#[derive(Debug, Clone)]
pub struct RemotesConfig {
    /// Where the hosts you add and this desktop's pairing key are kept (local, never synced).
    pub dir: PathBuf,
    /// Your ssh config (default `~/.ssh/config`).
    pub ssh_config: Option<PathBuf>,
    pub workspace_id: String,
    /// The person the hosts' `astrad` acts for (this desktop's `me`).
    pub me: String,
    pub upstream: Upstream,
    /// How long to wait for the host's `astrad` to answer through the tunnel.
    pub online_timeout: Duration,
    /// How often a host that is installing `astrad` is asked how far it is.
    pub install_poll: Duration,
    /// How long an install may take before Astra stops waiting for it.
    pub install_timeout: Duration,
}

impl RemotesConfig {
    pub fn new(
        dir: impl Into<PathBuf>,
        workspace_id: impl Into<String>,
        me: impl Into<String>,
        upstream: Upstream,
    ) -> RemotesConfig {
        RemotesConfig {
            dir: dir.into(),
            ssh_config: home_dir().map(|h| h.join(".ssh").join("config")),
            workspace_id: workspace_id.into(),
            me: me.into(),
            upstream,
            online_timeout: Duration::from_secs(20),
            install_poll: Duration::from_secs(5),
            install_timeout: Duration::from_secs(60 * 60),
        }
    }
}

type Listener = Box<dyn Fn(&SshStatus) + Send + Sync>;

/// The SSH hosts of one desktop node: lists them, connects and disconnects them, and reports their status.
#[derive(Clone)]
pub struct Remotes {
    inner: Arc<Inner>,
}

struct Inner {
    config: RemotesConfig,
    node: Node,
    transport: Arc<dyn Transport>,
    /// The GitHub CLI, for listing codespaces and reading their state.
    gh: Arc<dyn Gh>,
    listener: Listener,
    conns: Mutex<HashMap<String, Conn>>,
    /// The host whose tunnel this node syncs through (peer mode).
    peer: Mutex<Option<String>>,
    key: Mutex<Option<StaticKey>>,
    /// Each connected host's file session for the code editor, opened on first use.
    sessions: Mutex<HashMap<String, SessionSlot>>,
    /// Ports forwarded from connected hosts, by alias and port on the host.
    forwards: Mutex<HashMap<(String, u16), Forward>>,
}

/// An open port forward: dropping it closes its `ssh`.
struct Forward {
    tunnel: Box<dyn Tunnel>,
}

/// A host's file session: one request at a time; `None` until opened, and again after it failed.
type SessionSlot = Arc<tokio::sync::Mutex<Option<Session>>>;

struct Conn {
    status: SshStatus,
    /// Bumped by every connect and disconnect, so a superseded task's updates are dropped.
    epoch: u64,
    task: Option<JoinHandle<()>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Values that go into the host's shell script and paths: kept to a safe alphabet.
fn safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

impl Remotes {
    /// SSH hosts for `node`, through the system `ssh`. `listener` hears every status change.
    pub fn new(
        config: RemotesConfig,
        node: Node,
        listener: impl Fn(&SshStatus) + Send + Sync + 'static,
    ) -> Remotes {
        Self::with_transport(config, node, Arc::new(SystemSsh::default()), listener)
    }

    pub fn with_transport(
        config: RemotesConfig,
        node: Node,
        transport: Arc<dyn Transport>,
        listener: impl Fn(&SshStatus) + Send + Sync + 'static,
    ) -> Remotes {
        Self::with_parts(
            config,
            node,
            transport,
            Arc::new(SystemGh::default()),
            listener,
        )
    }

    /// Like [`Remotes::with_transport`], with the GitHub CLI that lists codespaces and reads their state.
    pub fn with_parts(
        config: RemotesConfig,
        node: Node,
        transport: Arc<dyn Transport>,
        gh: Arc<dyn Gh>,
        listener: impl Fn(&SshStatus) + Send + Sync + 'static,
    ) -> Remotes {
        Remotes {
            inner: Arc::new(Inner {
                config,
                node,
                transport,
                gh,
                listener: Box::new(listener),
                conns: Mutex::new(HashMap::new()),
                peer: Mutex::new(None),
                key: Mutex::new(None),
                sessions: Mutex::new(HashMap::new()),
                forwards: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// True when only one host can be connected at a time (peer mode).
    pub fn single(&self) -> bool {
        matches!(self.inner.config.upstream, Upstream::Peer)
    }

    fn config_aliases(&self) -> Vec<String> {
        self.inner
            .config
            .ssh_config
            .as_deref()
            .map(config_hosts)
            .unwrap_or_default()
    }

    fn entry(&self, alias: &str, source: Source) -> SshHostEntry {
        SshHostEntry {
            alias: alias.into(),
            source,
            node_id: ssh_node_id(alias, &self.inner.config.workspace_id),
        }
    }

    /// Hosts from your ssh config, then the ones you added.
    pub fn hosts(&self) -> Vec<SshHostEntry> {
        let config = self.config_aliases();
        let saved = SavedHosts::load(&self.inner.config.dir).hosts;
        config
            .iter()
            .map(|a| self.entry(a, Source::Config))
            .chain(
                saved
                    .iter()
                    .filter(|a| !config.contains(a))
                    .map(|a| self.entry(a, Source::Saved)),
            )
            .collect()
    }

    fn host_ref(&self, alias: &str) -> Result<HostRef> {
        if let Some(name) = codespace_name(alias) {
            return Ok(HostRef::codespace(alias, name));
        }
        if alias.starts_with(codespaces::CODESPACE_PREFIX) {
            return Err(RemoteError::Invalid(alias.into()));
        }
        if self.config_aliases().iter().any(|a| a == alias) {
            return Ok(HostRef::config(alias));
        }
        let saved = SavedHosts::load(&self.inner.config.dir);
        if saved.hosts.iter().any(|a| a == alias) {
            let accept_new = saved.accept_new.iter().any(|a| a == alias);
            return HostRef::saved(alias, accept_new)
                .ok_or_else(|| RemoteError::Invalid(alias.into()));
        }
        Err(RemoteError::Unknown(alias.into()))
    }

    /// Your GitHub codespaces, through `gh codespace list` (any of them can be connected by its `alias`).
    /// Fails with what to do when `gh` is missing or not signed in with access to codespaces.
    pub async fn codespaces(&self) -> Result<Vec<CodespaceEntry>> {
        let out = self.inner.gh.run(&codespaces::list_args()).await?;
        let workspace = self.inner.config.workspace_id.clone();
        codespaces::parse_list(&out, |alias| ssh_node_id(alias, &workspace))
    }

    /// Stops a codespace on GitHub (it stops billing for compute; its disk is kept), disconnecting it first.
    pub async fn stop_codespace(&self, name: &str) -> Result<()> {
        if !valid_codespace_name(name) {
            return Err(RemoteError::Invalid(name.into()));
        }
        if let Some(task) = self.close(&codespace_alias(name)) {
            let _ = task.await;
        }
        self.inner.gh.run(&codespaces::stop_args(name)).await?;
        Ok(())
    }

    /// Saves `user@host[:port]` (or an alias). A host already in your ssh config is returned as it is.
    pub fn add(&self, destination: &str) -> Result<SshHostEntry> {
        self.add_with(destination, false)
    }

    /// Like [`Remotes::add`]. With `accept_new_host_key`, the host's key is accepted the first time Astra
    /// connects (`StrictHostKeyChecking=accept-new`) instead of failing until you have run `ssh` by hand: for a
    /// machine Astra has just rented, whose address came from its provider's API. A key that later changes is
    /// still refused, and a host from your ssh config keeps whatever your config says.
    pub fn add_with(&self, destination: &str, accept_new_host_key: bool) -> Result<SshHostEntry> {
        let alias = destination.trim();
        if codespace_name(alias).is_some() {
            // A codespace is listed by `gh`, not saved: it connects as it is.
            return Ok(self.entry(alias, Source::Codespace));
        }
        if !valid_destination(alias) {
            return Err(RemoteError::Invalid(if alias.is_empty() {
                "(empty)".into()
            } else {
                alias.into()
            }));
        }
        if self.config_aliases().iter().any(|a| a == alias) {
            return Ok(self.entry(alias, Source::Config));
        }
        let mut saved = SavedHosts::load(&self.inner.config.dir);
        let mut changed = false;
        if !saved.hosts.iter().any(|a| a == alias) {
            saved.hosts.push(alias.into());
            changed = true;
        }
        // Only ever turned on here: adding the same host again by hand does not take the trust back.
        if accept_new_host_key && !saved.accept_new.iter().any(|a| a == alias) {
            saved.accept_new.push(alias.into());
            changed = true;
        }
        if changed {
            saved.save(&self.inner.config.dir)?;
        }
        Ok(self.entry(alias, Source::Saved))
    }

    /// Forgets a host you added, disconnecting it first. Hosts from your ssh config stay listed.
    pub fn remove(&self, alias: &str) -> Result<()> {
        self.close(alias);
        let mut saved = SavedHosts::load(&self.inner.config.dir);
        let before = saved.hosts.len() + saved.accept_new.len();
        saved.hosts.retain(|a| a != alias);
        // An address is reused by the next machine: its trust goes with the host.
        saved.accept_new.retain(|a| a != alias);
        if saved.hosts.len() + saved.accept_new.len() != before {
            saved.save(&self.inner.config.dir)?;
        }
        Ok(())
    }

    /// The status of every host that is not idle.
    pub fn statuses(&self) -> Vec<SshStatus> {
        let mut out: Vec<SshStatus> = lock(&self.inner.conns)
            .values()
            .filter(|c| c.status.state != SshState::Idle)
            .map(|c| c.status.clone())
            .collect();
        out.sort_by(|a, b| a.alias.cmp(&b.alias));
        out
    }

    /// Starts connecting `alias` (in peer mode, closing any other host first). Progress arrives through the
    /// listener. Must be called inside a tokio runtime. A host without `astrad` ends in an error that says so.
    pub fn connect(&self, alias: &str) -> Result<()> {
        self.connect_with(alias, false)
    }

    /// Like [`Remotes::connect`]. With `install`, a host without `astrad` gets it first: Astra installs Rust
    /// there when the host has none, builds `astrad` from its public source (about ten minutes on a small
    /// machine, reported as [`SshState::Installing`]), then connects. Everything goes into the signed-in
    /// user's home directory; nothing runs as root.
    pub fn connect_with(&self, alias: &str, install: bool) -> Result<()> {
        let host = self.host_ref(alias)?;
        let node_id = ssh_node_id(alias, &self.inner.config.workspace_id);
        for v in [
            node_id.as_str(),
            &self.inner.config.workspace_id,
            &self.inner.config.me,
        ] {
            if !safe_id(v) {
                return Err(RemoteError::Node(format!("unexpected id: {v}")));
            }
        }
        if self.single() {
            let others: Vec<String> = lock(&self.inner.conns)
                .iter()
                .filter(|(a, c)| a.as_str() != alias && c.status.state != SshState::Idle)
                .map(|(a, _)| a.clone())
                .collect();
            for other in others {
                self.close(&other);
            }
        }
        let epoch = {
            let mut conns = lock(&self.inner.conns);
            let conn = conns.entry(alias.to_string()).or_insert_with(|| Conn {
                status: SshStatus::new(alias, SshState::Idle),
                epoch: 0,
                task: None,
            });
            if let Some(t) = conn.task.take() {
                t.abort();
            }
            conn.epoch += 1;
            conn.epoch
        };
        self.inner
            .set(alias, epoch, SshStatus::new(alias, SshState::Connecting));
        let inner = self.inner.clone();
        let task = tokio::spawn(async move {
            inner.run(host, node_id, epoch, install).await;
        });
        let mut conns = lock(&self.inner.conns);
        match conns.get_mut(alias) {
            Some(c) if c.epoch == epoch => c.task = Some(task),
            _ => task.abort(),
        }
        Ok(())
    }

    /// Closes the connection to `alias`. With `stop_remote`, also stops `astrad` on the host (otherwise it keeps
    /// running, so the next connect is quick; signed in, it keeps syncing).
    pub async fn disconnect(&self, alias: &str, stop_remote: bool) -> Result<()> {
        let host = self.host_ref(alias);
        self.close(alias);
        if stop_remote {
            let host = host?;
            let node_id = ssh_node_id(alias, &self.inner.config.workspace_id);
            let out = self
                .inner
                .transport
                .run(&host, &script::stop(&node_id))
                .await?;
            if !out.lines().any(|l| l.trim() == "ASTRA_STOPPED") {
                return Err(RemoteError::Ssh(format!(
                    "could not stop astrad on {alias}: the host did not answer as expected"
                )));
            }
        }
        Ok(())
    }

    /// Closes every connection (the app is quitting or restarting). Hosts' `astrad` keeps running.
    pub fn shutdown(&self) {
        let aliases: Vec<String> = lock(&self.inner.conns).keys().cloned().collect();
        for alias in aliases {
            self.close(&alias);
        }
    }

    /// Like [`Remotes::shutdown`], but returns once every connection task is gone, so its `ssh` processes
    /// have been killed. Use it before the process exits without unwinding (e.g. an app restart).
    pub async fn close_all(&self) {
        let aliases: Vec<String> = lock(&self.inner.conns).keys().cloned().collect();
        for alias in aliases {
            if let Some(task) = self.close(&alias) {
                let _ = task.await;
            }
        }
    }

    /// Stops the connection task, drops the peer if it was this host, and reports idle. Returns the aborted
    /// task, which finishes once its `ssh` processes are killed.
    fn close(&self, alias: &str) -> Option<JoinHandle<()>> {
        let (epoch, task) = {
            let mut conns = lock(&self.inner.conns);
            let conn = conns.get_mut(alias)?;
            let task = conn.task.take();
            if let Some(t) = &task {
                t.abort();
            }
            conn.epoch += 1;
            (conn.epoch, task)
        };
        self.inner.release_peer(alias);
        // Its file session and forwarded ports end with it (dropping them kills their `ssh`).
        lock(&self.inner.sessions).remove(alias);
        let closed: Vec<Forward> = {
            let mut forwards = lock(&self.inner.forwards);
            let keys: Vec<(String, u16)> = forwards
                .keys()
                .filter(|(a, _)| a == alias)
                .cloned()
                .collect();
            keys.iter().filter_map(|k| forwards.remove(k)).collect()
        };
        drop(closed);
        self.inner
            .set(alias, epoch, SshStatus::new(alias, SshState::Idle));
        task
    }

    /// A connected host, for its files and shells: refused while it isn't connected, so neither starts a
    /// stopped codespace (and bills it) behind your back.
    fn connected(&self, alias: &str) -> Result<HostRef> {
        let host = self.host_ref(alias)?;
        let state = lock(&self.inner.conns)
            .get(alias)
            .map(|c| c.status.state)
            .unwrap_or(SshState::Idle);
        if state != SshState::Connected {
            return Err(RemoteError::Ssh(format!(
                "{alias} is not connected. Connect it from Remote hosts first."
            )));
        }
        Ok(host)
    }

    /// The command line that opens a login shell on a connected host, in `cwd` there when it exists, for the
    /// desktop's terminal to run in its own pseudo-terminal.
    pub fn shell(&self, alias: &str, cwd: Option<&str>) -> Result<CommandLine> {
        let host = self.connected(alias)?;
        let cwd = cwd.filter(|d| !d.is_empty());
        if let Some(dir) = cwd {
            files::check_root(dir)?;
        }
        self.inner
            .transport
            .command_line(&host, &files::shell_command(cwd), true)
    }

    /// Runs a file script on a connected host through its session, opening the session when there is none and
    /// trying once more on a fresh one when the old one turns out to be gone.
    async fn file_request(&self, alias: &str, script: &str) -> Result<files::Reply> {
        let host = self.connected(alias)?;
        let slot = lock(&self.inner.sessions)
            .entry(alias.to_string())
            .or_default()
            .clone();
        let mut session = slot.lock().await;
        for attempt in 0..2 {
            if session.is_none() {
                let line = self.inner.transport.command_line(&host, "sh", false)?;
                *session = Some(Session::open(&line, &host).await?);
            }
            let Some(s) = session.as_mut() else { continue };
            match s.exec(script).await {
                Ok(reply) => return Ok(reply),
                Err(e) => {
                    *session = None;
                    if attempt == 1 {
                        return Err(e);
                    }
                }
            }
        }
        Err(RemoteError::Ssh(format!("could not reach {alias}")))
    }

    /// The folder the editor opens on a connected host when you haven't picked one: a codespace's repository
    /// (`/workspaces/<repo>`), else your home folder there.
    pub async fn fs_home(&self, alias: &str) -> Result<String> {
        let out = files::ok(self.file_request(alias, files::home_script()).await?)?;
        files::parse_home(&out).ok_or_else(|| {
            RemoteError::Ssh(format!("{alias} did not say where its home folder is"))
        })
    }

    /// A folder's entries on a connected host, folders first. `root` is an absolute path there; `dir` is
    /// relative to it.
    pub async fn fs_list(&self, alias: &str, root: &str, dir: &str) -> Result<Vec<RemoteEntry>> {
        files::check_root(root)?;
        let dir = files::relative(dir)?;
        let out = files::ok(
            self.file_request(alias, &files::list_script(root, &dir))
                .await?,
        )?;
        Ok(files::parse_list(&out, &dir))
    }

    /// A file's bytes on a connected host, refusing one over `limit` bytes.
    pub async fn fs_read(
        &self,
        alias: &str,
        root: &str,
        path: &str,
        limit: u64,
    ) -> Result<Vec<u8>> {
        files::check_root(root)?;
        let path = files::relative(path)?;
        let size = if limit <= files::MAX_TEXT_BYTES {
            "2 MB"
        } else {
            "32 MB"
        };
        let out = files::ok(
            self.file_request(alias, &files::read_script(root, &path, limit, size))
                .await?,
        )?;
        let bytes = files::decode(&out)?;
        if bytes.len() as u64 > limit {
            return Err(RemoteError::Ssh(format!("{path} is larger than {size}.")));
        }
        Ok(bytes)
    }

    /// Replaces a file on a connected host (creating it when its folder exists).
    pub async fn fs_write(&self, alias: &str, root: &str, path: &str, bytes: &[u8]) -> Result<()> {
        files::check_root(root)?;
        let rel = files::relative(path)?;
        if rel == "." {
            return Err(RemoteError::Invalid("A file path is required.".into()));
        }
        if bytes.len() as u64 > files::MAX_BINARY_BYTES {
            return Err(RemoteError::Invalid(format!(
                "{rel} would be larger than 32 MB."
            )));
        }
        let script = files::write_script(root, &rel, bytes, &files::new_nonce());
        files::ok(self.file_request(alias, &script).await?)?;
        Ok(())
    }

    /// Makes an empty folder on a connected host.
    pub async fn fs_mkdir(&self, alias: &str, root: &str, path: &str) -> Result<()> {
        files::check_root(root)?;
        let rel = files::named(path)?;
        files::ok(
            self.file_request(alias, &files::mkdir_script(root, &rel))
                .await?,
        )?;
        Ok(())
    }

    /// Moves a file, or a folder with everything in it, on a connected host.
    pub async fn fs_rename(&self, alias: &str, root: &str, from: &str, to: &str) -> Result<()> {
        files::check_root(root)?;
        let (from, to) = (files::named(from)?, files::named(to)?);
        if from == to {
            return Ok(());
        }
        files::ok(
            self.file_request(alias, &files::rename_script(root, &from, &to))
                .await?,
        )?;
        Ok(())
    }

    /// Deletes a file, or a folder with everything in it, on a connected host.
    pub async fn fs_remove(&self, alias: &str, root: &str, path: &str) -> Result<()> {
        files::check_root(root)?;
        let rel = files::named(path)?;
        files::ok(
            self.file_request(alias, &files::remove_script(root, &rel))
                .await?,
        )?;
        Ok(())
    }

    /// The file as last committed on a connected host (git `HEAD` there), for the editor's diff. `None` when
    /// there is none, or it isn't UTF-8 text under 2 MB.
    pub async fn fs_base(&self, alias: &str, root: &str, path: &str) -> Result<Option<String>> {
        files::check_root(root)?;
        let rel = files::relative(path)?;
        let out = files::ok(
            self.file_request(alias, &files::base_script(root, &rel))
                .await?,
        )?;
        Ok(files::parse_base(&out)?.and_then(|b| String::from_utf8(b).ok()))
    }

    // ── Forwarded ports ─────────────────────────────────────────────────────────────────────────────────────

    /// The TCP ports listening on a connected host that a forward can reach (on its loopback or on every
    /// address), by number. Read through the host's file session, so asking often costs no new connection.
    pub async fn listening_ports(&self, alias: &str) -> Result<Vec<ListeningPort>> {
        let reply = self.file_request(alias, ports::LISTENING_SCRIPT).await?;
        Ok(ports::parse_listening(&String::from_utf8_lossy(&reply.out)))
    }

    /// Forwards `localhost:<remote_port>` on a connected host to this machine's loopback, on the same port
    /// when it is free here, or reuses the forward already open. Refused while the host isn't connected, so it
    /// never starts a stopped codespace.
    pub async fn forward_port(&self, alias: &str, remote_port: u16) -> Result<ForwardedPort> {
        if remote_port == 0 {
            return Err(RemoteError::Invalid("port 0".into()));
        }
        let host = self.connected(alias)?;
        let key = (alias.to_string(), remote_port);
        let existing = lock(&self.inner.forwards)
            .get(&key)
            .map(|f| f.tunnel.local_port());
        if let Some(local) = existing {
            if accepts(local).await {
                return Ok(ForwardedPort::new(alias, remote_port, local));
            }
            // Its ssh is gone (the link dropped): open a new one.
            lock(&self.inner.forwards).remove(&key);
        }
        let taken: Vec<u16> = lock(&self.inner.forwards)
            .values()
            .map(|f| f.tunnel.local_port())
            .collect();
        let want = (!taken.contains(&remote_port) && ports::local_port_free(remote_port))
            .then_some(remote_port);
        let tunnel = self
            .inner
            .transport
            .forward_on(&host, want, remote_port)
            .await?;
        // Disconnected while the forward opened: it closes with the connection.
        self.connected(alias)?;
        let local = tunnel.local_port();
        lock(&self.inner.forwards).insert(key, Forward { tunnel });
        Ok(ForwardedPort::new(alias, remote_port, local))
    }

    /// Stops forwarding a port. False when it wasn't forwarded.
    pub fn close_port(&self, alias: &str, remote_port: u16) -> bool {
        let closed = lock(&self.inner.forwards).remove(&(alias.to_string(), remote_port));
        closed.is_some()
    }

    /// Every port forwarded now, by host and port. A forward whose `ssh` has gone (the link dropped) is
    /// closed and left out.
    pub async fn forwarded_ports(&self) -> Vec<ForwardedPort> {
        let open: Vec<((String, u16), u16)> = lock(&self.inner.forwards)
            .iter()
            .map(|(k, f)| (k.clone(), f.tunnel.local_port()))
            .collect();
        let mut out = Vec::new();
        for ((alias, remote), local) in open {
            if accepts(local).await {
                out.push(ForwardedPort::new(&alias, remote, local));
            } else {
                let mut forwards = lock(&self.inner.forwards);
                if forwards
                    .get(&(alias.clone(), remote))
                    .is_some_and(|f| f.tunnel.local_port() == local)
                {
                    forwards.remove(&(alias, remote));
                }
            }
        }
        out.sort_by(|a, b| (&a.alias, a.remote_port).cmp(&(&b.alias, b.remote_port)));
        out
    }
}

/// Whether something accepts connections on this machine's loopback at `port`.
async fn accepts(port: u16) -> bool {
    tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_ok()
}

impl Inner {
    /// Records and reports `status`, unless a newer connect or disconnect took over.
    fn set(&self, alias: &str, epoch: u64, status: SshStatus) -> bool {
        {
            let mut conns = lock(&self.conns);
            match conns.get_mut(alias) {
                Some(c) if c.epoch == epoch => {
                    if c.status == status {
                        return true;
                    }
                    c.status = status.clone();
                }
                _ => return false,
            }
        }
        (self.listener)(&status);
        true
    }

    fn release_peer(&self, alias: &str) {
        let mut peer = lock(&self.peer);
        if peer.as_deref() == Some(alias) {
            *peer = None;
            self.node.disconnect_peer();
        }
    }

    /// This desktop's Noise key for pairing with hosts (created on first use).
    fn key(&self) -> Result<StaticKey> {
        let mut key = lock(&self.key);
        if let Some(k) = key.as_ref() {
            return Ok(k.clone());
        }
        std::fs::create_dir_all(&self.config.dir)?;
        let k = noise::load_or_create_key(&self.config.dir.join("ssh-device.key"))
            .map_err(|e| RemoteError::Node(format!("pairing key: {e}")))?;
        *key = Some(k.clone());
        Ok(k)
    }

    /// Why a codespace should not be reconnected: GitHub stopped it (its idle timeout, or someone stopped it),
    /// and `gh codespace ssh` would start it again, and bill it, without anyone asking. `None` when it is not a
    /// codespace, is running, or its state could not be read (then reconnecting goes ahead as for any host).
    async fn codespace_stopped(&self, host: &HostRef) -> Option<String> {
        let name = host.codespace.as_deref()?;
        let out = self.gh.run(&codespaces::state_args(name)).await.ok()?;
        let state = codespaces::parse_state(&out)?;
        codespaces::asleep(&state).then(|| {
            format!(
                "The codespace {name} stopped on GitHub (it was idle, or was stopped). Connect again to start it."
            )
        })
    }

    /// Connects and keeps the host connected: after a dropped link it retries with backoff until a newer
    /// connect or a disconnect takes over. Failing before ever connecting is an error you can act on instead.
    async fn run(self: Arc<Self>, host: HostRef, node_id: String, epoch: u64, install: bool) {
        let alias = host.alias.clone();
        let mut connected_once = false;
        let mut backoff = Duration::from_secs(2);
        loop {
            if connected_once && let Some(why) = self.codespace_stopped(&host).await {
                self.release_peer(&alias);
                self.set(
                    &alias,
                    epoch,
                    SshStatus::new(&alias, SshState::Error).detail(why),
                );
                return;
            }
            match self.attempt(&host, &node_id, epoch, install).await {
                Attempt::Held(why) => {
                    connected_once = true;
                    backoff = Duration::from_secs(2);
                    self.release_peer(&alias);
                    if !self.set(
                        &alias,
                        epoch,
                        SshStatus::new(&alias, SshState::Connecting)
                            .detail(format!("Reconnecting: {why}")),
                    ) {
                        return;
                    }
                }
                Attempt::Done => return,
                Attempt::Fatal(status) => {
                    self.release_peer(&alias);
                    self.set(&alias, epoch, status);
                    return;
                }
                Attempt::Failed(why) if connected_once => {
                    if !self.set(
                        &alias,
                        epoch,
                        SshStatus::new(&alias, SshState::Connecting)
                            .detail(format!("Reconnecting: {why}")),
                    ) {
                        return;
                    }
                }
                Attempt::Failed(why) => {
                    self.release_peer(&alias);
                    self.set(
                        &alias,
                        epoch,
                        SshStatus::new(&alias, SshState::Error).detail(why),
                    );
                    return;
                }
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }

    /// Installs `astrad` on a host that has none and waits for it: `Ok(true)` once it is there, `Ok(false)`
    /// when a newer connect or a disconnect took over (the host finishes the build on its own), and the reason
    /// when it failed. Each step is a short `ssh` run, so a link that drops mid-build costs nothing.
    async fn install(&self, host: &HostRef, epoch: u64) -> std::result::Result<bool, String> {
        let alias = host.alias.as_str();
        let installing = |detail: Option<String>| {
            let mut s = SshStatus::new(alias, SshState::Installing);
            s.detail = detail;
            s
        };
        if !self.set(alias, epoch, installing(None)) {
            return Ok(false);
        }
        let out = self
            .transport
            .run(host, &script::install_start())
            .await
            .map_err(|e| e.to_string())?;
        match script::parse_install(&out) {
            InstallResult::Installed => return Ok(true),
            InstallResult::Failed(why) => return Err(why),
            InstallResult::Running(_) => {}
        }
        let deadline = tokio::time::Instant::now() + self.config.install_timeout;
        let mut misses = 0;
        loop {
            tokio::time::sleep(self.config.install_poll).await;
            match self.transport.run(host, &script::install_poll()).await {
                Ok(out) => {
                    misses = 0;
                    match script::parse_install(&out) {
                        InstallResult::Installed => return Ok(true),
                        InstallResult::Failed(why) => return Err(why),
                        InstallResult::Running(line) => {
                            if !self.set(alias, epoch, installing(line)) {
                                return Ok(false);
                            }
                        }
                    }
                }
                // The build runs on the host whether or not this desktop can see it: a few misses are a
                // flaky link, not a failed install.
                Err(e) => {
                    misses += 1;
                    if misses >= 5 {
                        return Err(e.to_string());
                    }
                }
            }
            if tokio::time::Instant::now() > deadline {
                return Err(format!(
                    "astrad was still installing on {alias} when Astra stopped waiting. Connect again to pick it up."
                ));
            }
        }
    }

    async fn attempt(&self, host: &HostRef, node_id: &str, epoch: u64, install: bool) -> Attempt {
        let alias = host.alias.as_str();
        // Reach the host first, so "can't connect" and "can't start astrad" read differently.
        match self.transport.run(host, "echo ASTRA_OK\n").await {
            Ok(out) if out.lines().any(|l| l.trim() == "ASTRA_OK") => {}
            Ok(_) => {
                return Attempt::Failed(
                    "the host did not answer as expected (is its shell sh-compatible?)".into(),
                );
            }
            Err(e) => return Attempt::Failed(e.to_string()),
        }
        let script = script::start(&Start {
            node_id,
            workspace_id: &self.config.workspace_id,
            me: &self.config.me,
            upstream: &self.config.upstream,
        });
        // Installing happens at most once an attempt: a host still without `astrad` afterwards is an error.
        let mut may_install = install;
        let pairing = loop {
            if !self.set(alias, epoch, SshStatus::new(alias, SshState::Starting)) {
                return Attempt::Done;
            }
            let out = match self.transport.run(host, &script).await {
                Ok(out) => out,
                Err(e) => return Attempt::Failed(e.to_string()),
            };
            match script::parse_start(&out) {
                StartResult::Missing { os, arch } => {
                    let missing = |detail: String| {
                        let mut s = SshStatus::new(alias, SshState::Error).detail(detail);
                        s.missing = Some(SshMissing {
                            os: os.clone(),
                            arch: arch.clone(),
                        });
                        Attempt::Fatal(s)
                    };
                    if !may_install {
                        return missing(format!("astrad is not installed on {alias}"));
                    }
                    may_install = false;
                    match self.install(host, epoch).await {
                        Ok(true) => continue,
                        Ok(false) => return Attempt::Done,
                        Err(why) => return missing(why),
                    }
                }
                StartResult::Failed(why) => return Attempt::Failed(why),
                StartResult::Started => {
                    // Signed in: the host syncs with the server on its own; there is nothing to hold open.
                    self.set(alias, epoch, SshStatus::new(alias, SshState::Connected));
                    return Attempt::Done;
                }
                StartResult::Paired(p) => break p,
            }
        };
        let mut tunnel = match self.transport.forward(host, pairing.port).await {
            Ok(t) => t,
            Err(e) => return Attempt::Failed(e.to_string()),
        };
        let key = match self.key() {
            Ok(k) => k,
            Err(e) => return Attempt::Failed(e.to_string()),
        };
        {
            // Claim the peer slot only while this attempt is still current.
            let conns = lock(&self.conns);
            if conns.get(alias).map(|c| c.epoch) != Some(epoch) {
                return Attempt::Done;
            }
            let connector = NoiseWsConnector {
                url: format!("ws://127.0.0.1:{}/v1/lan", tunnel.local_port()),
                fingerprint: pairing.fingerprint.clone(),
                key,
            };
            if let Err(e) = self.node.connect_peer(
                &pairing.fingerprint,
                Arc::new(connector),
                Some(format!("pair:{}", pairing.code)),
            ) {
                return Attempt::Fatal(
                    SshStatus::new(alias, SshState::Error).detail(e.to_string()),
                );
            }
            *lock(&self.peer) = Some(alias.to_string());
        }
        let online = async {
            while !self.node.connectivity().online {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        tokio::select! {
            _ = tokio::time::timeout(self.config.online_timeout, online) => {}
            why = tunnel.closed() => return Attempt::Failed(why),
        }
        if !self.node.connectivity().online {
            return Attempt::Failed(format!(
                "astrad on {alias} did not answer through the tunnel (see ~/.astra/ssh/{node_id}/astrad.log there)"
            ));
        }
        if !self.set(alias, epoch, SshStatus::new(alias, SshState::Connected)) {
            return Attempt::Done;
        }
        Attempt::Held(tunnel.closed().await)
    }
}

enum Attempt {
    /// Was connected until the tunnel closed (why): reconnect.
    Held(String),
    /// Nothing more to do (connected without a tunnel, or superseded).
    Done,
    /// Can't work without you (e.g. `astrad` missing): stop with this status.
    Fatal(SshStatus),
    /// Failed (why): an error the first time, a retry after having connected.
    Failed(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses_serialize_like_the_client() {
        let mut s = SshStatus::new("box", SshState::Error).detail("nope");
        s.missing = Some(SshMissing {
            os: "linux".into(),
            arch: "x86_64".into(),
        });
        assert_eq!(
            serde_json::to_value(&s).expect("json"),
            serde_json::json!({
                "alias": "box", "state": "error", "detail": "nope",
                "missing": { "os": "linux", "arch": "x86_64" }
            })
        );
        assert_eq!(
            serde_json::to_value(SshStatus::new("box", SshState::Idle)).expect("json"),
            serde_json::json!({ "alias": "box", "state": "idle", "detail": null, "missing": null })
        );
        assert_eq!(
            serde_json::to_value(SshHostEntry {
                alias: "box".into(),
                source: Source::Config,
                node_id: "n".into()
            })
            .expect("json"),
            serde_json::json!({ "alias": "box", "source": "config", "nodeId": "n" })
        );
    }

    #[test]
    fn ids_for_scripts_are_safe() {
        assert!(safe_id("n-ssh-0123abcd"));
        assert!(safe_id("ws_local.1"));
        assert!(!safe_id("a b"));
        assert!(!safe_id("$(x)"));
        assert!(!safe_id(""));
    }
}
