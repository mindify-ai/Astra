//! Remote SSH hosts end to end, minus ssh itself: `astra_remote::Remotes` runs its real scripts with `sh` under
//! a temporary `HOME` (where `~/.cargo/bin/astrad` is this build's binary) and "forwards" ports with a local
//! TCP proxy. Checks the desktop starts `astrad`, pairs, syncs, reconnects after the link drops, and stops it.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_node::{Node, NodeConfig};
use astra_remote::{
    CommandLine, Gh, HostRef, RemoteError, RemoteKind, Remotes, RemotesConfig, Source, SshState,
    SshStatus, Transport, Tunnel, Upstream, ssh_node_id,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..1200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out: {what}");
}

/// A "host" that is this machine with another `HOME`.
struct LocalHost {
    home: PathBuf,
    /// Cuts every open tunnel (a dropped link).
    cut: Arc<Notify>,
    /// Tunnels open right now.
    live: Arc<AtomicUsize>,
}

/// The codespace each script was run on (`None` for a plain SSH host), across every test in this file.
static RAN_ON: Mutex<Vec<Option<String>>> = Mutex::new(Vec::new());

#[async_trait::async_trait]
impl Transport for LocalHost {
    async fn run(&self, host: &HostRef, script: &str) -> Result<String, RemoteError> {
        RAN_ON.lock().expect("lock").push(host.codespace.clone());
        let mut child = tokio::process::Command::new("sh")
            .arg("-s")
            .env("HOME", &self.home)
            .env("PATH", "/usr/bin:/bin")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| RemoteError::Ssh(e.to_string()))?;
        let mut stdin = child.stdin.take().expect("stdin");
        stdin
            .write_all(script.as_bytes())
            .await
            .map_err(|e| RemoteError::Ssh(e.to_string()))?;
        drop(stdin);
        let out = child
            .wait_with_output()
            .await
            .map_err(|e| RemoteError::Ssh(e.to_string()))?;
        if !out.status.success() {
            return Err(RemoteError::Ssh(
                String::from_utf8_lossy(&out.stderr).into_owned(),
            ));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// `sh -c <command>` under the host's `HOME`: the editor's file session and a terminal's shell.
    fn command_line(
        &self,
        _host: &HostRef,
        command: &str,
        _tty: bool,
    ) -> Result<CommandLine, RemoteError> {
        Ok(CommandLine {
            program: "sh".into(),
            args: vec!["-c".into(), command.into()],
            env: vec![
                ("HOME".into(), self.home.to_string_lossy().into_owned()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ],
        })
    }

    async fn forward(
        &self,
        _host: &HostRef,
        remote_port: u16,
    ) -> Result<Box<dyn Tunnel>, RemoteError> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| RemoteError::Ssh(e.to_string()))?;
        let local_port = listener.local_addr().expect("addr").port();
        let proxy = tokio::spawn(async move {
            let mut conns = tokio::task::JoinSet::new();
            while let Ok((mut inbound, _)) = listener.accept().await {
                conns.spawn(async move {
                    if let Ok(mut out) =
                        tokio::net::TcpStream::connect(("127.0.0.1", remote_port)).await
                    {
                        let _ = tokio::io::copy_bidirectional(&mut inbound, &mut out).await;
                    }
                });
            }
        });
        self.live.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(LocalTunnel {
            local_port,
            proxy,
            cut: self.cut.clone(),
            live: self.live.clone(),
        }))
    }
}

struct LocalTunnel {
    local_port: u16,
    proxy: tokio::task::JoinHandle<()>,
    cut: Arc<Notify>,
    live: Arc<AtomicUsize>,
}

impl Drop for LocalTunnel {
    fn drop(&mut self) {
        self.proxy.abort();
        self.live.fetch_sub(1, Ordering::SeqCst);
    }
}

#[async_trait::async_trait]
impl Tunnel for LocalTunnel {
    fn local_port(&self) -> u16 {
        self.local_port
    }
    async fn closed(&mut self) -> String {
        self.cut.notified().await;
        self.proxy.abort();
        "the link dropped".into()
    }
}

/// Stops the test host's `astrad` however the test ends.
struct StopOnDrop(PathBuf);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        if let Ok(pid) = std::fs::read_to_string(self.0.join("astrad.pid")) {
            let _ = std::process::Command::new("kill").arg(pid.trim()).status();
        }
    }
}

