//! Runs one program to its end or to a deadline, keeping what it printed.

use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// The most of each stream that is kept: the end of it, where the errors are.
const KEEP: usize = 256 * 1024;

pub(crate) struct Output {
    /// The exit code; `None` when the program was stopped by a signal.
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// The deadline passed and the program was stopped.
    pub timed_out: bool,
}

/// Reads a stream to its end on a thread of its own, so a full pipe never blocks the program.
fn drain(stream: Option<impl Read + Send + 'static>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let Some(mut stream) = stream else {
            return kept;
        };
        let mut chunk = [0u8; 16 * 1024];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    kept.extend_from_slice(&chunk[..n]);
                    if kept.len() > 2 * KEEP {
                        kept.drain(..kept.len() - KEEP);
                    }
                }
            }
        }
        if kept.len() > KEEP {
            kept.drain(..kept.len() - KEEP);
        }
        kept
    })
}

/// Stops the program and everything it started (latexmk runs pdflatex, which may be the one that hangs).
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        use nix::sys::signal::{Signal, killpg};
        use nix::unistd::Pid;
        // The program leads a process group of its own, so the group is exactly what it started.
        if let Ok(group) = i32::try_from(child.id()) {
            let _ = killpg(Pid::from_raw(group), Signal::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

/// Runs `cmd` with no input, until it ends or `deadline` passes; then it and its children are stopped.
pub(crate) fn run(cmd: &mut Command, deadline: Instant) -> std::io::Result<Output> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let mut timed_out = false;
    let mut pause = Duration::from_millis(2);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if Instant::now() >= deadline {
            timed_out = true;
            kill_tree(&mut child);
            break child.wait().ok();
        }
        std::thread::sleep(pause);
        pause = (pause * 2).min(Duration::from_millis(50));
    };
    Ok(Output {
        code: status.and_then(|s| s.code()),
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
        timed_out,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_program_runs_to_its_end() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo out; echo err >&2; exit 3"]);
        let out = run(&mut cmd, Instant::now() + Duration::from_secs(20)).unwrap();
        assert_eq!(out.code, Some(3));
        assert_eq!(out.stdout, b"out\n");
        assert_eq!(out.stderr, b"err\n");
        assert!(!out.timed_out);
    }

    #[test]
    fn only_the_end_of_long_output_is_kept() {
        let mut cmd = Command::new("sh");
        cmd.args([
            "-c",
            "i=0; while [ $i -lt 40000 ]; do echo 0123456789abcdef; i=$((i+1)); done; echo END",
        ]);
        let out = run(&mut cmd, Instant::now() + Duration::from_secs(60)).unwrap();
        assert_eq!(out.code, Some(0));
        assert_eq!(out.stdout.len(), KEEP);
        assert!(out.stdout.ends_with(b"END\n"));
    }

    #[test]
    fn a_program_past_its_deadline_is_stopped_with_its_children() {
        let started = Instant::now();
        let mut cmd = Command::new("sh");
        // The shell starts a child that would outlive it, and waits.
        cmd.args(["-c", "sleep 30 & echo started; wait"]);
        let out = run(&mut cmd, Instant::now() + Duration::from_millis(300)).unwrap();
        assert!(out.timed_out);
        assert_eq!(out.code, None);
        assert_eq!(out.stdout, b"started\n");
        // Joining the readers only returns once the child's `sleep` has let go of the pipe: it was stopped too.
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_missing_program_is_an_error() {
        let mut cmd = Command::new("/no/such/astra-latex-program");
        assert!(run(&mut cmd, Instant::now() + Duration::from_secs(1)).is_err());
    }
}
