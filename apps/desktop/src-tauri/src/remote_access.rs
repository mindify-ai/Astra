//! Remote access (Astra Pro): reach this computer's workspace from your phone, anywhere, through the relay.
//!
//! - **On a computer** (`remote_enable`): the node is offered through the relay with your Astra session
//!   ([`RemoteHost`]); phones pair with a key shown here (`remote_pairing_key`) and can be forgotten.
//! - **On a phone** (`remote_connect`): the app reopens on a replica of that computer's workspace, kept in its
//!   own store (`remotes/<node-id>`), and syncs it through the relay ([`RelayDialConnector`]). It runs no agents
//!   and loads no starter data: everything comes from the computer.
//!
//! The relay only splices Noise ciphertext between the two: it never sees the workspace. The session token is
//! kept in the settings like the sync server's; nothing here is synced.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use astra_node::Node;
use astra_node::pairing::{LanFiles, fingerprint_matches, pairing_key, parse_pairing_key};
use astra_node::remote::{PAIRING_TTL_SECS, RelayDialConnector, RemoteHost, RemoteHostConfig};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::{AppState, SessionInput, read_settings, write_settings};

/// A computer offering remote access, as the relay lists it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Computer {
    pub node_id: String,
    pub name: String,
    pub fingerprint: String,
    pub workspace_id: String,
    pub person_id: String,
}

/// The computer this app opens instead of its own workspace (a phone viewing your laptop).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewing {
    pub computer: Computer,
    /// The one-time code from the pairing key, until the first connection succeeds.
    pub pair_code: Option<String>,
}

/// A computer this app has paired with: its key fingerprint, pinned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Known {
    pub node_id: String,
    pub fingerprint: String,
}

/// Remote access settings (local, never synced).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteSettings {
    /// This computer offers its workspace through the relay.
    pub enabled: bool,
    /// The Astra session used for remote access when it is not the sync server's own (a local-only workspace).
    pub server: Option<String>,
    pub token: Option<String>,
    pub person: Option<serde_json::Value>,
    pub expires_at: Option<String>,
    /// The name your phone lists this computer under (default: its host name).
    pub name: Option<String>,
    pub viewing: Option<Viewing>,
    pub known: Vec<Known>,
}

/// The relay address and session token remote access uses: its own sign-in, else the sync server's.
fn session(root: &Path) -> Option<(String, String)> {
    let s = read_settings(root);
    match (s.remote.server, s.remote.token) {
        (Some(server), Some(token)) => Some((server, token)),
        _ => s
            .account
            .map(|a| a.server)
            .zip(s.relay_token)
            .filter(|(server, _)| !server.is_empty()),
    }
}

/// What the webview shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusOut {
    /// This computer's offer: `off` when remote access is not on here.
    host: serde_json::Value,
    server: Option<String>,
    person: Option<serde_json::Value>,
    name: String,
    devices: Vec<astra_node::pairing::Device>,
    viewing: Option<Computer>,
    signed_in: bool,
}

/// Remote access on this app.
pub struct RemoteAccess {
    root: PathBuf,
    node: Arc<Node>,
    app: AppHandle,
    host: Mutex<Option<RemoteHost>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The OS host name, else a plain label.
fn default_name() -> String {
    let raw = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        })
        .unwrap_or_default();
    let name = raw.trim().split('.').next().unwrap_or_default().trim();
    if name.is_empty() {
        "This computer".into()
    } else {
        name.to_string()
    }
}

impl RemoteAccess {
    /// Sets up remote access for the running node; starts offering it when it was on and this app is not itself
    /// viewing another computer.
    pub fn start(app: AppHandle, root: &Path, node: Arc<Node>) -> Self {
        let ra = RemoteAccess {
            root: root.to_path_buf(),
            node,
            app,
            host: Mutex::new(None),
        };
        let s = read_settings(root);
        if s.remote.enabled && s.remote.viewing.is_none() {
            ra.offer();
        }
        ra
    }

