//! Astra for the native iOS and Android apps.
//!
//! [`Astra`] signs a person in and opens their workspace; [`Workspace`] is that workspace, syncing in this process
//! and answering with views shaped like screens. The apps never see the op log or the [`State`]: a
//! [`WorkspaceListener`] says that something changed and the app asks for the view again. Text people read belongs
//! to the apps, so everything here is a value or an enum.
//!
//! Opening and closing a workspace happens in process. Restarting to change workspace, as the desktop app does,
//! is not possible on iOS.
//!
//! [`State`]: astra_protocol::State

mod actions;
mod auth;
mod control;
mod views;
mod workspace;

use std::path::PathBuf;
use std::sync::Arc;

pub use auth::{BrowserSignIn, CodeProgress, CodeSignIn, Session};
pub use control::ControlMessage;
pub use views::{
    AgentRow, AgentStatus, ApprovalRow, ApprovalState, Checks, ComputerChoice, Connection,
    DiffFile, DiffKind, DiffLine, MissionLine, MissionRow, MissionStatus, MissionView, Notice,
    RepositoryChoice, ResultRow, Role, StartOptions, Step, ThreadMessage, Tone, Who, WorkspaceView,
};
pub use workspace::{Workspace, WorkspaceListener};

uniffi::setup_scaffolding!();

/// The hosted sync server, used unless the person names another.
pub const DEFAULT_SERVER: &str = "https://goastra.cloud.run";

/// Why something didn't work, for the app to explain.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum AstraError {
    #[error("not a server address")]
    BadServer,
    #[error("the sync server could not be reached")]
    Network,
    /// The person said no on the sign-in page.
    #[error("sign-in was refused")]
    Denied,
    /// The sign-in took too long, was already used, or belongs to another attempt.
    #[error("sign-in expired")]
    Expired,
    /// The server does not offer this way to sign in.
    #[error("this server does not offer that sign-in")]
    NotOffered,
    #[error("the sync server answered unexpectedly: {detail}")]
    Server { detail: String },
    /// This device could not keep the workspace (no space, no permission, a damaged file).
    #[error("storage: {detail}")]
    Storage { detail: String },
    /// A mission cannot start: there is nothing to do, or the repository or computer is not in this workspace.
    #[error("the mission cannot start")]
    CannotStart,
}

pub(crate) type Result<T> = std::result::Result<T, AstraError>;

pub(crate) fn storage(e: impl std::fmt::Display) -> AstraError {
    AstraError::Storage {
        detail: e.to_string(),
    }
}

/// The app's one entry point. Make one per process.
#[derive(uniffi::Object)]
pub struct Astra {
    data_dir: PathBuf,
    node_id: String,
    http: reqwest::Client,
    /// `None` only while dropping.
    runtime: Option<tokio::runtime::Runtime>,
}

