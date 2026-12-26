//! Remote SSH hosts as runner nodes (desktop only), for `tauriSsh` in `@astra/client`. The work is in
//! `astra-remote`: it starts `astrad` on the host through the system `ssh` and keeps it connected. Status
//! changes reach the webview as `astra://ssh` events. GitHub codespaces connect the same way, under the alias
//! `codespace:<name>`, through your own `gh codespace ssh` and its sign-in (no GitHub token passes here).
//!
//! Signed in, each host's `astrad` syncs with the sync server on its own (the session token goes to the host
//! over ssh's stdin, never a command line). In a local-only workspace this node syncs through the one
//! connected host's tunnel.
//!
//! Once a host is connected, the code editor works on its files (`remote_files_*`, through one `ssh` session
//! per host) and the terminal opens its shells there (`terminal_open` with `remote`), and its ports can be
//! forwarded here (`ports_*`): a dev server on the host's `localhost` opens in this machine's browser.

use std::path::Path;
use std::sync::Arc;

use astra_node::Node;
use astra_remote::{
    CodespaceEntry, ForwardedPort, ListeningPort, Remotes, RemotesConfig, SshHostEntry, SshStatus,
    Upstream, files,
};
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

// ── A connected host's ports, opened in this machine's browser ───────────────────────────────────────────

/// The ports listening on a connected host that a forward can reach.
#[tauri::command]
pub async fn ports_listening(
    ssh: State<'_, Ssh>,
    alias: String,
) -> Result<Vec<ListeningPort>, String> {
    ssh.0
        .listening_ports(&alias)
        .await
        .map_err(|e| e.to_string())
}

/// Every port forwarded now.
#[tauri::command]
pub async fn ports_forwarded(ssh: State<'_, Ssh>) -> Result<Vec<ForwardedPort>, String> {
    Ok(ssh.0.forwarded_ports().await)
}

/// Forwards a connected host's `localhost:<port>` here (the same port when it is free), or reuses the forward.
#[tauri::command]
pub async fn port_forward(
    ssh: State<'_, Ssh>,
    alias: String,
    port: u16,
) -> Result<ForwardedPort, String> {
    ssh.0
        .forward_port(&alias, port)
        .await
        .map_err(|e| e.to_string())
}

/// Stops forwarding a port; one that is already closed is not an error.
#[tauri::command]
pub fn port_close(ssh: State<'_, Ssh>, alias: String, port: u16) -> Result<(), String> {
    ssh.0.close_port(&alias, port);
    Ok(())
}

/// Opens a forwarded port in the default browser. Only a forward that is open now can be opened: the webview
/// names the host and port, and the address is this side's own `http://localhost:<port>/`.
#[tauri::command]
pub async fn port_open(
    app: AppHandle,
    ssh: State<'_, Ssh>,
    alias: String,
    port: u16,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let forward = ssh
        .0
        .forwarded_ports()
        .await
        .into_iter()
        .find(|f| f.alias == alias && f.remote_port == port)
        .ok_or_else(|| format!("Port {port} on {alias} is not forwarded."))?;
    app.opener()
        .open_url(forward.url, None::<&str>)
        .map_err(|e| format!("Could not open the browser: {e}"))
}

// ── A connected host's files, for the code editor ────────────────────────────────────────────────────────
// The same shapes as `files_*` (the local editor's), with the host's alias first. `root` is an absolute
// folder on the host; every path is confined to it there.

/// The folder the editor opens on a host when none was picked: a codespace's repository, else the home folder.
#[tauri::command]
pub async fn remote_files_home(ssh: State<'_, Ssh>, alias: String) -> Result<String, String> {
    ssh.0.fs_home(&alias).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_list(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    dir: String,
) -> Result<Vec<astra_remote::RemoteEntry>, String> {
    ssh.0
        .fs_list(&alias, &root, &dir)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_read(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
) -> Result<String, String> {
    let bytes = ssh
        .0
        .fs_read(&alias, &root, &path, files::MAX_TEXT_BYTES)
        .await
        .map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| format!("{path} is not UTF-8 text."))
}

/// The bytes go back as a raw IPC payload, like `files_read_bytes`.
#[tauri::command]
pub async fn remote_files_read_bytes(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    ssh.0
        .fs_read(&alias, &root, &path, files::MAX_BINARY_BYTES)
        .await
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_write(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
    text: String,
) -> Result<(), String> {
    if text.len() as u64 > files::MAX_TEXT_BYTES {
        return Err(format!("{path} would be larger than 2 MB."));
    }
    ssh.0
        .fs_write(&alias, &root, &path, text.as_bytes())
        .await
        .map_err(|e| e.to_string())
}

/// A document's bytes arrive as base64 text, like `files_write_bytes`.
#[tauri::command]
pub async fn remote_files_write_bytes(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
    data: String,
) -> Result<(), String> {
    let bytes = crate::files::base64_decode(&data)?;
    ssh.0
        .fs_write(&alias, &root, &path, &bytes)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_base(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
) -> Result<Option<String>, String> {
    ssh.0
        .fs_base(&alias, &root, &path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_mkdir(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
) -> Result<(), String> {
    ssh.0
        .fs_mkdir(&alias, &root, &path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_rename(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    from: String,
    to: String,
) -> Result<(), String> {
    ssh.0
        .fs_rename(&alias, &root, &from, &to)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_files_remove(
    ssh: State<'_, Ssh>,
    alias: String,
    root: String,
    path: String,
) -> Result<(), String> {
    ssh.0
        .fs_remove(&alias, &root, &path)
        .await
        .map_err(|e| e.to_string())
}
