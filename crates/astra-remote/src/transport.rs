//! How Astra reaches a host: the system `ssh` (your config, keys, agent, jump hosts and known hosts), never a
//! password prompt. Behind a trait so the connection flow can be tested without an SSH server.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

use crate::RemoteError;
use crate::codespaces::{explain_gh, gh_program};
use crate::hosts::{Destination, parse_destination};

/// Runs scripts on a host and forwards a port from it.
#[async_trait::async_trait]
pub trait Transport: Send + Sync + 'static {
    /// Runs `script` with `sh -s` on `host` and returns what it printed. Fails when the host can't be reached
    /// or the script exits non-zero, with a message for people.
    async fn run(&self, host: &HostRef, script: &str) -> Result<String, RemoteError>;
    /// Forwards a free loopback port here to `127.0.0.1:<remote_port>` on `host`, and resolves once it accepts
    /// connections. Dropping the tunnel closes it.
    async fn forward(
        &self,
        host: &HostRef,
        remote_port: u16,
    ) -> Result<Box<dyn Tunnel>, RemoteError>;
    /// Like [`Transport::forward`], for a forwarded port ([`crate::ports`]): on `local_port` here when one is
    /// given, and to `localhost:<remote_port>` over there, so a server listening on the host's IPv6 loopback
    /// only is reached too. Transports that can't choose (test fakes) leave the default, which forwards like
    /// [`Transport::forward`] on any free port.
    async fn forward_on(
        &self,
        host: &HostRef,
        local_port: Option<u16>,
        remote_port: u16,
    ) -> Result<Box<dyn Tunnel>, RemoteError> {
        let _ = local_port;
        self.forward(host, remote_port).await
    }
    /// The program and arguments that run `command` on `host`, for a process this side keeps open: the code
    /// editor's file session (`sh`), or a terminal's shell (`tty`: ask the host for a terminal). Transports
    /// that can't (test fakes) leave the default, which refuses.
    fn command_line(
        &self,
        host: &HostRef,
        command: &str,
        tty: bool,
    ) -> Result<CommandLine, RemoteError> {
        let _ = (host, command, tty);
        Err(RemoteError::Ssh(
            "this connection can't open files or shells on the host".into(),
        ))
    }
}

/// A process to run here that reaches a host: the program, its arguments and extra environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandLine {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// An open port forward.
#[async_trait::async_trait]
pub trait Tunnel: Send {
    /// The loopback port here.
    fn local_port(&self) -> u16;
    /// Resolves when the tunnel closes, with why.
    async fn closed(&mut self) -> String;
}

/// A host as `ssh` is given it: a `Host` alias from your config is passed as it is; a destination you added is
/// split into `[user@]host` and `-p <port>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRef {
    /// What you picked (the key everything else uses).
    pub alias: String,
    pub destination: Destination,
    /// Accept the host's key the first time (`StrictHostKeyChecking=accept-new`): for a machine Astra has just
    /// rented, whose address came from its provider's API. A key that later changes is still refused.
    pub accept_new_host_key: bool,
    /// A GitHub codespace, by name: reached with `gh codespace ssh -c <name>`, which picks the user and key and
    /// tunnels `ssh` through GitHub, so `destination` is not used.
    pub codespace: Option<String>,
}

impl HostRef {
    pub(crate) fn config(alias: &str) -> HostRef {
        HostRef {
            alias: alias.into(),
            destination: Destination {
                target: alias.into(),
                port: None,
            },
            accept_new_host_key: false,
            codespace: None,
        }
    }

    /// A codespace (`codespace:<name>`); the name must already be valid.
    pub(crate) fn codespace(alias: &str, name: &str) -> HostRef {
        HostRef {
            alias: alias.into(),
            destination: Destination {
                target: alias.into(),
                port: None,
            },
            accept_new_host_key: false,
            codespace: Some(name.into()),
        }
    }

    pub(crate) fn saved(alias: &str, accept_new_host_key: bool) -> Option<HostRef> {
        Some(HostRef {
            alias: alias.into(),
            destination: parse_destination(alias)?,
            accept_new_host_key,
            codespace: None,
        })
    }
}

/// The system `ssh` client, and `gh` for codespaces.
#[derive(Debug, Clone)]
pub struct SystemSsh {
    pub program: PathBuf,
    /// How long a script may take (connecting and starting `astrad`).
    pub timeout: Duration,
    /// The GitHub CLI for codespaces; `None` finds `gh` on the `PATH`.
    pub gh: Option<PathBuf>,
    /// How long a script on a codespace may take: `gh` starts a stopped codespace first, which takes a while.
    pub codespace_timeout: Duration,
}

