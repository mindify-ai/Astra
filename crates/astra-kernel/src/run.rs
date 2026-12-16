//! Runs one short program to its end or to a deadline, keeping what it printed (the interpreter probes).

use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// The most output that is kept: a probe prints one line.
const KEEP: u64 = 64 * 1024;

/// Stops `child` and, where the platform has them, everything in its process group.
pub(crate) fn kill_tree(child: &mut Child) {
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

/// A command that leads its own process group and opens no console window.
pub(crate) fn detached(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// What `cmd` printed, when it ended with success before `deadline`; `None` otherwise (it is stopped then).
pub(crate) fn output(cmd: &mut Command, deadline: Instant) -> Option<String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = detached(cmd).spawn().ok()?;
    let stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut kept = Vec::new();
        let _ = stdout.take(KEEP).read_to_end(&mut kept);
        kept
    });
    let mut pause = Duration::from_millis(2);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child);
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(pause);
        pause = (pause * 2).min(Duration::from_millis(50));
    };
    let kept = reader.join().unwrap_or_default();
    status
        .filter(std::process::ExitStatus::success)
        .map(|_| String::from_utf8_lossy(&kept).into_owned())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_program_that_succeeds_gives_its_output() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo out; echo err >&2"]);
        let out = output(&mut cmd, Instant::now() + Duration::from_secs(20));
        assert_eq!(out.as_deref(), Some("out\n"));
    }

    #[test]
    fn a_program_that_fails_or_is_missing_gives_nothing() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo out; exit 2"]);
        assert_eq!(
            output(&mut cmd, Instant::now() + Duration::from_secs(20)),
            None
        );
        let mut cmd = Command::new("/no/such/astra-kernel-program");
        assert_eq!(
            output(&mut cmd, Instant::now() + Duration::from_secs(1)),
            None
        );
    }

    #[test]
    fn a_program_past_its_deadline_is_stopped() {
        let started = Instant::now();
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 30 & wait"]);
        assert_eq!(
            output(&mut cmd, Instant::now() + Duration::from_millis(200)),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
