//! LaTeX for the in-app code editor: which TeX engines this machine has, compiling a file of the repository
//! to PDF, and handing the PDF to the editor. `astra-latex` does the work and holds the engine to what a
//! document may safely do: no shell escape, no `latexmkrc`, nothing written into the repository (builds go
//! to a folder of their own), and a two-minute limit. Paths are confined to the repository folder the way
//! the editor's file access is.

use astra_latex::{Build, Engine};

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// The TeX engines installed on this machine, best first; empty when there are none.
#[tauri::command]
pub async fn latex_engines() -> Result<Vec<Engine>, String> {
    blocking(|| Ok(astra_latex::engines())).await
}

/// Compiles `path` (relative to the repository folder `root`) with `engine`, or the best engine found. A
/// build that ran and failed is `Ok` with `ok: false`; `Err` means nothing was built.
#[tauri::command]
pub async fn latex_compile(
    root: String,
    path: String,
    engine: Option<String>,
) -> Result<Build, String> {
    blocking(move || astra_latex::compile(&root, &path, engine.as_deref())).await
}

/// The PDF of the last build of `path`. The bytes go back as a raw IPC payload (an `ArrayBuffer` in the
/// webview), not as a JSON array of numbers.
#[tauri::command]
pub async fn latex_pdf(root: String, path: String) -> Result<tauri::ipc::Response, String> {
    blocking(move || astra_latex::pdf(&root, &path))
        .await
        .map(tauri::ipc::Response::new)
}
