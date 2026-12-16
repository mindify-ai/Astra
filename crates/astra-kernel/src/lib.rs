//! Runs Jupyter notebooks for the code editor. `kernels` lists what a notebook of a repository can run on;
//! `start` starts one kernel for one notebook and returns the `Session` that runs code on it, interrupts it,
//! restarts it and shuts it down.
//!
//! The kernel itself is Jupyter's: the environment's own Python runs a small driver (`driver.py`) that
//! starts the kernel with `jupyter_client` and relays it as lines of JSON, so anything Jupyter can run runs
//! here the same way, and the environment needs nothing more than `ipykernel`.
//!
//! Running a notebook runs its code as the person, like a terminal does. What this crate holds to:
//! - listing kernels never runs anything from the repository: an environment inside it is read as files, and
//!   its interpreter only starts when a person starts a kernel on it;
//! - a kernel is started only from what `kernels` would list, never from a path the caller made up, and
//!   never from a kernel folder inside the repository;
//! - the notebook is confined to the repository folder the way the editor's files are, and the kernel starts
//!   in the notebook's own folder;
//! - a kernel never outlives the app: the driver stops it when its input ends, and a driver that doesn't end
//!   is stopped.

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

use serde_json::{Value, json};

mod discover;
mod paths;
mod run;
mod session;

pub use discover::{Kernel, Source};
pub use session::Session;

use discover::Target;

/// The driver, run as `python -c`: nothing is written to disk to start a kernel.
const DRIVER: &str = include_str!("driver.py");

/// The kernels a notebook in the repository folder `root` can run on, best first: the project's own
/// environments, this machine's Pythons that have `ipykernel`, then the kernels installed for Jupyter.
/// Environments that lack `ipykernel` are listed last, with what to install. Asks each interpreter outside
/// the repository what it has, so call it off the main thread.
pub fn kernels(root: &str) -> Result<Vec<Kernel>, String> {
    Ok(discover::kernels(&paths::root_dir(root)?))
}

/// `PATH` with the interpreter's folder first, as activating its environment would put it: `!pip` and
/// `subprocess` in a notebook then find the same Python.
fn path_with(python: &Path) -> Option<OsString> {
    let own = python.parent()?.to_path_buf();
    let rest: Vec<_> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).filter(|d| *d != own).collect())
        .unwrap_or_default();
    std::env::join_paths(std::iter::once(own).chain(rest)).ok()
}

