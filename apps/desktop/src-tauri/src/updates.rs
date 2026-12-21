//! Updating the desktop app from inside it (`@astra/client` `tauriUpdates`).
//!
//! Releases publish a `latest.json` next to their installers (`.github/workflows/release.yml`), and every
//! download in it is signed with Astra's update key. The updater checks that signature against the public key
//! built into this app, and that the signature was made for the version the manifest announces, before it
//! replaces anything. A build made without the key (`plugins.updater.pubkey` empty: local and dev builds)
//! answers `notConfigured` and never downloads. The whole app is replaced at once, its screens and features
//! with the core under them, and then it restarts into the new version.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Error, Update, UpdaterExt};
use tokio::sync::Mutex;

use crate::AppState;

/// The release `update_check` found last, kept for `update_install` so the webview never names a download.
#[derive(Default)]
pub struct Updates {
    pending: Mutex<Option<Update>>,
    installing: AtomicBool,
}

/// A newer version (`@astra/client` `AppUpdate`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current_version: String,
    notes: Option<String>,
    date: Option<String>,
}

/// How far installing has got.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Progress {
    Downloading { downloaded: u64, total: Option<u64> },
    Installing,
}

/// Whether this build carries a key to verify releases with.
fn configured(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.trim().is_empty())
}

/// The error codes `@astra/client` `UpdateErrorCode` knows, with the updater's own words after them.
fn code(e: &Error) -> String {
    let kind = match e {
        Error::Reqwest(_) | Error::Network(_) | Error::ReleaseNotFound => "network",
        Error::Minisign(_) | Error::SignedVersionMismatch { .. } | Error::MissingSignedVersion => {
            "signature"
        }
        Error::TargetNotFound(_)
        | Error::TargetsNotFound(_)
        | Error::UnsupportedArch
        | Error::UnsupportedOs
        | Error::InvalidUpdaterFormat => "noDownload",
        Error::AuthenticationFailed => "permission",
        Error::Io(io) if io.kind() == std::io::ErrorKind::PermissionDenied => "permission",
        _ => "failed",
    };
    format!("{kind}: {e}")
}

/// Asks the release server for a newer version than this one: its version and notes, or `None`.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<Option<UpdateInfo>, String> {
    if !configured(&app) {
        return Err("notConfigured".into());
    }
    if updates.installing.load(Ordering::SeqCst) {
        return Err("busy".into());
    }
    let updater = app.updater().map_err(|e| code(&e))?;
    let found = updater.check().await.map_err(|e| code(&e))?;
    let info = found.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone().filter(|b| !b.trim().is_empty()),
        date: u.date.and_then(|d| {
            d.format(&time::format_description::well_known::Rfc3339)
                .ok()
        }),
    });
    *updates.pending.lock().await = found;
    Ok(info)
}

/// Downloads the release `update_check` found, verifies it, installs it, and restarts into it. Settles only
/// when it fails: on success the app restarts (on Windows the installer closes it first).
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    updates: State<'_, Updates>,
    on_progress: Channel<Progress>,
) -> Result<(), String> {
    let update = updates
        .pending
        .lock()
        .await
        .clone()
        .ok_or_else(|| "noUpdate".to_string())?;
    if updates.installing.swap(true, Ordering::SeqCst) {
        return Err("busy".into());
    }
    let mut downloaded: u64 = 0;
    let result = update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk as u64;
                let _ = on_progress.send(Progress::Downloading { downloaded, total });
            },
            || {
                let _ = on_progress.send(Progress::Installing);
            },
        )
        .await;
    if let Err(e) = result {
        updates.installing.store(false, Ordering::SeqCst);
        return Err(code(&e));
    }
    // Close the node (its store, sync, ssh tunnels) the way signing in does, then start the new version.
    if let Some(state) = app.try_state::<AppState>() {
        crate::stop(&app, &state);
    }
    app.restart()
}
