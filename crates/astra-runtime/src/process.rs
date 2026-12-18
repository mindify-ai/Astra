//! Child process supervision: process groups, kill on drop, pause/resume, log ring buffers.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};

/// A bounded buffer of recent log lines.
#[derive(Clone, Debug)]
pub struct LogRing {
    inner: Arc<Mutex<VecDeque<String>>>,
    cap: usize,
}

impl LogRing {
    /// A ring holding at most `cap` lines.
    pub fn new(cap: usize) -> Self {
        LogRing {
            inner: Arc::new(Mutex::new(VecDeque::with_capacity(cap.min(1024)))),
            cap,
        }
    }

    /// Append a line.
    pub fn push(&self, line: impl Into<String>) {
        if let Ok(mut q) = self.inner.lock() {
            if q.len() == self.cap {
                q.pop_front();
            }
            q.push_back(line.into());
        }
    }

    /// Current lines, oldest first.
    pub fn lines(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default()
    }
}

/// Copy lines from a reader into a ring (with a prefix).
pub fn pump_lines<R: AsyncRead + Unpin + Send + 'static>(
    reader: R,
    ring: LogRing,
    prefix: &'static str,
) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            ring.push(format!("{prefix}{line}"));
        }
    });
}

/// Agent Client Protocol bridges Astra knows by command name, and the npm package that provides each.
/// `claude-code-acp` is the bridge's old name, kept so agents set up with it still resolve.
pub const KNOWN_BRIDGES: &[(&str, &str)] = &[
    ("claude-agent-acp", "@agentclientprotocol/claude-agent-acp"),
    ("claude-code-acp", "@agentclientprotocol/claude-agent-acp"),
    ("codex-acp", "@agentclientprotocol/codex-acp"),
];

/// Finds the program to run for an agent's `command args`. A known ACP bridge that isn't installed runs
/// through `npx -y <package>` instead, so connecting Claude Code or Codex needs only Node.js.
pub fn resolve_program(command: &str, args: &[String]) -> Result<(PathBuf, Vec<String>), String> {
    resolve_with(command, args, |c| which::which(c).ok())
}

fn resolve_with(
    command: &str,
    args: &[String],
    find: impl Fn(&str) -> Option<PathBuf>,
) -> Result<(PathBuf, Vec<String>), String> {
    let command = command.trim();
    if command.is_empty() {
        return Err("no command configured".into());
    }
    // Empty arguments are what a stray space in the Connect form's command line leaves; no agent wants one.
    let args: Vec<String> = args
        .iter()
        .filter(|a| !a.trim().is_empty())
        .cloned()
        .collect();
    if let Some(path) = find(command) {
        return Ok((path, args));
    }
    let Some((_, package)) = KNOWN_BRIDGES.iter().find(|(name, _)| *name == command) else {
        return Err(format!("`{command}` was not found on PATH"));
    };
    let Some(npx) = find("npx") else {
        return Err(format!(
            "`{command}` was not found on PATH. Install Node.js, or run `npm install -g {package}`"
        ));
    };
    let mut argv = vec!["-y".to_string(), (*package).to_string()];
    argv.extend(args);
    Ok((npx, argv))
}

/// Whether `command args` starts an Agent Client Protocol server rather than a one-shot command: a known
/// bridge, a `*-acp` program, `opencode acp`, or an `--acp`/`--experimental-acp` flag. An agent set up as a plain
/// command with one of these would get the prompt as JSON-RPC input and fail, so it runs as ACP instead.
pub fn speaks_acp(command: &str, args: &[String]) -> bool {
    let program = Path::new(command.trim())
        .file_stem()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut args = args.iter().map(|a| a.trim()).filter(|a| !a.is_empty());
    program.ends_with("-acp")
        || KNOWN_BRIDGES.iter().any(|(name, _)| *name == program)
        || (program == "opencode" && args.clone().next() == Some("acp"))
        || args.any(|a| a == "--acp" || a == "--experimental-acp")
}

/// Vendor CLIs that open a full-screen terminal app when run as a bare command, with the ACP server Astra runs
/// in their place. An agent has no terminal, so `codex` on its own fails with "stdin is not a terminal".
pub const TERMINAL_APPS: &[(&str, &str, &[&str])] = &[
    ("codex", "codex-acp", &[]),
    ("claude", "claude-agent-acp", &[]),
    ("gemini", "gemini", &["--experimental-acp"]),
];

/// The program name of `command`, lower case, without its folder or a Windows extension.
fn program_name(command: &str) -> String {
    let name = command
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_lowercase();
    for ext in [".exe", ".cmd", ".bat"] {
        if let Some(stem) = name.strip_suffix(ext) {
            return stem.to_string();
        }
    }
    name
}