impl Default for SystemSsh {
    fn default() -> Self {
        SystemSsh {
            program: PathBuf::from("ssh"),
            timeout: Duration::from_secs(90),
            gh: None,
            codespace_timeout: Duration::from_secs(5 * 60),
        }
    }
}

/// Options for every `ssh` run: no prompts (there is no terminal to answer them), a bounded connect, and
/// keepalives so a dead link is noticed within a minute.
const BASE: &[&str] = &[
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=20",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
];

/// The arguments for `ssh`: `extra` options, then `-- <destination> <command>`. For a codespace, the arguments
/// for `gh` instead: `codespace ssh -c <name> -- <options> <command>`, where `gh` puts its own destination
/// (the codespace's user at its end of GitHub's tunnel) between the options and the command.
pub(crate) fn ssh_args(host: &HostRef, extra: &[String], command: &str) -> Vec<String> {
    if let Some(name) = &host.codespace {
        let mut args: Vec<String> = ["codespace", "ssh", "-c", name.as_str(), "--"]
            .map(String::from)
            .to_vec();
        args.extend(BASE.iter().map(|s| (*s).to_string()));
        args.extend(extra.iter().cloned());
        args.push(command.into());
        return args;
    }
    let mut args: Vec<String> = BASE.iter().map(|s| (*s).to_string()).collect();
    if let Some(port) = host.destination.port {
        args.push("-p".into());
        args.push(port.to_string());
    }
    if host.accept_new_host_key {
        args.push("-o".into());
        args.push("StrictHostKeyChecking=accept-new".into());
    }
    args.extend(extra.iter().cloned());
    args.push("--".into());
    args.push(host.destination.target.clone());
    args.push(command.into());
    args
}

/// Turns `ssh`'s stderr into one line for people, with a hint for the failures that need you.
pub(crate) fn explain(host: &str, stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("Warning: Permanently added")
                && !l.starts_with("nohup:")
        })
        .collect();
    let all = lines.join(" ");
    if all.contains("Host key verification failed") {
        return format!(
            "Host key verification failed. Run `ssh {host}` once in a terminal to check and accept the host key, then connect again."
        );
    }
    if all.contains("Permission denied") {
        return format!(
            "{} Astra signs in with your SSH keys and agent only: add your key (`ssh-add`) or set IdentityFile for {host} in ~/.ssh/config.",
            lines.last().copied().unwrap_or("Permission denied.")
        );
    }
    match lines.last() {
        Some(last) => (*last).to_string(),
        None => format!("ssh to {host} failed"),
    }
}

/// What went wrong reaching `host`, for people.
pub(crate) fn explain_for(host: &HostRef, stderr: &str) -> String {
    if host.codespace.is_some() {
        explain_gh(&host.alias, stderr)
    } else {
        explain(&host.alias, stderr)
    }
}

impl SystemSsh {
    /// How long a script on `host` may take.
    fn timeout_for(&self, host: &HostRef) -> Duration {
        if host.codespace.is_some() {
            self.timeout.max(self.codespace_timeout)
        } else {
            self.timeout
        }
    }

    fn command(&self, host: &HostRef, args: &[String]) -> Result<Command, RemoteError> {
        let mut cmd = if host.codespace.is_some() {
            let mut cmd = Command::new(gh_program(self.gh.as_ref())?);
            // There is no terminal to answer a prompt.
            cmd.env("GH_PROMPT_DISABLED", "1")
                .env("GH_NO_UPDATE_NOTIFIER", "1");
            cmd
        } else {
            Command::new(&self.program)
        };
        cmd.args(args).kill_on_drop(true);
        #[cfg(windows)]
        {
            // No console window flashing up for each ssh run.
            cmd.creation_flags(0x0800_0000);
        }
        Ok(cmd)
    }
}

#[async_trait::async_trait]
impl Transport for SystemSsh {
    fn command_line(
        &self,
        host: &HostRef,
        command: &str,
        tty: bool,
    ) -> Result<CommandLine, RemoteError> {
        let extra: Vec<String> = if tty { vec!["-t".into()] } else { Vec::new() };
        let args = ssh_args(host, &extra, command);
        if host.codespace.is_some() {
            return Ok(CommandLine {
                program: gh_program(self.gh.as_ref())?,
                args,
                env: vec![
                    ("GH_PROMPT_DISABLED".into(), "1".into()),
                    ("GH_NO_UPDATE_NOTIFIER".into(), "1".into()),
                ],
            });
        }
        Ok(CommandLine {
            program: self.program.clone(),
            args,
            env: Vec::new(),
        })
    }