    fn files(&self) -> LanFiles {
        LanFiles::new(&self.root)
    }

    fn name(&self) -> String {
        read_settings(&self.root)
            .remote
            .name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(default_name)
    }

    /// (Re)starts the offer with the current session; no-op without one.
    fn offer(&self) {
        let Some((server, token)) = session(&self.root) else {
            return;
        };
        let files = self.files();
        let Ok(key) = files.key() else {
            return;
        };
        // `RemoteHost::start` spawns onto the current Tokio runtime, but this runs from the app's `setup` and from
        // sync commands, which are on the main thread with no runtime entered: enter Tauri's.
        let rt = tauri::async_runtime::handle();
        let _guard = rt.inner().enter();
        let host = RemoteHost::start(
            (*self.node).clone(),
            files,
            key,
            RemoteHostConfig {
                relay_url: server,
                token,
                name: self.name(),
            },
        );
        let mut watch = host.watch();
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            while watch.changed().await.is_ok() {
                let status = watch.borrow().clone();
                let _ = app.emit("astra://remote", serde_json::json!({ "host": status }));
            }
        });
        *lock(&self.host) = Some(host);
    }

    fn status(&self) -> StatusOut {
        let s = read_settings(&self.root);
        let host = match lock(&self.host).as_ref() {
            Some(h) => serde_json::to_value(h.status()).unwrap_or_default(),
            None => serde_json::json!({ "state": "off" }),
        };
        let person = s
            .remote
            .person
            .clone()
            .or_else(|| s.account.as_ref().map(|a| a.person.clone()));
        StatusOut {
            host,
            server: session(&self.root).map(|(server, _)| server),
            person,
            name: self.name(),
            devices: self.files().devices(),
            viewing: s.remote.viewing.map(|v| v.computer),
            signed_in: session(&self.root).is_some(),
        }
    }

    fn stop_offer(&self) {
        if let Some(h) = lock(&self.host).take() {
            h.stop();
        }
    }
}

/// The node a phone opens to view `viewing`: its own store, the computer's workspace and person, no agents, no
/// starter data; then syncing through the relay.
pub async fn open_viewer(root: &Path, node_id: &str, viewing: &Viewing) -> Result<Node, String> {
    let c = &viewing.computer;
    let dir = viewer_dir(root, &c.node_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let node = Node::open(astra_node::NodeConfig {
        data_dir: dir,
        node_id: node_id.to_string(),
        workspace_id: c.workspace_id.clone(),
        me: c.person_id.clone(),
        runtime: false,
        relay: None,
        seed_if_empty: None,
        name: None,
        opencode_bin: None,
        llm_session: None,
    })
    .await
    .map_err(|e| e.to_string())?;
    let (server, token) = session(root).ok_or("notSignedIn")?;
    let key = LanFiles::new(root).key().map_err(|e| e.to_string())?;
    node.connect_peer(
        &c.fingerprint,
        Arc::new(RelayDialConnector {
            relay_url: server,
            token,
            node_id: c.node_id.clone(),
            fingerprint: c.fingerprint.clone(),
            key,
        }),
        viewing
            .pair_code
            .as_ref()
            .map(|code| format!("pair:{code}")),
    )
    .map_err(|e| e.to_string())?;
    Ok(node)
}

/// Once the viewer first connects, the computer is paired: remember its fingerprint and drop the used code.
pub fn remember_when_online(root: PathBuf, node: Arc<Node>) {
    let mut rx = node.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            let online = match rx.recv().await {
                Ok(astra_node::NodeEvent::Connectivity(c)) => c.online,
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    node.connectivity().online
                }
                Err(_) => return,
            };
            if !online {
                continue;
            }
            let mut s = read_settings(&root);
            if let Some(v) = s.remote.viewing.as_mut() {
                let known = Known {
                    node_id: v.computer.node_id.clone(),
                    fingerprint: v.computer.fingerprint.clone(),
                };
                v.pair_code = None;
                s.remote.known.retain(|k| k.node_id != known.node_id);
                s.remote.known.push(known);
                let _ = write_settings(&root, &s);
            }
            return;
        }
    });
}

