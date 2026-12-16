//! One running kernel: the driver process (`driver.py`, run by the environment's own Python), its events read
//! from stdout line by line, and commands written to its stdin.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::run;

/// How much of what the driver and the kernel wrote to stderr is kept, to say why a kernel stopped.
const STDERR_KEEP: usize = 8 * 1024;
/// How long a kernel gets to shut down when asked, before its driver is told to stop it, then stopped.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(8);
const TERMINATE_GRACE: Duration = Duration::from_secs(3);

struct Shared {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Child>,
    closing: AtomicBool,
}

impl Shared {
    /// Whether the driver ended before `deadline`.
    fn ended_by(&self, deadline: Instant) -> bool {
        loop {
            match self.child.lock() {
                Ok(mut child) => {
                    if !matches!(child.try_wait(), Ok(None)) {
                        return true;
                    }
                }
                Err(_) => return true,
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Asks the driver to stop its kernel and end (it handles the signal); on Windows there is no asking.
    fn terminate(&self) {
        #[cfg(unix)]
        if let Ok(mut child) = self.child.lock()
            && matches!(child.try_wait(), Ok(None))
            && let Ok(pid) = i32::try_from(child.id())
        {
            use nix::sys::signal::{Signal, kill};
            let _ = kill(nix::unistd::Pid::from_raw(pid), Signal::SIGTERM);
        }
    }

    fn kill(&self) {
        if let Ok(mut child) = self.child.lock()
            && matches!(child.try_wait(), Ok(None))
        {
            run::kill_tree(&mut child);
            let _ = child.wait();
        }
    }

    /// Waits for the driver to end, pressing harder each time it doesn't.
    fn reap(&self, grace: Duration) {
        if self.ended_by(Instant::now() + grace) {
            return;
        }
        self.terminate();
        if self.ended_by(Instant::now() + TERMINATE_GRACE) {
            return;
        }
        self.kill();
    }

    fn send(&self, command: &Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(command).map_err(|e| e.to_string())?;
        line.push(b'\n');
        let mut stdin = self.stdin.lock().map_err(|e| e.to_string())?;
        let pipe = stdin.as_mut().ok_or("The kernel has stopped.")?;
        pipe.write_all(&line)
            .and_then(|()| pipe.flush())
            .map_err(|_| "The kernel has stopped.".to_string())
    }
}

/// A running kernel. Dropping it shuts the kernel down.
pub struct Session {
    shared: Arc<Shared>,
}

impl Session {
    /// Starts `cmd` (the driver) and hands each event it prints to `on_event`, in order, from a thread of
    /// its own. The last event is always `{"type": "exit", "code", "stderr"}`, once the driver has ended.
    pub(crate) fn spawn(
        mut cmd: Command,
        on_event: impl Fn(Value) + Send + 'static,
    ) -> Result<Session, String> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = run::detached(&mut cmd)
            .spawn()
            .map_err(|e| format!("The kernel couldn't be started: {e}"))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let shared = Arc::new(Shared {
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            closing: AtomicBool::new(false),
        });

        // The kernel inherits stderr, so this only ends when it has gone too; nothing waits for it.
        let tail = Arc::new(Mutex::new(Vec::<u8>::new()));
        if let Some(mut stderr) = stderr {
            let tail = tail.clone();
            std::thread::spawn(move || {
                let mut chunk = [0u8; 4096];
                loop {
                    match stderr.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let Ok(mut kept) = tail.lock() else { break };
                            kept.extend_from_slice(&chunk[..n]);
                            if kept.len() > 2 * STDERR_KEEP {
                                let cut = kept.len() - STDERR_KEEP;
                                kept.drain(..cut);
                            }
                        }
                    }
                }
            });
        }

        let reader_shared = shared.clone();
        std::thread::spawn(move || {
            if let Some(stdout) = stdout {
                let mut lines = BufReader::new(stdout);
                let mut line = Vec::new();
                loop {
                    line.clear();
                    match lines.read_until(b'\n', &mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    // Only events are objects; anything else on the stream is not the driver speaking.
                    if let Ok(event @ Value::Object(_)) = serde_json::from_slice::<Value>(&line) {
                        on_event(event);
                    }
                }
            }
            // The driver has closed its side: it is ending, or it is stopped here.
            reader_shared.reap(SHUTDOWN_GRACE);
            if let Ok(mut stdin) = reader_shared.stdin.lock() {
                stdin.take();
            }
            let code = reader_shared
                .child
                .lock()
                .ok()
                .and_then(|mut c| c.try_wait().ok().flatten())
                .and_then(|s| s.code());
            // What was written just before the end may still be on its way.
            std::thread::sleep(Duration::from_millis(50));
            let stderr = tail
                .lock()
                .map(|kept| {
                    let from = kept.len().saturating_sub(STDERR_KEEP);
                    String::from_utf8_lossy(&kept[from..]).trim().to_string()
                })
                .unwrap_or_default();
            on_event(json!({ "type": "exit", "code": code, "stderr": stderr }));
        });

        Ok(Session { shared })
    }

    /// Runs `code`; its outputs and its reply arrive as events carrying `request`.
    pub fn execute(&self, request: &str, code: &str) -> Result<(), String> {
        self.shared
            .send(&json!({ "cmd": "execute", "id": request, "code": code }))
    }

    /// Interrupts what the kernel is running (Python raises `KeyboardInterrupt`).
    pub fn interrupt(&self) -> Result<(), String> {
        self.shared.send(&json!({ "cmd": "interrupt" }))
    }

    /// Starts the kernel afresh: its variables are gone, and what was queued is dropped.
    pub fn restart(&self) -> Result<(), String> {
        self.shared.send(&json!({ "cmd": "restart" }))
    }

    /// Shuts the kernel down. It is asked first; a kernel that doesn't answer is stopped.
    pub fn close(&self) {
        if self.shared.closing.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.shared.send(&json!({ "cmd": "shutdown" }));
        // The end of its input is the driver's cue even if the command never arrived.
        if let Ok(mut stdin) = self.shared.stdin.lock() {
            stdin.take();
        }
        let shared = self.shared.clone();
        std::thread::spawn(move || shared.reap(SHUTDOWN_GRACE));
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::mpsc::{Receiver, channel};

    use super::*;

    fn sh(script: &str) -> (Session, Receiver<Value>) {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", script]);
        let (tx, rx) = channel();
        let session = Session::spawn(cmd, move |event| {
            let _ = tx.send(event);
        })
        .unwrap();
        (session, rx)
    }

    fn next(rx: &Receiver<Value>) -> Value {
        rx.recv_timeout(Duration::from_secs(20)).unwrap()
    }

    #[test]
    fn events_come_in_order_and_commands_go_out() {
        // Echoes each command back inside an event, until its input ends.
        let (session, rx) = sh(r#"echo '{"type":"ready"}'
echo 'not an event'
echo '["nor", "this"]'
while read -r line; do printf '{"type":"got","command":%s}\n' "$line"; done
echo '{"type":"bye"}'"#);
        assert_eq!(next(&rx)["type"], "ready");
        session.execute("r1", "print('é')\n").unwrap();
        let got = next(&rx);
        assert_eq!(got["type"], "got");
        assert_eq!(
            got["command"],
            json!({ "cmd": "execute", "id": "r1", "code": "print('é')\n" })
        );
        session.interrupt().unwrap();
        assert_eq!(next(&rx)["command"]["cmd"], "interrupt");
        session.restart().unwrap();
        assert_eq!(next(&rx)["command"]["cmd"], "restart");
        session.close();
        assert_eq!(next(&rx)["command"]["cmd"], "shutdown");
        assert_eq!(next(&rx)["type"], "bye");
        let exit = next(&rx);
        assert_eq!(exit["type"], "exit");
        assert_eq!(exit["code"], 0);
        assert!(session.execute("r2", "1").is_err());
    }

    #[test]
    fn a_driver_that_fails_says_why() {
        let (_session, rx) = sh("echo 'no module named jupyter_client' >&2; exit 3");
        let exit = next(&rx);
        assert_eq!(exit["type"], "exit");
        assert_eq!(exit["code"], 3);
        assert_eq!(exit["stderr"], "no module named jupyter_client");
    }

    #[test]
    fn a_driver_that_ignores_its_cue_is_stopped() {
        let started = Instant::now();
        // Closes its output (so the reader sees the end) but never ends, even when told to.
        let (session, rx) = sh(r#"trap '' TERM; echo '{"type":"armed"}'; exec >&-; sleep 600"#);
        assert_eq!(next(&rx)["type"], "armed");
        let shared = session.shared.clone();
        // Not the real grace periods: the same steps, without the wait.
        shared.terminate();
        assert!(!shared.ended_by(Instant::now() + Duration::from_millis(300)));
        shared.kill();
        assert!(shared.ended_by(Instant::now()));
        let exit = next(&rx);
        assert_eq!(exit["type"], "exit");
        assert_eq!(exit["code"], Value::Null);
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[test]
    fn a_missing_interpreter_is_an_error() {
        let cmd = Command::new("/no/such/astra-kernel-python");
        assert!(Session::spawn(cmd, |_| {}).is_err());
    }
}