    async fn run(&self, host: &HostRef, script: &str) -> Result<String, RemoteError> {
        let mut child = self
            .command(host, &ssh_args(host, &[], "sh -s"))?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| RemoteError::Ssh(format!("could not run ssh: {e}")))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| RemoteError::Ssh("ssh: no stdin".into()))?;
        let script = script.to_string();
        let feed = async move {
            // A host that fails before reading closes the pipe: that error shows in stderr instead.
            let _ = stdin.write_all(script.as_bytes()).await;
            drop(stdin);
        };
        let wait = async {
            feed.await;
            child.wait_with_output().await
        };
        let out = tokio::time::timeout(self.timeout_for(host), wait)
            .await
            .map_err(|_| RemoteError::Ssh(format!("{} did not answer in time", host.alias)))?
            .map_err(|e| RemoteError::Ssh(format!("ssh: {e}")))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(RemoteError::Ssh(explain_for(
                host,
                &String::from_utf8_lossy(&out.stderr),
            )))
        }
    }

    async fn forward(
        &self,
        host: &HostRef,
        remote_port: u16,
    ) -> Result<Box<dyn Tunnel>, RemoteError> {
        self.open_forward(host, free_port()?, "127.0.0.1", remote_port)
            .await
    }

    async fn forward_on(
        &self,
        host: &HostRef,
        local_port: Option<u16>,
        remote_port: u16,
    ) -> Result<Box<dyn Tunnel>, RemoteError> {
        if let Some(port) = local_port {
            // The port can be taken between the check and ssh binding it: ssh then exits at once
            // (`ExitOnForwardFailure`), and the OS picks another.
            match self
                .open_forward(host, port, "localhost", remote_port)
                .await
            {
                Ok(tunnel) => return Ok(tunnel),
                Err(e) if !bind_failed(&e.to_string()) => return Err(e),
                Err(_) => {}
            }
        }
        self.open_forward(host, free_port()?, "localhost", remote_port)
            .await
    }
}