fn pid_alive(pid: &str) -> bool {
    std::process::Command::new("kill")
        .args(["-0", pid.trim()])
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn host_with_astrad(root: &Path) -> PathBuf {
    let home = root.join("home");
    let bin = home.join(".cargo/bin");
    std::fs::create_dir_all(&bin).expect("mkdir");
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_astrad"), bin.join("astrad")).expect("link");
    home
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connects_a_host_over_ssh_and_keeps_it_connected() {
    let tmp = tempfile::tempdir().expect("tmp");
    let home = host_with_astrad(tmp.path());
    let ssh_config = tmp.path().join("ssh_config");
    std::fs::write(&ssh_config, "Host build-box\n  HostName 10.0.0.9\n").expect("config");

    let mut desk_config = NodeConfig::new(tmp.path().join("desk"), "n-desk", "ws-local", "p-me");
    desk_config.runtime = false;
    let desk = Node::open(desk_config).await.expect("desk");

    let cut = Arc::new(Notify::new());
    let live = Arc::new(AtomicUsize::new(0));
    let seen: Arc<Mutex<Vec<SshStatus>>> = Arc::default();
    let mut config =
        RemotesConfig::new(tmp.path().join("state"), "ws-local", "p-me", Upstream::Peer);
    config.ssh_config = Some(ssh_config);
    config.online_timeout = Duration::from_secs(30);
    let remotes = Remotes::with_transport(
        config,
        desk.clone(),
        Arc::new(LocalHost {
            home: home.clone(),
            cut: cut.clone(),
            live: live.clone(),
        }),
        {
            let seen = seen.clone();
            move |s: &SshStatus| seen.lock().expect("lock").push(s.clone())
        },
    );
    assert!(remotes.single());

    // Hosts: the config's, then the ones added (saved across restarts of the manager).
    let added = remotes.add(" me@other:2222 ").expect("add");
    assert_eq!(added.source, Source::Saved);
    assert!(remotes.add("-oProxyCommand=x").is_err());
    let hosts = remotes.hosts();
    assert_eq!(
        hosts
            .iter()
            .map(|h| (h.alias.as_str(), h.source))
            .collect::<Vec<_>>(),
        [
            ("build-box", Source::Config),
            ("me@other:2222", Source::Saved)
        ]
    );
    let node_id = ssh_node_id("build-box", "ws-local");
    assert_eq!(hosts[0].node_id, node_id);
    let data = home.join(".astra/ssh").join(&node_id);
    let _stop = StopOnDrop(data.clone());

    // Connect: astrad starts on the host, pairs with the desktop, and announces itself as a runner node.
    remotes.connect("build-box").expect("connect");
    eventually("connected", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.alias == "build-box" && s.state == SshState::Connected)
    })
    .await;
    let states: Vec<SshState> = seen.lock().expect("lock").iter().map(|s| s.state).collect();
    assert_eq!(
        states,
        [
            SshState::Connecting,
            SshState::Starting,
            SshState::Connected
        ],
        "{:?}",
        seen.lock().expect("lock")
    );
    eventually("the host's runner node reaches the desktop", || {
        desk.with_state(|s| s.nodes.contains_key(&node_id))
    })
    .await;
    assert!(desk.connectivity().online);
    let pid = std::fs::read_to_string(data.join("astrad.pid")).expect("pid");
    assert!(pid_alive(&pid));
    assert!(
        std::fs::read_to_string(data.join("lan/devices.json")).is_ok_and(|d| d.contains("n-desk")),
        "the desktop paired with the host"
    );

    // The link drops: it reconnects to the same astrad (already paired: no new code is needed).
    seen.lock().expect("lock").clear();
    cut.notify_waiters();
    eventually("reconnecting", || {
        seen.lock().expect("lock").iter().any(|s| {
            s.state == SshState::Connecting
                && s.detail
                    .as_deref()
                    .is_some_and(|d| d.starts_with("Reconnecting"))
        })
    })
    .await;
    eventually("connected again", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.state == SshState::Connected)
    })
    .await;
    assert_eq!(
        std::fs::read_to_string(data.join("astrad.pid")).expect("pid"),
        pid,
        "the running astrad was reused"
    );

    // The code editor works on the host's files while it is connected: its home folder by default.
    let root = remotes.fs_home("build-box").await.expect("home");
    assert_eq!(
        Path::new(&root),
        home.canonicalize().expect("canonical home"),
        "the host's home"
    );
    std::fs::create_dir_all(home.join("project/src")).expect("mkdir");
    std::fs::write(home.join("project/README.md"), "# project\n").expect("write");
    let project = format!("{root}/project");
    let entries = remotes
        .fs_list("build-box", &project, "")
        .await
        .expect("list");
    assert_eq!(
        entries
            .iter()
            .map(|e| (e.path.as_str(), e.kind))
            .collect::<Vec<_>>(),
        [("src", RemoteKind::Dir), ("README.md", RemoteKind::File)]
    );
    remotes
        .fs_write("build-box", &project, "src/lib.rs", b"pub fn a() {}\n")
        .await
        .expect("write");
    assert_eq!(
        remotes
            .fs_read("build-box", &project, "src/lib.rs", 1024)
            .await
            .expect("read"),
        b"pub fn a() {}\n"
    );
    assert_eq!(
        std::fs::read_to_string(home.join("project/src/lib.rs")).expect("on the host"),
        "pub fn a() {}\n"
    );
    assert!(
        remotes
            .fs_read("build-box", &project, "../.astra/ssh", 1024)
            .await
            .is_err()
    );
    assert_eq!(
        remotes
            .fs_base("build-box", &project, "README.md")
            .await
            .expect("base"),
        None,
        "not a repository"
    );
    // A terminal's shell on the host, in the folder.
    let shell = remotes
        .shell("build-box", Some(&project))
        .expect("shell command");
    assert_eq!(shell.program, Path::new("sh"));
    assert!(
        shell.args.last().is_some_and(|c| c.contains("/project")),
        "{shell:?}"
    );
    // An unconnected host's files and shells are refused, so nothing starts one behind your back.
    assert!(remotes.fs_home("me@other:2222").await.is_err());
    assert!(remotes.shell("me@other:2222", None).is_err());

    // A dev server on the host's loopback: it is listed, forwarded here, and opens through the forward.
    let dev = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("dev server");
    let dev_port = dev.local_addr().expect("addr").port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = dev.accept().await {
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
                .await;
        }
    });
    let listening = remotes.listening_ports("build-box").await.expect("ports");
    assert!(
        listening.iter().any(|p| p.port == dev_port),
        "{dev_port} in {listening:?}"
    );
    let forwarded = remotes
        .forward_port("build-box", dev_port)
        .await
        .expect("forward");
    assert_eq!(forwarded.remote_port, dev_port);
    assert_eq!(
        forwarded.url,
        format!("http://localhost:{}/", forwarded.local_port)
    );
    let mut page = tokio::net::TcpStream::connect(("127.0.0.1", forwarded.local_port))
        .await
        .expect("open the forward");
    let mut body = String::new();
    page.read_to_string(&mut body).await.expect("read");
    assert!(body.ends_with("hello"), "{body}");
    assert_eq!(
        remotes
            .forward_port("build-box", dev_port)
            .await
            .expect("again"),
        forwarded,
        "an open forward is reused"
    );
    assert_eq!(
        remotes.forwarded_ports().await,
        std::slice::from_ref(&forwarded)
    );
    assert_eq!(
        live.load(Ordering::SeqCst),
        2,
        "the sync tunnel and the port"
    );
    assert!(remotes.close_port("build-box", dev_port));
    assert!(!remotes.close_port("build-box", dev_port));
    assert!(remotes.forwarded_ports().await.is_empty());
    assert_eq!(live.load(Ordering::SeqCst), 1);
    // A port is forwarded from a connected host only.
    assert!(
        remotes
            .forward_port("me@other:2222", dev_port)
            .await
            .is_err()
    );
    assert!(remotes.listening_ports("me@other:2222").await.is_err());
    remotes
        .forward_port("build-box", dev_port)
        .await
        .expect("forward again");

    // The app restarts: closing every connection returns once the tunnels are gone, and astrad keeps running.
    assert_eq!(live.load(Ordering::SeqCst), 2);
    remotes.close_all().await;
    assert_eq!(live.load(Ordering::SeqCst), 0, "the tunnels were closed");
    assert!(
        remotes.forwarded_ports().await.is_empty(),
        "forwards close with the connection"
    );
    assert!(remotes.statuses().is_empty());
    assert!(pid_alive(&pid));
    remotes.connect("build-box").expect("connect");
    eventually("connected after closing", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.state == SshState::Connected)
    })
    .await;

    // Disconnect and stop astrad on the host.
    remotes
        .disconnect("build-box", true)
        .await
        .expect("disconnect");
    assert!(remotes.statuses().is_empty());
    assert!(
        remotes.fs_list("build-box", &project, "").await.is_err(),
        "files close with the connection"
    );
    eventually("astrad stopped", || !pid_alive(&pid)).await;
    assert!(!data.join("astrad.pid").exists());
    eventually("offline", || !desk.connectivity().online).await;

    // Forgetting an added host; an unknown host can't be connected.
    remotes.remove("me@other:2222").expect("remove");
    assert_eq!(remotes.hosts().len(), 1);
    assert!(matches!(
        remotes.connect("me@other:2222"),
        Err(RemoteError::Unknown(_))
    ));
    desk.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_host_without_astrad_says_what_it_runs() {
    let tmp = tempfile::tempdir().expect("tmp");
    // The script also looks in /usr/local/bin and /opt/homebrew/bin; skip where astrad is installed there.
    if ["/usr/local/bin/astrad", "/opt/homebrew/bin/astrad"]
        .iter()
        .any(|p| Path::new(p).exists())
    {
        return;
    }
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&home).expect("mkdir");
    let mut desk_config = NodeConfig::new(tmp.path().join("desk"), "n-desk", "ws-local", "p-me");
    desk_config.runtime = false;
    let desk = Node::open(desk_config).await.expect("desk");
    let mut config =
        RemotesConfig::new(tmp.path().join("state"), "ws-local", "p-me", Upstream::Peer);
    config.ssh_config = None;
    let remotes = Remotes::with_transport(
        config,
        desk.clone(),
        Arc::new(LocalHost {
            home,
            cut: Arc::new(Notify::new()),
            live: Arc::default(),
        }),
        |_: &SshStatus| {},
    );
    remotes.add("bare-host").expect("add");
    remotes.connect("bare-host").expect("connect");
    eventually("error", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.state == SshState::Error)
    })
    .await;
    let status = remotes.statuses().remove(0);
    let missing = status.missing.expect("missing");
    assert!(!missing.os.is_empty() && !missing.arch.is_empty());
    assert_eq!(
        status.detail.as_deref(),
        Some("astrad is not installed on bare-host")
    );
    assert!(!desk.connectivity().online);
    desk.shutdown();
}

