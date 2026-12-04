//! The desktop viewer's port forwards (desktop only), for `openDesktop` in `@astra/client`. The work is in
//! `astra_remote::Desktops`: an `ssh -L` to a streamed desktop that listens on a machine's loopback only, such as
//! the Astra game-dev image (`images/unreal-gamedev`). The webview then shows `http://127.0.0.1:<port>/` in a
//! frame. Nothing here holds a password: the system `ssh` signs in with your keys and agent.

use astra_remote::{DEFAULT_DESKTOP_PORT, DesktopView, Desktops};
use tauri::State;

/// Opens (or reuses) a forward to the desktop on `destination`. `rented`: a machine Astra rented, whose first
/// host key is accepted.
#[tauri::command]
pub async fn desktop_open(
    desktops: State<'_, Desktops>,
    destination: String,
    port: Option<u16>,
    rented: Option<bool>,
) -> Result<DesktopView, String> {
    desktops
        .open(
            &destination,
            port.unwrap_or(DEFAULT_DESKTOP_PORT),
            rented.unwrap_or(false),
        )
        .await
        .map_err(|e| e.to_string())
}

/// Closes a forward the viewer opened; closing one that is already gone is not an error.
#[tauri::command]
pub async fn desktop_close(desktops: State<'_, Desktops>, id: String) -> Result<(), String> {
    desktops.close(&id).await;
    Ok(())
}
