//! `astrad`: headless Astra runner node and LAN host.

use std::net::SocketAddr;
use std::path::PathBuf;

use anyhow::Context;
use astra_node::remote::{RemoteHost, RemoteHostConfig};
use astra_node::{Node, NodeConfig, RelayConfig};
use astrad::pairing::{LanFiles, ServerInfo, local_ip, pair_uri, qr_text};
use clap::{Args, Parser, Subcommand};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(
    name = "astrad",
    version,
    about = "Headless Astra runner node",
    args_conflicts_with_subcommands = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Cmd>,
    #[command(flatten)]
    run: RunArgs,
}

#[derive(Subcommand, Debug)]
enum Cmd {
    /// Run the node (default).
    Run(Box<RunArgs>),
    /// Print a one-time pairing code and QR for a phone on the LAN.
    Pair(PairArgs),
    /// Run a reaction-network model and write its time series as CSV (for agents on this machine).
    #[command(after_help = astra_biosim::GUIDE)]
    Simulate(SimulateArgs),
}

#[derive(Args, Debug)]
struct SimulateArgs {
    /// The model file (`<name>.sim.json`).
    model: PathBuf,
    /// Where to write the CSV (default: `<name>.sim.csv` beside the model).
    #[arg(long)]
    out: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct RunArgs {
    /// Node data directory (SQLite store, worktrees, LAN keys).
    #[arg(long, env = "ASTRA_DATA_DIR", default_value = "./astra-data")]
    data_dir: PathBuf,
    /// This runner node's id (commands addressed to it are executed here).
    #[arg(long, env = "ASTRA_NODE_ID", default_value = "n-astrad")]
    node_id: String,
    /// Workspace id.
    #[arg(long, env = "ASTRA_WORKSPACE", default_value = "ws-local")]
    workspace: String,
    /// Local person id (defaults to the node id).
    #[arg(long, env = "ASTRA_ME")]
    me: Option<String>,
    /// Name this runner node shows under in the workspace (default: the host name).
    #[arg(long, env = "ASTRA_NODE_NAME")]
    name: Option<String>,
    /// Sync relay WebSocket URL, e.g. wss://astra.example.com/v1/sync.
    #[arg(long, env = "ASTRA_RELAY_URL")]
    relay_url: Option<String>,
    /// Session token for the relay.
    #[arg(long, env = "ASTRA_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Offer this node's workspace to your phone, or to a browser on another computer, through this relay
    /// (e.g. https://astra.example.com). Needs --token. Unlike --relay-url the workspace stays on this
    /// machine: the relay only passes encrypted traffic. Pair a device with `astrad pair --remote`.
    #[arg(long, env = "ASTRA_REMOTE_ACCESS", value_name = "RELAY_URL")]
    remote_access: Option<String>,
    /// Serve LAN sync (Noise WebSocket at /v1/lan) on this address, e.g. 0.0.0.0:7420.
    #[arg(long, env = "ASTRA_SERVE_LAN")]
    serve_lan: Option<SocketAddr>,
    /// Seed document loaded when the store is empty.
    #[arg(long)]
    seed: Option<PathBuf>,
    /// Do not run agents (sync only).
    #[arg(long)]
    no_runtime: bool,
    /// Do not advertise over mDNS.
    #[arg(long)]
    no_mdns: bool,
    /// Stop after this many minutes with no agent working and nothing new in the workspace (a cloud sandbox,
    /// which costs money while it runs). Unset: run until stopped.
    #[arg(long, env = "ASTRA_EXIT_WHEN_IDLE_MINS", value_name = "MINUTES")]
    exit_when_idle_mins: Option<u64>,
    /// Stop gracefully after this many seconds (a cloud sandbox sets this slightly below Cloud Run's hard
    /// timeout so results and a stop notice are flushed first).
    #[arg(long, env = "ASTRA_SANDBOX_MAX_SECS", value_name = "SECONDS")]
    max_runtime_secs: Option<u64>,
    /// A folder this node may clone repositories into (a cloud sandbox, which starts with an empty disk): a
    /// mission on a repository whose path is a folder directly inside it clones the repository's https
    /// address there first. Unset: a repository must already be on this machine.
    #[arg(long, env = "ASTRA_CLONE_ROOT", value_name = "DIR")]
    clone_root: Option<PathBuf>,
}

#[derive(Args, Debug)]
struct PairArgs {
    #[arg(long, env = "ASTRA_DATA_DIR", default_value = "./astra-data")]
    data_dir: PathBuf,
    /// Host to put in the QR (default: the address recorded by the running LAN server, else this machine's LAN IP).
    #[arg(long)]
    host: Option<String>,
    /// Port to put in the QR (default: the running LAN server's port).
    #[arg(long)]
    port: Option<u16>,
    /// Code lifetime in seconds.
    #[arg(long, default_value_t = 600)]
    ttl_secs: i64,
    /// Print one JSON line `{host, port, code, fingerprint}` instead of the QR (for tools, e.g. SSH hosts).
    /// With --remote: `{key, code, fingerprint}`.
    #[arg(long)]
    json: bool,
    /// Print a pairing key for remote access (`astrad run --remote-access`) instead of the LAN code and QR:
    /// type it in the web app or on your phone, under Settings, Your computers.
    #[arg(long)]
    remote: bool,
}

fn main() -> anyhow::Result<()> {
    // An agent started this executable to use the simulation tools: serve them and nothing else.
    if astra_node::astra_runtime::thermal::serve_mcp_if_asked() {
        return Ok(());
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(start())
}

async fn start() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    let cli = Cli::parse();
    match cli.command {
        Some(Cmd::Pair(p)) => pair(p),
        Some(Cmd::Simulate(s)) => simulate(s),
        Some(Cmd::Run(r)) => run(*r).await,
        None => run(cli.run).await,
    }
}

fn simulate(args: SimulateArgs) -> anyhow::Result<()> {
    let out = args
        .out
        .unwrap_or_else(|| astra_biosim::output_path(&args.model));
    let run = astra_biosim::run_file(&args.model, &out)?;
    print!("{}", run.summary());
    println!("wrote {}", out.display());
    Ok(())
}

fn pair(args: PairArgs) -> anyhow::Result<()> {
    let files = LanFiles::new(&args.data_dir);
    let key = files.key().context("node key")?;
    let info = files.server_info();
    let host = args
        .host
        .or_else(|| info.as_ref().map(|i| i.host.clone()))
        .or_else(|| local_ip().map(|ip| ip.to_string()))
        .unwrap_or_else(|| "127.0.0.1".into());
    let port = args.port.or(info.as_ref().map(|i| i.port)).unwrap_or(7420);
    let code = files
        .create_code(args.ttl_secs)
        .context("write pairing code")?;
    let fp = astra_node::noise::fingerprint(&key.public);
    if args.remote {
        let key = astra_node::pairing::pairing_key(&code, &fp);
        if args.json {
            println!(
                "{}",
                serde_json::json!({ "key": key, "code": code, "fingerprint": fp })
            );
            return Ok(());
        }
        println!("Pairing key: {key}");
        println!(
            "Valid once, for {} min. In the web app or on your phone, open Settings, then Your computers, \
             pick this computer and type the key.",
            args.ttl_secs / 60
        );
        return Ok(());
    }
    if args.json {
        println!(
            "{}",
            serde_json::json!({ "host": host, "port": port, "code": code, "fingerprint": fp })
        );
        return Ok(());
    }
    let uri = pair_uri(&host, port, &code, &fp);
    println!(
        "{}",
        qr_text(&uri).map_err(|e| anyhow::anyhow!("qr: {e:?}"))?
    );
    println!(
        "Pairing code: {code}  (valid for {} min)",
        args.ttl_secs / 60
    );
    println!("{uri}");
    println!("Node key fingerprint: {fp}");
    Ok(())
}

async fn run(args: RunArgs) -> anyhow::Result<()> {
    let relay = match (&args.relay_url, &args.token) {
        (Some(url), Some(token)) => Some(RelayConfig {
            url: url.clone(),
            token: token.clone(),
        }),
        (Some(_), None) => anyhow::bail!("--relay-url needs --token"),
        _ => None,
    };
    if args.remote_access.is_some() && args.token.is_none() {
        anyhow::bail!("--remote-access needs --token");
    }
    let mut config = NodeConfig::new(
        &args.data_dir,
        &args.node_id,
        &args.workspace,
        args.me.clone().unwrap_or_else(|| args.node_id.clone()),
    );
    config.runtime = !args.no_runtime;
    config.relay = relay;
    config.seed_if_empty = args.seed.clone();
    config.name = args.name.clone();
    config.clone_root = args.clone_root.clone();
    let node = Node::open(config).await.context("open node")?;
    tracing::info!(node = %args.node_id, workspace = %args.workspace, data_dir = %args.data_dir.display(), "astrad running");

    let mut _mdns = None;
    if let Some(addr) = args.serve_lan {
        let files = LanFiles::new(&args.data_dir);
        let key = files.key().context("node key")?;
        let fp = astra_node::noise::fingerprint(&key.public);
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .with_context(|| format!("bind {addr}"))?;
        let bound = listener.local_addr()?;
        let ip = if bound.ip().is_unspecified() {
            local_ip().unwrap_or(bound.ip())
        } else {
            bound.ip()
        };
        files.write_server_info(&ServerInfo {
            host: ip.to_string(),
            port: bound.port(),
        })?;
        if !args.no_mdns {
            match astrad::lan::advertise(&args.node_id, &args.workspace, ip, bound.port(), &fp) {
                Ok(d) => _mdns = Some(d),
                Err(e) => tracing::warn!(error = %e, "mDNS advertisement failed"),
            }
        }
        tracing::info!(%bound, %fp, "LAN sync listening (run `astrad pair` to pair a phone)");
        let app = astrad::lan::router(astrad::lan::LanState::new(node.clone(), files, key));
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, app).await {
                tracing::error!(error = %e, "LAN server stopped");
            }
        });
    }

    // Remote access: the same hub as the LAN (one pairing store), reached through the relay.
    let _remote = match (&args.remote_access, &args.token) {
        (Some(relay_url), Some(token)) => {
            let files = LanFiles::new(&args.data_dir);
            let key = files.key().context("node key")?;
            let name = args.name.clone().unwrap_or_else(|| args.node_id.clone());
            tracing::info!(relay = %relay_url, %name, "offering remote access (run `astrad pair --remote` to pair a device)");
            let host = RemoteHost::start(
                node.clone(),
                files,
                key,
                RemoteHostConfig {
                    relay_url: relay_url.clone(),
                    token: token.clone(),
                    name,
                },
            );
            let mut status = host.watch();
            tokio::spawn(async move {
                while status.changed().await.is_ok() {
                    let now = status.borrow().clone();
                    tracing::info!(status = ?now, "remote access");
                }
            });
            Some(host)
        }
        _ => None,
    };

    let idle = args
        .exit_when_idle_mins
        .filter(|m| *m > 0)
        .map(|m| std::time::Duration::from_secs(m * 60));
    let max_runtime = args
        .max_runtime_secs
        .filter(|s| *s > 0)
        .map(std::time::Duration::from_secs);
    let stop_reason = if idle.is_some() || max_runtime.is_some() {
        let cfg = astrad::idle::StopConfig {
            idle,
            max_runtime,
            cap_warn_before: astrad::idle::CAP_WARN_BEFORE,
            wait_warn_after: astrad::idle::WAIT_WARN_AFTER,
            poll: astrad::idle::POLL,
        };
        tokio::select! {
            () = shutdown_signal() => Some("stopped by signal".to_string()),
            reason = astrad::idle::wait_until_stop(&node, cfg, |msg| {
                tracing::info!(notice = %msg, "sandbox notice");
                node.announce_on_active_missions(msg);
            }) => {
                tracing::info!(reason = reason.as_text(), "stopping sandbox");
                Some(reason.as_text().to_string())
            }
        }
    } else {
        shutdown_signal().await;
        None
    };
    tracing::info!("shutting down");
    if let Some(reason) = stop_reason {
        node.flush_all();
        node.announce_on_active_missions(&format!(
            "Cloud sandbox stopped: {reason}. Unpushed disk changes are discarded; results and diffs remain in this thread."
        ));
        // Give the sync loop a brief moment to push the stop message before exiting.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    node.shutdown();
    if let Some(d) = _mdns {
        let _ = d.shutdown();
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
}