/// The ACP server to run for `command args` when it is a vendor's terminal app started bare (`codex`,
/// `claude`, `gemini`): `codex-acp`, `claude-agent-acp`, `gemini --experimental-acp`. `None` for anything else,
/// including a terminal app given arguments, which may be a one-shot mode (`codex exec`).
pub fn acp_server_for(command: &str, args: &[String]) -> Option<(String, Vec<String>)> {
    if args.iter().any(|a| !a.trim().is_empty()) {
        return None;
    }
    let name = program_name(command);
    let (_, server, server_args) = TERMINAL_APPS.iter().find(|(app, _, _)| *app == name)?;
    // `gemini` is its own ACP server: keep the path it was set up with.
    let server = if *server == name {
        command.trim().to_string()
    } else {
        (*server).to_string()
    };
    Some((server, server_args.iter().map(|a| a.to_string()).collect()))
}

/// What to tell a person when an agent stopped because it wanted a terminal, judged from the last lines it
/// wrote to stderr ("stdin is not a terminal", Ink's "Raw mode is not supported"). `None` otherwise.
pub fn terminal_hint(stderr: &[&str]) -> Option<String> {
    let wants_terminal = stderr.iter().any(|l| {
        let l = l.to_lowercase();
        l.contains("not a terminal")
            || l.contains("not a tty")
            || l.contains("raw mode is not supported")
    });
    wants_terminal.then(|| {
        "This agent's command opens an interactive terminal app, and agents run without a terminal. \
         In Connect, set its command to the agent's ACP server: codex-acp for Codex, claude-agent-acp for \
         Claude Code, gemini --experimental-acp for Gemini CLI (Astra runs the first two with npx when they \
         aren't installed)."
            .to_string()
    })
}

/// A child in its own process group; the whole group is killed when this is dropped.
#[derive(Debug)]
pub struct Supervised {
    pub child: Child,
    pgid: Option<u32>,
}

impl Supervised {
    /// Spawn `program args` in `cwd` with piped stdio, in a new process group.
    pub fn spawn(program: &str, args: &[String], cwd: &Path) -> std::io::Result<Supervised> {
        Supervised::spawn_with_env(program, args, cwd, &[])
    }

    /// Like [`Supervised::spawn`], with `env` added to the environment the child inherits.
    pub fn spawn_with_env(
        program: &str,
        args: &[String],
        cwd: &Path,
        env: &[(String, String)],
    ) -> std::io::Result<Supervised> {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .current_dir(cwd)
            .envs(env.iter().map(|(k, v)| (k, v)))
            // astrad's relay session: a person-wide token that agents (and anything a repo or prompt talks them
            // into running) must never see. Removed last, so `env` cannot put it back.
            .env_remove("ASTRA_TOKEN")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd.spawn()?;
        let pgid = child.id();
        Ok(Supervised { child, pgid })
    }

    /// Stop (SIGSTOP) the process group.
    pub fn pause(&self) {
        self.signal(Sig::Stop);
    }

    /// Continue (SIGCONT) the process group.
    pub fn resume(&self) {
        self.signal(Sig::Cont);
    }

    /// Kill the process group.
    pub fn kill(&mut self) {
        self.signal(Sig::Cont);
        self.signal(Sig::Kill);
        let _ = self.child.start_kill();
    }

    #[cfg(unix)]
    fn signal(&self, sig: Sig) {
        use nix::sys::signal::{Signal, killpg};
        use nix::unistd::Pid;
        let Some(pgid) = self.pgid.and_then(|p| i32::try_from(p).ok()) else {
            return;
        };
        let s = match sig {
            Sig::Stop => Signal::SIGSTOP,
            Sig::Cont => Signal::SIGCONT,
            Sig::Kill => Signal::SIGKILL,
        };
        let _ = killpg(Pid::from_raw(pgid), s);
    }

    #[cfg(not(unix))]
    fn signal(&self, _sig: Sig) {}
}

#[derive(Clone, Copy)]
enum Sig {
    Stop,
    Cont,
    Kill,
}

impl Drop for Supervised {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            self.kill();
        }
    }
}

#[cfg(all(test, unix))]
mod spawn_tests {
    use tokio::io::AsyncReadExt;

    use super::*;

    async fn output_of(script: &str, env: &[(String, String)]) -> String {
        let args = ["-c".to_string(), script.to_string()];
        let mut proc =
            Supervised::spawn_with_env("sh", &args, &std::env::temp_dir(), env).expect("spawn");
        let mut out = String::new();
        proc.child
            .stdout
            .take()
            .expect("stdout")
            .read_to_string(&mut out)
            .await
            .expect("read");
        out.trim().to_string()
    }