impl SystemSsh {
    /// `ssh -L 127.0.0.1:<local_port>:<target>:<remote_port>`, resolved once the local end accepts connections.
    /// `target` is resolved on the host; ssh tries each of its addresses (`localhost`: `::1`, then `127.0.0.1`).
    async fn open_forward(
        &self,
        host: &HostRef,
        local_port: u16,
        target: &str,
        remote_port: u16,
    ) -> Result<Box<dyn Tunnel>, RemoteError> {
        let extra = vec![
            "-o".into(),
            "ExitOnForwardFailure=yes".into(),
            "-L".into(),
            format!("127.0.0.1:{local_port}:{target}:{remote_port}"),
        ];
        // The remote command reads stdin until it closes: if this app goes away without closing the tunnel, the
        // pipe closes with it and the session (and the forward) ends instead of lingering.
        let mut child = self
            .command(host, &ssh_args(host, &extra, "cat >/dev/null"))?
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| RemoteError::Ssh(format!("could not run ssh: {e}")))?;
        let open_within = if host.codespace.is_some() {
            self.timeout_for(host)
        } else {
            self.timeout.min(Duration::from_secs(30))
        };
        let deadline = tokio::time::Instant::now() + open_within;
        loop {
            if let Some(status) = child
                .try_wait()
                .map_err(|e| RemoteError::Ssh(e.to_string()))?
            {
                let mut err = String::new();
                if let Some(mut s) = child.stderr.take() {
                    let _ = s.read_to_string(&mut err).await;
                }
                return Err(RemoteError::Ssh(format!(
                    "the tunnel to {} closed ({status}): {}",
                    host.alias,
                    explain_for(host, &err)
                )));
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", local_port))
                .await
                .is_ok()
            {
                return Ok(Box::new(SshTunnel {
                    child,
                    local_port,
                    host: host.clone(),
                }));
            }
            if tokio::time::Instant::now() > deadline {
                return Err(RemoteError::Ssh(format!(
                    "the tunnel to {} did not open in time",
                    host.alias
                )));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// Whether ssh gave up because the local end of a forward could not be bound (the port was taken).
fn bind_failed(why: &str) -> bool {
    why.contains("Address already in use") || why.contains("Could not request local forwarding")
}

/// A free loopback port (the OS picks it; ssh binds it right after).
fn free_port() -> Result<u16, RemoteError> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| RemoteError::Ssh(format!("no free local port: {e}")))?;
    Ok(l.local_addr()
        .map_err(|e| RemoteError::Ssh(e.to_string()))?
        .port())
}

struct SshTunnel {
    child: Child,
    local_port: u16,
    host: HostRef,
}

#[async_trait::async_trait]
impl Tunnel for SshTunnel {
    fn local_port(&self) -> u16 {
        self.local_port
    }

    async fn closed(&mut self) -> String {
        let status = self.child.wait().await;
        let mut err = String::new();
        if let Some(mut s) = self.child.stderr.take() {
            let _ = s.read_to_string(&mut err).await;
        }
        match status {
            Ok(s) if err.trim().is_empty() => {
                format!("the connection to {} closed ({s})", self.host.alias)
            }
            _ => explain_for(&self.host, &err),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_aliases_pass_through_and_added_ports_become_flags() {
        let args = ssh_args(&HostRef::config("build-box"), &[], "sh -s");
        assert_eq!(&args[args.len() - 3..], ["--", "build-box", "sh -s"]);
        assert!(args.contains(&"BatchMode=yes".to_string()));
        assert!(!args.contains(&"-p".to_string()));

        let host = HostRef::saved("me@host:2222", false).expect("valid");
        let args = ssh_args(
            &host,
            &["-L".into(), "1:127.0.0.1:2".into()],
            "cat >/dev/null",
        );
        let p = args.iter().position(|a| a == "-p").expect("-p");
        assert_eq!(args[p + 1], "2222");
        let dd = args.iter().position(|a| a == "--").expect("--");
        assert!(p < dd && args.iter().position(|a| a == "-L").expect("-L") < dd);
        assert_eq!(&args[dd + 1..], ["me@host", "cat >/dev/null"]);
        assert!(!args.iter().any(|a| a.starts_with("StrictHostKeyChecking")));
        assert!(HostRef::saved("-oProxyCommand=x", false).is_none());
    }

    #[test]
    fn a_rented_machine_accepts_its_first_host_key_and_nothing_else_does() {
        let host = HostRef::saved("ubuntu@198.51.100.2", true).expect("valid");
        let args = ssh_args(&host, &[], "sh -s");
        let o = args
            .iter()
            .position(|a| a == "StrictHostKeyChecking=accept-new")
            .expect("accept-new");
        assert_eq!(args[o - 1], "-o");
        assert!(o < args.iter().position(|a| a == "--").expect("--"));
        // `accept-new` only adds unknown keys: a changed key still fails, and BatchMode stays on.
        assert!(args.contains(&"BatchMode=yes".to_string()));
        let plain = ssh_args(&HostRef::config("build-box"), &[], "sh -s");
        assert!(!plain.iter().any(|a| a.starts_with("StrictHostKeyChecking")));
    }

    #[test]
    fn a_codespace_goes_through_gh_which_places_the_destination() {
        let host = HostRef::codespace("codespace:fuzzy-train-1", "fuzzy-train-1");
        let extra = vec!["-L".into(), "127.0.0.1:1:127.0.0.1:2".into()];
        let args = ssh_args(&host, &extra, "cat >/dev/null");
        assert_eq!(
            &args[..5],
            ["codespace", "ssh", "-c", "fuzzy-train-1", "--"]
        );
        // Only ssh options and the command follow: gh puts its own `user@localhost` before the command.
        assert_eq!(args.last().map(String::as_str), Some("cat >/dev/null"));
        assert_eq!(args.iter().filter(|a| *a == "--").count(), 1);
        assert!(!args.contains(&"codespace:fuzzy-train-1".to_string()));
        assert!(args.contains(&"BatchMode=yes".to_string()));
        assert!(args.contains(&"-L".to_string()));
        assert!(!args.iter().any(|a| a.starts_with("StrictHostKeyChecking")));
        let ssh = SystemSsh::default();
        assert!(ssh.timeout_for(&host) > ssh.timeout);
        assert_eq!(ssh.timeout_for(&HostRef::config("box")), ssh.timeout);
    }

    #[test]
    fn a_taken_local_port_is_told_from_other_failures() {
        let taken = explain(
            "box",
            "bind [127.0.0.1]:3000: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 3000\nCould not request local forwarding.\n",
        );
        assert!(bind_failed(&taken), "{taken}");
        assert!(!bind_failed(&explain(
            "box",
            "me@box: Permission denied (publickey).\n"
        )));
    }

    #[test]
    fn explains_failures_that_need_you() {
        assert!(explain("box", "Host key verification failed.\r\n").contains("Run `ssh box` once"));
        assert!(explain("box", "me@box: Permission denied (publickey).\n").contains("ssh-add"));
        assert_eq!(
            explain(
                "box",
                "Warning: Permanently added 'box' (ED25519) to the list of known hosts.\nssh: Could not resolve hostname box: nodename nor servname provided\n"
            ),
            "ssh: Could not resolve hostname box: nodename nor servname provided"
        );
        assert_eq!(explain("box", ""), "ssh to box failed");
    }
}