/// Starts the kernel `kernel` (an id from `kernels`) for the notebook at `path` in the repository folder
/// `root`. Events arrive on `on_event`, in order, from a thread of the session's own:
///
/// - `{"type": "state", "state": "starting" | "restarting" | "dead", "message"?}`
/// - `{"type": "ready", "language", "version", "displayName"}`: the kernel answers; code can run
/// - `{"type": "iopub", "request", "msgType", "content"}`: a message of the kernel's (Jupyter's messaging
///   protocol: `status`, `execute_input`, `stream`, `display_data`, `execute_result`, `error`, …), with the
///   request it belongs to, or `null`
/// - `{"type": "reply", "request", "status": "ok" | "error" | "aborted", "executionCount"}`
/// - `{"type": "failed", "reason": "noClient" | "noKernel" | "spec" | "start", "message"}`
/// - `{"type": "exit", "code", "stderr"}`: always the last one
pub fn start(
    root: &str,
    path: &str,
    kernel: &str,
    on_event: impl Fn(Value) + Send + 'static,
) -> Result<Session, String> {
    let dir = paths::notebook_dir(root, path)?;
    let root = paths::root_dir(root)?;
    let (python, spec) = match discover::resolve(&root, kernel)? {
        Target::Env(python) => (python, None),
        Target::Spec(spec) => (
            discover::driver_python().ok_or(
                "No Python on this machine has jupyter_client to start this kernel with. Install it (pip install jupyter_client), then refresh.",
            )?,
            Some(spec),
        ),
    };
    let mut cmd = Command::new(&python);
    cmd.arg("-c")
        .arg(DRIVER)
        .arg(json!({ "cwd": dir, "spec": spec }).to_string())
        .current_dir(&dir);
    // An environment's own kernel runs as if the environment were activated.
    if spec.is_none()
        && let Some(path) = path_with(&python)
    {
        cmd.env("PATH", path);
    }
    Session::spawn(cmd, on_event)
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{Receiver, channel};
    use std::time::Duration;

    use super::*;

    /// The next event of the given type, skipping the kernel's chatter.
    fn wait_for(rx: &Receiver<Value>, pick: impl Fn(&Value) -> bool) -> Value {
        loop {
            let event = rx
                .recv_timeout(Duration::from_secs(90))
                .expect("the kernel went quiet");
            assert_ne!(event["type"], "failed", "{event}");
            assert_ne!(event["type"], "exit", "{event}");
            if pick(&event) {
                return event;
            }
        }
    }

    /// Runs real code on a real kernel, when this machine has a Python with `ipykernel`; says so and passes
    /// when it has none.
    #[test]
    fn a_real_kernel_runs_code_is_interrupted_and_restarts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("work")).unwrap();
        std::fs::write(root.join("work/n.ipynb"), "{}").unwrap();
        let root = root.to_str().unwrap();
        let Some(kernel) = kernels(root)
            .unwrap()
            .into_iter()
            .find(|k| k.available && k.source == Source::Machine)
        else {
            eprintln!("skipped: no Python with ipykernel on this machine");
            return;
        };
        let (tx, rx) = channel();
        let session = start(root, "work/n.ipynb", &kernel.id, move |event| {
            let _ = tx.send(event);
        })
        .unwrap();

        // Sent before the kernel is ready: held, then run in order, in the notebook's folder.
        session
            .execute(
                "a",
                "import os\nprint(os.path.basename(os.getcwd()))\nx = 6 * 7\nx",
            )
            .unwrap();
        let ready = wait_for(&rx, |e| e["type"] == "ready");
        assert_eq!(ready["language"], "python");
        let stream = wait_for(&rx, |e| e["msgType"] == "stream");
        assert_eq!(stream["request"], "a");
        assert_eq!(stream["content"]["text"], "work\n");
        let result = wait_for(&rx, |e| e["msgType"] == "execute_result");
        assert_eq!(result["content"]["data"]["text/plain"], "42");
        let reply = wait_for(&rx, |e| e["type"] == "reply");
        assert_eq!(
            reply,
            json!({ "type": "reply", "request": "a", "status": "ok", "executionCount": 1 })
        );

        // An error stops what was queued behind it.
        session.execute("b", "1/0").unwrap();
        session.execute("c", "print('never')").unwrap();
        let error = wait_for(&rx, |e| e["msgType"] == "error");
        assert_eq!(error["content"]["ename"], "ZeroDivisionError");
        let aborted = wait_for(&rx, |e| e["type"] == "reply" && e["request"] == "c");
        assert_eq!(aborted["status"], "aborted");

        // A cell that would run for a minute is interrupted.
        session.execute("d", "import time\ntime.sleep(60)").unwrap();
        wait_for(&rx, |e| {
            e["msgType"] == "execute_input" && e["request"] == "d"
        });
        session.interrupt().unwrap();
        let interrupted = wait_for(&rx, |e| e["msgType"] == "error");
        assert_eq!(interrupted["content"]["ename"], "KeyboardInterrupt");
        wait_for(&rx, |e| e["type"] == "reply" && e["request"] == "d");

        // A restart forgets everything.
        session.restart().unwrap();
        session.execute("e", "x").unwrap();
        wait_for(&rx, |e| e["state"] == "restarting");
        wait_for(&rx, |e| e["type"] == "ready");
        let gone = wait_for(&rx, |e| e["msgType"] == "error");
        assert_eq!(gone["request"], "e");
        assert_eq!(gone["content"]["ename"], "NameError");

        session.close();
        let exit = loop {
            let event = rx.recv_timeout(Duration::from_secs(30)).unwrap();
            if event["type"] == "exit" {
                break event;
            }
        };
        assert_eq!(exit["code"], 0);
    }

    #[test]
    fn a_kernel_that_was_not_listed_is_not_started() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::write(root.join("n.ipynb"), "{}").unwrap();
        let root = root.to_str().unwrap();
        assert!(start(root, "n.ipynb", "env:/bin/sh", |_| {}).is_err());
        assert!(start(root, "../n.ipynb", "env:/usr/bin/python3", |_| {}).is_err());
    }
}