impl Drop for Astra {
    fn drop(&mut self) {
        // Waiting for the runtime's threads, as its own drop does, panics on a thread that runs async code.
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

#[uniffi::export]
impl Astra {
    /// Keeps workspaces under `data_dir`, a directory private to the app that backups leave out.
    #[uniffi::constructor]
    pub fn new(data_dir: String) -> Result<Arc<Self>> {
        let data_dir = PathBuf::from(data_dir);
        std::fs::create_dir_all(&data_dir).map_err(storage)?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("astra-core")
            .enable_all()
            .build()
            .map_err(storage)?;
        Ok(Arc::new(Astra {
            node_id: node_id(&data_dir)?,
            http: auth::http_client()?,
            data_dir,
            runtime: Some(runtime),
        }))
    }

    /// Starts a sign-in in the system browser. Open `url`, wait for `callback_scheme`, then
    /// [`Astra::finish_sign_in`].
    pub fn begin_sign_in(&self, server: String) -> Result<BrowserSignIn> {
        auth::begin(&server)
    }

    /// Finishes a sign-in with the address the browser came back with.
    pub async fn finish_sign_in(
        &self,
        sign_in: BrowserSignIn,
        callback: String,
    ) -> Result<Session> {
        let http = self.http.clone();
        self.run(async move { auth::finish(&http, &sign_in, &callback).await })
            .await
    }

    /// Starts a GitHub sign-in with a code typed on GitHub's page. Works on servers that don't yet know the
    /// phone apps' callback.
    pub async fn begin_code_sign_in(&self, server: String) -> Result<CodeSignIn> {
        let http = self.http.clone();
        self.run(async move { auth::begin_code(&http, &server).await })
            .await
    }

    /// Asks once whether the code was entered. Wait `interval_seconds` between calls.
    pub async fn check_code_sign_in(&self, sign_in: CodeSignIn) -> Result<CodeProgress> {
        let http = self.http.clone();
        self.run(async move { auth::check_code(&http, &sign_in).await })
            .await
    }

    /// Signs in by name alone, on a development server (`ASTRA_DEV_AUTH=1`). Every other server refuses.
    pub async fn developer_sign_in(&self, server: String, name: String) -> Result<Session> {
        let http = self.http.clone();
        self.run(async move { auth::developer(&http, &server, &name).await })
            .await
    }

    /// Opens the session's workspace and starts syncing. What is already on the device shows at once.
    pub async fn open(
        &self,
        session: Session,
        listener: Arc<dyn WorkspaceListener>,
    ) -> Result<Arc<Workspace>> {
        let dir = self.workspace_dir(&session);
        let node_id = self.node_id.clone();
        self.run(async move { Workspace::open(dir, node_id, session, listener).await })
            .await
    }

    /// Deletes this device's copy of the session's workspace, for signing out. [`Workspace::stop`] it first. The
    /// server's copy stays.
    pub fn forget(&self, session: Session) -> Result<()> {
        match std::fs::remove_dir_all(self.workspace_dir(&session)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(storage(e)),
            _ => Ok(()),
        }
    }
}

impl Astra {
    /// Runs `work` on the core's own threads, whatever executor the app awaits on. It stops if the app gives up.
    async fn run<T: Send + 'static>(
        &self,
        work: impl Future<Output = Result<T>> + Send + 'static,
    ) -> Result<T> {
        struct Abort(tokio::task::AbortHandle);
        impl Drop for Abort {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let Some(runtime) = &self.runtime else {
            return Err(storage("closed"));
        };
        let task = runtime.spawn(work);
        let _abort = Abort(task.abort_handle());
        task.await.unwrap_or_else(|e| {
            Err(AstraError::Server {
                detail: e.to_string(),
            })
        })
    }

    /// One directory per server and workspace: two servers may use the same workspace id. Hashed, because a
    /// server chose the id and it must not name a path.
    fn workspace_dir(&self, session: &Session) -> PathBuf {
        use sha2::{Digest, Sha256};
        let key = Sha256::digest(format!("{}\n{}", session.server, session.workspace_id));
        self.data_dir.join("workspaces").join(hex::encode(key))
    }
}

/// This install's node id, made on first use.
fn node_id(data_dir: &std::path::Path) -> Result<String> {
    let path = data_dir.join("node-id");
    match std::fs::read_to_string(&path) {
        Ok(id) if !id.trim().is_empty() => return Ok(id.trim().to_string()),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(storage(e)),
        _ => {}
    }
    let id = format!("n-{}", ulid::Ulid::generate().to_string().to_lowercase());
    std::fs::write(&path, &id).map_err(storage)?;
    Ok(id)
}

/// The hosted sync server's address.
#[uniffi::export]
pub fn default_server() -> String {
    DEFAULT_SERVER.into()
}

/// A session as text, for the iOS Keychain or a value encrypted with the Android Keystore. It holds the token.
#[uniffi::export]
pub fn encode_session(session: Session) -> String {
    serde_json::to_string(&session).unwrap_or_default()
}

/// The session [`encode_session`] wrote, or `None` if it is damaged or has expired.
#[uniffi::export]
pub fn decode_session(text: String) -> Option<Session> {
    serde_json::from_str::<Session>(&text)
        .ok()
        .filter(|s| !s.expired())
}

/// Routes served by Astra Web, relative to the signed-in server. Never pass a native session to a browser.
#[derive(uniffi::Record)]
pub struct WebTool {
    pub title: String,
    pub path: String,
}

#[uniffi::export]
pub fn web_tools() -> Vec<WebTool> {
    [
        ("Radar & activity", "/control"),
        ("Board", "/board"),
        ("Code", "/code"),
        ("Git", "/git"),
        ("Agents", "/agents"),
        ("Skills & MCP", "/skills"),
        ("Notes", "/notes"),
        ("People", "/people"),
        ("Remote hosts", "/remotes"),
        ("Robotics", "/robotics"),
        ("GPU compute", "/gpu"),
        ("Thermal design", "/thermal"),
        ("Settings", "/settings"),
        ("Guide", "/guide"),
    ]
    .into_iter()
    .map(|(title, path)| WebTool {
        title: title.into(),
        path: path.into(),
    })
    .collect()
}