/// `remotes/<node-id>`: a viewed computer's replica, apart from this app's own workspaces.
fn viewer_dir(root: &Path, node_id: &str) -> Result<PathBuf, String> {
    let ok = !node_id.is_empty()
        && node_id.len() <= 128
        && node_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !ok {
        return Err(format!("unexpected node id: {node_id}"));
    }
    Ok(root.join("remotes").join(node_id))
}

// ── Commands ──

#[tauri::command]
pub fn remote_status(ra: State<'_, RemoteAccess>) -> StatusOut {
    ra.status()
}

/// Signs remote access in to `server` with an Astra session, without changing this app's workspace (a
/// local-only workspace, or a phone). Restarts the offer when remote access is on.
#[tauri::command]
pub fn remote_sign_in(
    ra: State<'_, RemoteAccess>,
    server: String,
    session: SessionInput,
) -> Result<StatusOut, String> {
    let server = server.trim().trim_end_matches('/').to_string();
    if !(server.starts_with("https://") || server.starts_with("http://")) {
        return Err(format!("not a sync server address: {server}"));
    }
    let mut s = read_settings(&ra.root);
    s.remote.server = Some(server);
    s.remote.token = Some(session.token);
    s.remote.person = Some(session.person);
    s.remote.expires_at = Some(session.expires_at);
    let on = s.remote.enabled && s.remote.viewing.is_none();
    write_settings(&ra.root, &s).map_err(|e| e.to_string())?;
    if on {
        ra.stop_offer();
        ra.offer();
    }
    Ok(ra.status())
}

/// Turns remote access on for this computer, listed under `name` (default: its host name). Uses the session
/// from `remote_sign_in`, else the sync server this app is signed in to (`notSignedIn` without either).
#[tauri::command]
pub fn remote_enable(
    ra: State<'_, RemoteAccess>,
    name: Option<String>,
) -> Result<StatusOut, String> {
    let mut s = read_settings(&ra.root);
    if s.remote.viewing.is_some() {
        return Err("viewingRemote".into());
    }
    if self::session(&ra.root).is_none() {
        return Err("notSignedIn".into());
    }
    if let Some(name) = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()) {
        if name.chars().count() > 80 || name.chars().any(char::is_control) {
            return Err("badName".into());
        }
        s.remote.name = Some(name);
    }
    s.remote.enabled = true;
    write_settings(&ra.root, &s).map_err(|e| e.to_string())?;
    ra.stop_offer();
    ra.offer();
    Ok(ra.status())
}

/// Turns remote access off: disconnects every phone. Paired phones stay paired.
#[tauri::command]
pub fn remote_disable(ra: State<'_, RemoteAccess>) -> Result<StatusOut, String> {
    let mut s = read_settings(&ra.root);
    s.remote.enabled = false;
    write_settings(&ra.root, &s).map_err(|e| e.to_string())?;
    ra.stop_offer();
    let _ = ra.app.emit(
        "astra://remote",
        serde_json::json!({ "host": { "state": "off" } }),
    );
    Ok(ra.status())
}

/// A new pairing key for a phone, valid for ten minutes.
#[tauri::command]
pub fn remote_pairing_key(ra: State<'_, RemoteAccess>) -> Result<serde_json::Value, String> {
    let files = ra.files();
    let key = files.key().map_err(|e| e.to_string())?;
    let code = files
        .create_code(PAIRING_TTL_SECS)
        .map_err(|e| e.to_string())?;
    let fp = astra_node::noise::fingerprint(&key.public);
    Ok(serde_json::json!({
        "key": pairing_key(&code, &fp),
        "expiresInSecs": PAIRING_TTL_SECS,
    }))
}

/// Forgets a paired phone; it is cut off and must pair again.
#[tauri::command]
pub fn remote_forget(ra: State<'_, RemoteAccess>, public_key: String) -> Result<StatusOut, String> {
    ra.files()
        .remove_device(&public_key)
        .map_err(|e| e.to_string())?;
    Ok(ra.status())
}