/// A host with no `astrad`, whose `cargo` "builds" it: it logs a line, waits, then links this build's binary to
/// where `cargo install` would put it. The arguments it was given are kept for the test to read.
fn host_with_cargo(root: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let home = root.join("home");
    let bin = home.join(".cargo/bin");
    std::fs::create_dir_all(&bin).expect("mkdir");
    let cargo = bin.join("cargo");
    std::fs::write(
        &cargo,
        format!(
            "#!/bin/sh\necho \"$@\" > \"$HOME/cargo-args\"\necho '   Compiling astrad v0.0.0'\nsleep 1\nln -s '{}' \"$HOME/.cargo/bin/astrad\"\n",
            env!("CARGO_BIN_EXE_astrad")
        ),
    )
    .expect("cargo");
    std::fs::set_permissions(&cargo, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    home
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn installs_astrad_on_a_host_without_it_then_connects() {
    let tmp = tempfile::tempdir().expect("tmp");
    if ["/usr/local/bin/astrad", "/opt/homebrew/bin/astrad"]
        .iter()
        .any(|p| Path::new(p).exists())
    {
        return;
    }
    let home = host_with_cargo(tmp.path());
    let mut desk_config = NodeConfig::new(tmp.path().join("desk"), "n-desk", "ws-local", "p-me");
    desk_config.runtime = false;
    let desk = Node::open(desk_config).await.expect("desk");
    let seen: Arc<Mutex<Vec<SshStatus>>> = Arc::default();
    let mut config =
        RemotesConfig::new(tmp.path().join("state"), "ws-local", "p-me", Upstream::Peer);
    config.ssh_config = None;
    config.online_timeout = Duration::from_secs(30);
    config.install_poll = Duration::from_millis(100);
    let remotes = Remotes::with_transport(
        config,
        desk.clone(),
        Arc::new(LocalHost {
            home: home.clone(),
            cut: Arc::new(Notify::new()),
            live: Arc::default(),
        }),
        {
            let seen = seen.clone();
            move |s: &SshStatus| seen.lock().expect("lock").push(s.clone())
        },
    );
    remotes.add("bare-host").expect("add");
    let node_id = ssh_node_id("bare-host", "ws-local");
    let _stop = StopOnDrop(home.join(".astra/ssh").join(&node_id));

    remotes.connect_with("bare-host", true).expect("connect");
    eventually("connected", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.state == SshState::Connected)
    })
    .await;

    // It said it was installing (with what the build was doing) before it started astrad.
    let states: Vec<SshState> = seen.lock().expect("lock").iter().map(|s| s.state).collect();
    let at = |state| states.iter().position(|s| *s == state);
    let installing = at(SshState::Installing).expect("installing");
    assert!(
        installing
            < states
                .iter()
                .rposition(|s| *s == SshState::Starting)
                .expect("starting")
    );
    assert!(at(SshState::Error).is_none(), "{states:?}");
    assert!(
        seen.lock()
            .expect("lock")
            .iter()
            .any(|s| s.state == SshState::Installing
                && s.detail.as_deref() == Some("Compiling astrad v0.0.0")),
        "{:?}",
        seen.lock().expect("lock")
    );
    // The build came from Astra's public source, pinned to the lock file.
    let args = std::fs::read_to_string(home.join("cargo-args")).expect("args");
    assert_eq!(
        args.trim(),
        format!(
            "install --locked --git {} astrad",
            astra_remote::ASTRAD_SOURCE
        )
    );
    assert_eq!(
        std::fs::read_to_string(home.join(".astra/install/status"))
            .expect("status")
            .trim(),
        "ok"
    );

    remotes.disconnect("bare-host", true).await.expect("stop");
    desk.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_install_says_why_and_keeps_the_manual_hint() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().expect("tmp");
    if ["/usr/local/bin/astrad", "/opt/homebrew/bin/astrad"]
        .iter()
        .any(|p| Path::new(p).exists())
    {
        return;
    }
    let home = tmp.path().join("home");
    let bin = home.join(".cargo/bin");
    std::fs::create_dir_all(&bin).expect("mkdir");
    std::fs::write(
        bin.join("cargo"),
        "#!/bin/sh\necho 'error: could not compile astrad'\nexit 101\n",
    )
    .expect("cargo");
    std::fs::set_permissions(bin.join("cargo"), std::fs::Permissions::from_mode(0o755))
        .expect("chmod");
    let mut desk_config = NodeConfig::new(tmp.path().join("desk"), "n-desk", "ws-local", "p-me");
    desk_config.runtime = false;
    let desk = Node::open(desk_config).await.expect("desk");
    let mut config =
        RemotesConfig::new(tmp.path().join("state"), "ws-local", "p-me", Upstream::Peer);
    config.ssh_config = None;
    config.install_poll = Duration::from_millis(100);
    let remotes = Remotes::with_transport(
        config,
        desk.clone(),
        Arc::new(LocalHost {
            home,
            cut: Arc::new(Notify::new()),
            live: Arc::default(),
        }),
        |_: &SshStatus| {},
    );
    remotes.add("bare-host").expect("add");
    remotes.connect_with("bare-host", true).expect("connect");
    eventually("error", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.state == SshState::Error)
    })
    .await;
    let status = remotes.statuses().remove(0);
    assert!(status.missing.is_some());
    let detail = status.detail.expect("detail");
    assert!(
        detail.starts_with("astrad did not install:")
            && detail.contains("could not compile astrad"),
        "{detail}"
    );
    desk.shutdown();
}

