//! Remote SSH hosts as runner nodes (desktop only), for `tauriSsh` in `@astra/client`. The work is in
//! `astra-remote`: it starts `astrad` on the host through the system `ssh` and keeps it connected. Status
//! changes reach the webview as `astra://ssh` events. GitHub codespaces connect the same way, under the alias
//! `codespace:<name>`, through your own `gh codespace ssh` and its sign-in (no GitHub token passes here).
//!
//! Signed in, each host's `astrad` syncs with the sync server on its own (the session token goes to the host
//! over ssh's stdin, never a command line). In a local-only workspace this node syncs through the one
//! connected host's tunnel.

use std::path::Path;
use std::sync::Arc;

use astra_node::Node;
use astra_remote::{CodespaceEntry, Remotes, RemotesConfig, SshHostEntry, SshStatus, Upstream};
use tauri::{AppHandle, Emitter, State};

pub struct Ssh(pub Remotes);

/// The SSH hosts of this app's node. `relay` is the sync server's URL and session token when signed in.
pub fn start(
    app: AppHandle,
    root: &Path,
    node: &Arc<Node>,
    workspace_id: &str,
    me: &str,
    relay: Option<(String, String)>,
) -> Ssh {
    let upstream = match relay {
        Some((url, token)) => Upstream::Relay { url, token },
        None => Upstream::Peer,
    };
    let config = RemotesConfig::new(root.join("ssh"), workspace_id, me, upstream);
    Ssh(Remotes::new(config, (**node).clone(), move |status| {
        let _ = app.emit("astra://ssh", status);
    }))
}

#[tauri::command]
pub fn ssh_hosts(ssh: State<'_, Ssh>) -> Vec<SshHostEntry> {
    ssh.0.hosts()
}

/// `accept_new_host_key`: for a machine rented from the GPU compute screen, whose first host key is accepted
/// without a manual `ssh` (see `Remotes::add_with`).
#[tauri::command]
pub fn ssh_host_add(
    ssh: State<'_, Ssh>,
    destination: String,
    accept_new_host_key: Option<bool>,
) -> Result<SshHostEntry, String> {
    ssh.0
        .add_with(&destination, accept_new_host_key.unwrap_or(false))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ssh_host_remove(ssh: State<'_, Ssh>, alias: String) -> Result<(), String> {
    ssh.0.remove(&alias).map_err(|e| e.to_string())
}

/// `install`: a host without `astrad` gets it built there first (see `Remotes::connect_with`), instead of
/// ending in an error that tells you to install it.
#[tauri::command]
pub async fn ssh_connect(
    ssh: State<'_, Ssh>,
    alias: String,
    install: Option<bool>,
) -> Result<(), String> {
    // Async so it runs on the tokio runtime, which the connection task is spawned on.
    ssh.0
        .connect_with(&alias, install.unwrap_or(false))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ssh_disconnect(
    ssh: State<'_, Ssh>,
    alias: String,
    stop_remote: bool,
) -> Result<(), String> {
    ssh.0
        .disconnect(&alias, stop_remote)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ssh_statuses(ssh: State<'_, Ssh>) -> Vec<SshStatus> {
    ssh.0.statuses()
}

/// Your GitHub codespaces, through `gh codespace list`.
#[tauri::command]
pub async fn codespaces_list(ssh: State<'_, Ssh>) -> Result<Vec<CodespaceEntry>, String> {
    ssh.0.codespaces().await.map_err(|e| e.to_string())
}

/// Stops a codespace on GitHub, disconnecting it first.
#[tauri::command]
pub async fn codespace_stop(ssh: State<'_, Ssh>, name: String) -> Result<(), String> {
    ssh.0.stop_codespace(&name).await.map_err(|e| e.to_string())
}