/// A computer in the list, with whether this app has paired with it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerOut {
    #[serde(flatten)]
    computer: Computer,
    since: String,
    paired: bool,
}

/// Your computers offering remote access now. Errors: `notSignedIn`, `unauthorized`, `proRequired`,
/// `network`, `server`.
#[tauri::command]
pub async fn remote_computers(ra: State<'_, RemoteAccess>) -> Result<Vec<ComputerOut>, String> {
    let (server, token) = session(&ra.root).ok_or("notSignedIn")?;
    let base = server.trim_end_matches('/');
    let res = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| "network")?
        .get(format!("{base}/v1/remote/hosts"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "network")?;
    match res.status().as_u16() {
        200 => {}
        401 => return Err("unauthorized".into()),
        403 => return Err("proRequired".into()),
        _ => return Err("server".into()),
    }
    #[derive(Deserialize)]
    struct Listed {
        hosts: Vec<Host>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Host {
        #[serde(flatten)]
        computer: Computer,
        since: String,
    }
    let listed: Listed = res.json().await.map_err(|_| "server")?;
    let known = read_settings(&ra.root).remote.known;
    let me = ra.node.node_id().to_string();
    Ok(listed
        .hosts
        .into_iter()
        // This computer, when it offers itself too.
        .filter(|h| h.computer.node_id != me)
        .map(|h| {
            let paired = known.iter().any(|k| {
                k.node_id == h.computer.node_id
                    && k.fingerprint.eq_ignore_ascii_case(&h.computer.fingerprint)
            });
            ComputerOut {
                computer: h.computer,
                since: h.since,
                paired,
            }
        })
        .collect())
}

/// Opens one of your computers: the app reopens on its workspace. A computer this app has not paired with
/// needs the pairing key it shows (`badKey` when it does not parse, `keyMismatch` when it belongs to another
/// computer or the relay listed a different key).
#[tauri::command]
pub fn remote_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    ra: State<'_, RemoteAccess>,
    computer: Computer,
    pairing_key: Option<String>,
) -> Result<(), String> {
    viewer_dir(&ra.root, &computer.node_id)?;
    if computer.fingerprint.len() != 64
        || !computer.fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("keyMismatch".into());
    }
    let mut s = read_settings(&ra.root);
    let paired = s.remote.known.iter().any(|k| {
        k.node_id == computer.node_id && k.fingerprint.eq_ignore_ascii_case(&computer.fingerprint)
    });
    let pair_code = match pairing_key.filter(|k| !k.trim().is_empty()) {
        Some(key) => {
            let (code, prefix) = parse_pairing_key(&key).ok_or("badKey")?;
            if !fingerprint_matches(&computer.fingerprint, &prefix) {
                return Err("keyMismatch".into());
            }
            Some(code)
        }
        None if paired => None,
        None => return Err("badKey".into()),
    };
    session(&ra.root).ok_or("notSignedIn")?;
    ra.stop_offer();
    s.remote.viewing = Some(Viewing {
        computer,
        pair_code,
    });
    write_settings(&ra.root, &s).map_err(|e| e.to_string())?;
    crate::stop(&app, &state);
    app.restart()
}

/// Back to this app's own workspace.
#[tauri::command]
pub fn remote_disconnect(
    app: AppHandle,
    state: State<'_, AppState>,
    ra: State<'_, RemoteAccess>,
) -> Result<(), String> {
    let mut s = read_settings(&ra.root);
    s.remote.viewing = None;
    write_settings(&ra.root, &s).map_err(|e| e.to_string())?;
    crate::stop(&app, &state);
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewed_computers_get_their_own_store() {
        let root = Path::new("/data");
        assert_eq!(
            viewer_dir(root, "n-01jabc").expect("dir"),
            root.join("remotes").join("n-01jabc")
        );
        assert!(viewer_dir(root, "../etc").is_err());
        assert!(viewer_dir(root, "").is_err());
    }
}