/// `gh` for tests: one codespace, whose state the test sets; records every call.
#[derive(Default)]
struct FakeGh {
    state: Mutex<String>,
    calls: Mutex<Vec<Vec<String>>>,
}

#[async_trait::async_trait]
impl Gh for FakeGh {
    async fn run(&self, args: &[String]) -> Result<String, RemoteError> {
        self.calls.lock().expect("lock").push(args.to_vec());
        let state = self.state.lock().expect("lock").clone();
        match args.get(1).map(String::as_str) {
            Some("list") => Ok(format!(
                r#"[{{"name":"fuzzy-train-1234","displayName":"fuzzy train","repository":"me/astra","state":"{state}","gitStatus":{{"ref":"main"}},"machineName":"basicLinux32gb"}}]"#
            )),
            Some("view") => Ok(format!(r#"{{"state":"{state}"}}"#)),
            Some("stop") => {
                *self.state.lock().expect("lock") = "Shutdown".into();
                Ok(String::new())
            }
            _ => Err(RemoteError::Ssh(format!("unexpected gh call: {args:?}"))),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_codespace_connects_through_gh_and_is_not_restarted_once_github_stops_it() {
    let tmp = tempfile::tempdir().expect("tmp");
    let home = host_with_astrad(tmp.path());
    let mut desk_config = NodeConfig::new(tmp.path().join("desk"), "n-desk", "ws-local", "p-me");
    desk_config.runtime = false;
    let desk = Node::open(desk_config).await.expect("desk");
    let cut = Arc::new(Notify::new());
    let gh = Arc::new(FakeGh::default());
    *gh.state.lock().expect("lock") = "Available".into();
    let mut config =
        RemotesConfig::new(tmp.path().join("state"), "ws-local", "p-me", Upstream::Peer);
    config.ssh_config = None;
    config.online_timeout = Duration::from_secs(30);
    let remotes = Remotes::with_parts(
        config,
        desk.clone(),
        Arc::new(LocalHost {
            home: home.clone(),
            cut: cut.clone(),
            live: Arc::default(),
        }),
        gh.clone(),
        |_: &SshStatus| {},
    );

    // Your codespaces come from gh; each connects under its alias and gets its own runner node.
    let list = remotes.codespaces().await.expect("list");
    assert_eq!(list.len(), 1);
    let alias = list[0].alias.clone();
    assert_eq!(alias, "codespace:fuzzy-train-1234");
    assert_eq!(list[0].node_id, ssh_node_id(&alias, "ws-local"));
    assert!(remotes.hosts().is_empty(), "codespaces are not saved hosts");
    assert_eq!(remotes.add(&alias).expect("add").source, Source::Codespace);
    assert!(matches!(
        remotes.connect("codespace:bad name"),
        Err(RemoteError::Invalid(_))
    ));
    let data = home.join(".astra/ssh").join(&list[0].node_id);
    let _stop = StopOnDrop(data.clone());

    remotes.connect(&alias).expect("connect");
    eventually("connected", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.alias == alias && s.state == SshState::Connected)
    })
    .await;
    // Other tests run scripts on plain hosts at the same time; this one's went through the codespace.
    assert!(
        RAN_ON
            .lock()
            .expect("lock")
            .iter()
            .any(|c| c.as_deref() == Some("fuzzy-train-1234")),
        "the scripts ran through the codespace"
    );
    eventually("the codespace's runner node reaches the desktop", || {
        desk.with_state(|s| s.nodes.contains_key(&list[0].node_id))
    })
    .await;

    // GitHub stops the codespace (its idle timeout): the link drops, and Astra does not start it again.
    *gh.state.lock().expect("lock") = "Shutdown".into();
    cut.notify_waiters();
    eventually("stopped, not reconnecting", || {
        remotes.statuses().iter().any(|s| {
            s.alias == alias
                && s.state == SshState::Error
                && s.detail
                    .as_deref()
                    .is_some_and(|d| d.contains("stopped on GitHub"))
        })
    })
    .await;
    assert!(
        gh.calls
            .lock()
            .expect("lock")
            .iter()
            .any(|c| c[..3] == ["codespace", "view", "-c"])
    );

    // Connecting again is your call, and starts it; stopping it stops it on GitHub after disconnecting.
    *gh.state.lock().expect("lock") = "Available".into();
    remotes.connect(&alias).expect("connect");
    eventually("connected again", || {
        remotes
            .statuses()
            .iter()
            .any(|s| s.alias == alias && s.state == SshState::Connected)
    })
    .await;
    remotes
        .stop_codespace("fuzzy-train-1234")
        .await
        .expect("stop");
    assert!(remotes.statuses().is_empty());
    assert_eq!(gh.state.lock().expect("lock").as_str(), "Shutdown");
    assert!(remotes.stop_codespace("-c").await.is_err());
    desk.shutdown();
}
