//! Kernels for the notebooks in the code editor: which ones this machine and the project have, and one
//! running kernel per open notebook. `astra-kernel` does the work: it lists kernels without running anything
//! from the repository, starts only what it listed, and keeps the notebook inside the repository folder.
//!
//! A kernel's events stream to the webview as `astra://kernel/<id>/event` (JSON objects; the last one is
//! `{"type": "exit"}`). The webview picks the id, so it can listen before the kernel starts and miss nothing.
//! A kernel is shut down when its notebook is closed, and never outlives the app.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use astra_kernel::{Kernel, Session};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct Kernels(Mutex<HashMap<String, Session>>);

impl Kernels {
    fn with<T>(
        &self,
        id: &str,
        f: impl FnOnce(&Session) -> Result<T, String>,
    ) -> Result<T, String> {
        let sessions = self.0.lock().map_err(|e| e.to_string())?;
        f(sessions.get(id).ok_or("The kernel has stopped.")?)
    }

    fn take(&self, id: &str) -> Option<Session> {
        self.0.lock().ok().and_then(|mut s| s.remove(id))
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// The kernels a notebook in the repository folder `root` can run on, best first.
#[tauri::command]
pub async fn kernel_list(root: String) -> Result<Vec<Kernel>, String> {
    blocking(move || astra_kernel::kernels(&root)).await
}

/// Starts `kernel` (an id from `kernel_list`) for the notebook at `path`, relative to the repository folder
/// `root`, as the session `id`.
#[tauri::command]
pub async fn kernel_start(
    app: AppHandle,
    id: String,
    root: String,
    path: String,
    kernel: String,
) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("invalid kernel session id".into());
    }
    blocking(move || {
        let event = format!("astra://kernel/{id}/event");
        let ended = Arc::new(AtomicBool::new(false));
        let session = {
            let (app, id, ended) = (app.clone(), id.clone(), ended.clone());
            astra_kernel::start(&root, &path, &kernel, move |payload| {
                let last = payload["type"] == "exit";
                let _ = app.emit(&event, payload);
                if last {
                    ended.store(true, Ordering::SeqCst);
                    drop(app.state::<Kernels>().take(&id));
                }
            })?
        };
        let kernels = app.state::<Kernels>();
        let replaced = kernels
            .0
            .lock()
            .map_err(|e| e.to_string())?
            .insert(id.clone(), session);
        drop(replaced);
        // A kernel that ended before it was filed here is not kept.
        if ended.load(Ordering::SeqCst) {
            drop(kernels.take(&id));
        }
        Ok(())
    })
    .await
}

/// Runs `code` on the session's kernel; its outputs and reply arrive as events carrying `request`.
#[tauri::command]
pub fn kernel_execute(
    kernels: State<'_, Kernels>,
    id: String,
    request: String,
    code: String,
) -> Result<(), String> {
    kernels.with(&id, |s| s.execute(&request, &code))
}

#[tauri::command]
pub fn kernel_interrupt(kernels: State<'_, Kernels>, id: String) -> Result<(), String> {
    kernels.with(&id, Session::interrupt)
}

#[tauri::command]
pub fn kernel_restart(kernels: State<'_, Kernels>, id: String) -> Result<(), String> {
    kernels.with(&id, Session::restart)
}

/// Shuts the session's kernel down. Its `exit` event follows once it has gone.
#[tauri::command]
pub fn kernel_close(kernels: State<'_, Kernels>, id: String) -> Result<(), String> {
    // Dropping the session asks the kernel to shut down, and stops it if it doesn't.
    drop(kernels.take(&id));
    Ok(())
}