    #[tokio::test]
    async fn extra_environment_reaches_the_child() {
        let env = [("ASTRA_SPAWN_TEST".to_string(), "given".to_string())];
        assert_eq!(output_of("echo $ASTRA_SPAWN_TEST", &env).await, "given");
        assert_eq!(
            output_of("echo ${ASTRA_SPAWN_TEST-unset}", &[]).await,
            "unset"
        );
    }

    #[tokio::test]
    async fn the_relay_session_cannot_be_passed_to_a_child() {
        let env = [("ASTRA_TOKEN".to_string(), "session".to_string())];
        assert_eq!(output_of("echo ${ASTRA_TOKEN-unset}", &env).await, "unset");
    }
}

#[cfg(test)]
mod resolve_tests {
    use super::*;

    fn found(names: &'static [&'static str]) -> impl Fn(&str) -> Option<PathBuf> {
        move |c| {
            names
                .contains(&c)
                .then(|| PathBuf::from(format!("/bin/{c}")))
        }
    }

    #[test]
    fn installed_command_runs_directly() {
        let (p, a) =
            resolve_with("codex-acp", &["--x".into()], found(&["codex-acp", "npx"])).unwrap();
        assert_eq!(p, PathBuf::from("/bin/codex-acp"));
        assert_eq!(a, vec!["--x".to_string()]);
    }

    #[test]
    fn missing_bridge_runs_through_npx() {
        for (cmd, pkg) in [
            ("claude-code-acp", "@agentclientprotocol/claude-agent-acp"),
            ("claude-agent-acp", "@agentclientprotocol/claude-agent-acp"),
            ("codex-acp", "@agentclientprotocol/codex-acp"),
        ] {
            let (p, a) = resolve_with(cmd, &[], found(&["npx"])).unwrap();
            assert_eq!(p, PathBuf::from("/bin/npx"));
            assert_eq!(a, vec!["-y".to_string(), pkg.to_string()]);
        }
    }

    #[test]
    fn missing_commands_explain_what_to_install() {
        let e = resolve_with("codex-acp", &[], found(&[])).unwrap_err();
        assert!(
            e.contains("npm install -g @agentclientprotocol/codex-acp"),
            "{e}"
        );
        let e = resolve_with("my-agent", &[], found(&["npx"])).unwrap_err();
        assert_eq!(e, "`my-agent` was not found on PATH");
        assert!(resolve_with(" ", &[], found(&["npx"])).is_err());
    }

    #[test]
    fn empty_arguments_are_dropped() {
        let args = vec!["acp".to_string(), String::new(), " ".to_string()];
        let (_, a) = resolve_with("opencode", &args, found(&["opencode"])).unwrap();
        assert_eq!(a, vec!["acp".to_string()]);
    }

    #[test]
    fn acp_servers_are_recognised_by_their_command_line() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(speaks_acp("opencode", &args(&["acp"])));
        assert!(speaks_acp(
            "/Users/me/.opencode/bin/opencode",
            &args(&["", "acp"])
        ));
        assert!(speaks_acp("gemini", &args(&["--experimental-acp"])));
        assert!(speaks_acp("codex-acp", &[]));
        assert!(speaks_acp("claude-code-acp", &[]));
        assert!(!speaks_acp("opencode", &args(&["run"])));
        assert!(!speaks_acp("python", &args(&["agent.py", "acp"])));
        assert!(!speaks_acp("my-agent", &[]));
    }

    #[test]
    fn terminal_apps_started_bare_run_their_acp_server() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let server = |c: &str, a: &[&str]| acp_server_for(c, &args(a));
        assert_eq!(server("codex", &[]), Some(("codex-acp".into(), vec![])));
        assert_eq!(
            server("/opt/homebrew/bin/codex", &[" "]),
            Some(("codex-acp".into(), vec![]))
        );
        assert_eq!(
            server("C:\\Tools\\Claude.exe", &[]),
            Some(("claude-agent-acp".into(), vec![]))
        );
        assert_eq!(
            server("/usr/local/bin/gemini", &[]),
            Some((
                "/usr/local/bin/gemini".into(),
                vec!["--experimental-acp".to_string()]
            ))
        );
        // Given arguments, it may be a one-shot mode: left as it is.
        assert_eq!(server("codex", &["exec"]), None);
        assert_eq!(server("codex-acp", &[]), None);
        assert_eq!(server("my-agent", &[]), None);
    }

    #[test]
    fn an_agent_that_wanted_a_terminal_is_told_what_to_set() {
        let hint = terminal_hint(&["Error: stdin is not a terminal"]).unwrap();
        assert!(hint.contains("codex-acp"), "{hint}");
        assert!(
            terminal_hint(&["ERROR Raw mode is not supported on the current process.stdin"])
                .is_some()
        );
        assert!(terminal_hint(&["Error: not signed in"]).is_none());
        assert!(terminal_hint(&[]).is_none());
    }
}
