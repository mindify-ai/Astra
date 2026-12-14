//! The POSIX `sh` scripts run on a host (`ssh <host> sh -s`, the script on stdin, so nothing depends on the
//! host's login shell and no value shows up in its process list), and what they print back.
//!
//! `astrad` keeps its state in `~/.astra/ssh/<node-id>/` on the host: its store, LAN key and paired devices,
//! `astrad.pid`, `astrad.log`, and `mode` (how it was started, so a change of mode restarts it).

use serde::Deserialize;
use sha2::{Digest, Sha256};

/// How the host's `astrad` syncs.
#[derive(Clone)]
pub enum Upstream {
    /// Through this desktop, over an SSH tunnel to its LAN server (a local-only workspace).
    Peer,
    /// With the sync server, on its own (signed in). The session token reaches the host through the script on
    /// stdin and `astrad`'s environment, never its command line.
    Relay { url: String, token: String },
}

impl std::fmt::Debug for Upstream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Upstream::Peer => f.write_str("Peer"),
            Upstream::Relay { url, .. } => f.debug_struct("Relay").field("url", url).finish(),
        }
    }
}

/// Single-quotes a value for `sh`.
pub(crate) fn sq(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// What the host's `astrad` is started with, recorded in its `mode` file: a different one restarts it. Holds a
/// digest of the token, not the token.
fn mode(upstream: &Upstream) -> String {
    match upstream {
        Upstream::Peer => "lan".into(),
        Upstream::Relay { url, token } => {
            let digest = hex::encode(Sha256::digest(token.as_bytes()));
            format!("relay {url} {}", &digest[..16])
        }
    }
}

/// Where `astrad` lives on the host (a path the host's `sh` expands).
pub(crate) fn data_dir(node_id: &str) -> String {
    format!("\"$HOME/.astra/ssh/\"{}", sq(node_id))
}

const PRELUDE: &str = r#"set -u
PATH="$HOME/.cargo/bin:$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
export PATH
running() { [ -f "$D/astrad.pid" ] && kill -0 "$(cat "$D/astrad.pid")" 2>/dev/null; }
logtail() { tail -n 4 "$D/astrad.log" 2>/dev/null | tr '\n' ' '; }
"#;

/// Where `astrad` is built from on a host that has none (`astradInstallCommand` in `@astra/client` names the
/// same place).
pub const ASTRAD_SOURCE: &str = "https://github.com/mindify-ai/Astra";

/// The install keeps its state in `~/.astra/install/` on the host: `pid`, `log` and, once it ends, `status`.
const INSTALL_PRELUDE: &str = r#"set -u
PATH="$HOME/.cargo/bin:$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
export PATH
I="$HOME/.astra/install"
busy() { [ -f "$I/pid" ] && kill -0 "$(cat "$I/pid")" 2>/dev/null; }
last() { tail -n "$1" "$I/log" 2>/dev/null | tr '\r\n' '  ' | cut -c1-300; }
"#;

/// The install itself, run detached on the host: Rust first when the host has no `cargo`, then `astrad`.
fn install_job() -> String {
    format!(
        r#"I="$HOME/.astra/install"
if ! command -v cargo >/dev/null 2>&1; then
  echo "Installing Rust"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  PATH="$HOME/.cargo/bin:$PATH"; export PATH
  command -v cargo >/dev/null 2>&1 || {{ echo "Rust did not install"; echo fail > "$I/status"; exit 1; }}
fi
echo "Building astrad"
if cargo install --locked --git {ASTRAD_SOURCE} astrad; then echo ok > "$I/status"; else echo fail > "$I/status"; fi
"#
    )
}

/// Starts installing `astrad` on a host that has none, detached so it outlives this `ssh` run, and prints one
/// result line ([`InstallResult`]). An install that is already running is left alone: [`install_poll`] follows
/// it. Building takes around ten minutes on a small machine.
pub(crate) fn install_start() -> String {
    format!(
        r#"{INSTALL_PRELUDE}mkdir -p "$I" || {{ echo "ASTRA_ERROR could not create $I"; exit 0; }}
if busy; then echo "ASTRA_INSTALLING"; exit 0; fi
if ! command -v cargo >/dev/null 2>&1 && ! command -v curl >/dev/null 2>&1; then
  echo "ASTRA_ERROR the host has neither Rust nor curl to fetch it with. Install curl there, then try again."; exit 0
fi
if ! command -v cc >/dev/null 2>&1; then
  echo "ASTRA_ERROR the host has no C compiler, which building astrad needs. Install one there (on Ubuntu: sudo apt-get install -y build-essential), then try again."; exit 0
fi
rm -f "$I/status"
nohup sh -c {job} >"$I/log" 2>&1 </dev/null &
echo $! > "$I/pid"
echo "ASTRA_INSTALLING"
"#,
        job = sq(&install_job())
    )
}

/// Says where the install started by [`install_start`] is, as one result line ([`InstallResult`]).
pub(crate) fn install_poll() -> String {
    format!(
        r#"{INSTALL_PRELUDE}if busy; then echo "ASTRA_INSTALLING $(last 1)"
elif [ "$(cat "$I/status" 2>/dev/null)" = ok ] && command -v astrad >/dev/null 2>&1; then echo "ASTRA_INSTALLED"
elif [ -f "$I/status" ]; then echo "ASTRA_ERROR astrad did not install: $(last 3)"
else echo "ASTRA_ERROR the install stopped before it finished: $(last 3)"
fi
"#
    )
}

/// What starting `astrad` on a host needs.
pub(crate) struct Start<'a> {
    pub node_id: &'a str,
    pub workspace_id: &'a str,
    pub me: &'a str,
    pub upstream: &'a Upstream,
}

/// Finds `astrad` on the host, starts it unless it already runs in the same mode, and prints one result line
/// ([`StartResult`]). Idempotent: reconnecting reuses the running `astrad`.
pub(crate) fn start(s: &Start<'_>) -> String {
    let mut script = format!("D={}\n{PRELUDE}", data_dir(s.node_id));
    script.push_str(
        r#"A=$(command -v astrad 2>/dev/null) || A=
if [ -z "$A" ]; then echo "ASTRA_MISSING $(uname -s) $(uname -m)"; exit 0; fi
mkdir -p "$D" || { echo "ASTRA_ERROR could not create $D"; exit 0; }
chmod 700 "$D" 2>/dev/null
"#,
    );
    script.push_str(&format!("MODE={}\n", sq(&mode(s.upstream))));
    script.push_str(
        r#"if running && [ "$(cat "$D/mode" 2>/dev/null)" != "$MODE" ]; then
  kill "$(cat "$D/astrad.pid")" 2>/dev/null
  i=0; while running && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
fi
"#,
    );
    let common = format!(
        "--data-dir \"$D\" --node-id {} --workspace {} --me {} --no-mdns",
        sq(s.node_id),
        sq(s.workspace_id),
        sq(s.me)
    );
    let launch = match s.upstream {
        Upstream::Peer => {
            format!("nohup \"$A\" run {common} --serve-lan 127.0.0.1:0")
        }
        Upstream::Relay { url, token } => format!(
            "ASTRA_TOKEN={} nohup \"$A\" run {common} --relay-url {}",
            sq(token),
            sq(url)
        ),
    };
    script.push_str(&format!(
        r#"if ! running; then
  rm -f "$D/lan/server.json"
  printf '%s' "$MODE" > "$D/mode"
  umask 077
  {launch} >"$D/astrad.log" 2>&1 </dev/null &
  echo $! > "$D/astrad.pid"
fi
"#
    ));
    match s.upstream {
        Upstream::Peer => script.push_str(
            r#"i=0
while [ ! -s "$D/lan/server.json" ]; do
  if ! running || [ $i -ge 150 ]; then echo "ASTRA_ERROR astrad did not start: $(logtail)"; exit 0; fi
  sleep 0.1; i=$((i+1))
done
P=$("$A" pair --json --data-dir "$D" --host 127.0.0.1 --ttl-secs 120 2>&1) || { echo "ASTRA_ERROR astrad pair failed: $P" | tr '\n' ' '; echo; exit 0; }
echo "ASTRA_PAIR $P"
"#,
        ),
        Upstream::Relay { .. } => script.push_str(
            r#"sleep 1
if running; then echo "ASTRA_STARTED"; else echo "ASTRA_ERROR astrad stopped: $(logtail)"; fi
"#,
        ),
    }
    script
}

/// Stops the host's `astrad` (if it runs) and prints `ASTRA_STOPPED`.
pub(crate) fn stop(node_id: &str) -> String {
    format!(
        "D={}\n{PRELUDE}{}",
        data_dir(node_id),
        r#"if running; then
  kill "$(cat "$D/astrad.pid")" 2>/dev/null
  i=0; while running && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
fi
rm -f "$D/astrad.pid" "$D/lan/server.json"
echo ASTRA_STOPPED
"#
    )
}

/// Where the host's LAN server listens, and a one-time code to pair this desktop with it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Pairing {
    pub port: u16,
    pub code: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StartResult {
    /// `astrad` is not on the host's `PATH`: what the host runs, for the install hint.
    Missing {
        os: String,
        arch: String,
    },
    Paired(Pairing),
    /// Started with a relay.
    Started,
    Failed(String),
}

/// Where an install is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum InstallResult {
    /// Still going, with the last line it logged (what it is compiling) when there is one.
    Running(Option<String>),
    Installed,
    Failed(String),
}

/// Reads the result line out of an install script's output (login banners and the like are skipped).
pub(crate) fn parse_install(stdout: &str) -> InstallResult {
    for line in stdout.lines().rev() {
        let line = line.trim();
        if line == "ASTRA_INSTALLED" {
            return InstallResult::Installed;
        }
        if let Some(rest) = line.strip_prefix("ASTRA_INSTALLING") {
            let rest = rest.trim();
            return InstallResult::Running((!rest.is_empty()).then(|| rest.to_string()));
        }
        if let Some(msg) = line.strip_prefix("ASTRA_ERROR ") {
            return InstallResult::Failed(msg.trim().to_string());
        }
    }
    InstallResult::Failed(
        "the host did not answer as expected (is its shell sh-compatible?)".into(),
    )
}

/// Reads the result line out of a start script's output (login banners and the like are skipped).
pub(crate) fn parse_start(stdout: &str) -> StartResult {
    for line in stdout.lines().rev() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("ASTRA_MISSING ") {
            let mut parts = rest.split_whitespace();
            return StartResult::Missing {
                os: parts.next().unwrap_or("unknown").to_lowercase(),
                arch: parts.next().unwrap_or("unknown").to_string(),
            };
        }
        if let Some(json) = line.strip_prefix("ASTRA_PAIR ") {
            return match serde_json::from_str::<Pairing>(json) {
                Ok(p) => StartResult::Paired(p),
                Err(e) => StartResult::Failed(format!("unexpected answer from astrad pair: {e}")),
            };
        }
        if line == "ASTRA_STARTED" {
            return StartResult::Started;
        }
        if let Some(msg) = line.strip_prefix("ASTRA_ERROR ") {
            return StartResult::Failed(msg.trim().to_string());
        }
    }
    StartResult::Failed("the host did not answer as expected (is its shell sh-compatible?)".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_for_sh() {
        assert_eq!(sq("plain"), "'plain'");
        assert_eq!(sq("it's"), r"'it'\''s'");
    }

    #[test]
    fn the_relay_token_is_never_on_a_command_line_or_in_the_mode_file() {
        let relay = Upstream::Relay {
            url: "wss://sync.example.com/v1/sync".into(),
            token: "secret.jwt.token".into(),
        };
        let script = start(&Start {
            node_id: "n-ssh-1",
            workspace_id: "ws-a",
            me: "p-a",
            upstream: &relay,
        });
        let launch = script
            .lines()
            .find(|l| l.contains("nohup"))
            .expect("launch line");
        assert!(
            launch
                .trim_start()
                .starts_with("ASTRA_TOKEN='secret.jwt.token' nohup")
        );
        assert!(!launch.contains("--token"));
        assert!(!mode(&relay).contains("secret"));
        assert_ne!(
            mode(&relay),
            mode(&Upstream::Relay {
                url: "wss://sync.example.com/v1/sync".into(),
                token: "rotated".into()
            }),
            "a new token restarts astrad"
        );
        assert!(!format!("{relay:?}").contains("secret"));
    }

    #[test]
    fn peer_mode_serves_lan_on_loopback_only() {
        let script = start(&Start {
            node_id: "n-ssh-1",
            workspace_id: "ws-local",
            me: "p-me",
            upstream: &Upstream::Peer,
        });
        assert!(script.contains("--serve-lan 127.0.0.1:0"));
        assert!(script.contains("--no-mdns"));
        assert!(script.contains("pair --json"));
    }

    #[test]
    fn parses_install_results() {
        assert_eq!(
            parse_install("Welcome to Ubuntu\nASTRA_INSTALLING\n"),
            InstallResult::Running(None)
        );
        assert_eq!(
            parse_install("ASTRA_INSTALLING    Compiling tokio v1.40.0 \n"),
            InstallResult::Running(Some("Compiling tokio v1.40.0".into()))
        );
        assert_eq!(parse_install("ASTRA_INSTALLED\n"), InstallResult::Installed);
        assert_eq!(
            parse_install("ASTRA_ERROR astrad did not install: error: linker `cc` not found \n"),
            InstallResult::Failed("astrad did not install: error: linker `cc` not found".into())
        );
        assert!(matches!(
            parse_install("motd only\n"),
            InstallResult::Failed(_)
        ));
    }

    #[test]
    fn the_install_builds_from_the_public_source_and_never_asks() {
        let start = install_start();
        // The job is one quoted argument of `sh -c`, started detached with its output in a log.
        assert!(start.contains("nohup sh -c '"), "{start}");
        assert!(start.contains(r#">"$I/log" 2>&1 </dev/null &"#), "{start}");
        let job = install_job();
        assert!(
            job.contains(&format!(
                "cargo install --locked --git {ASTRAD_SOURCE} astrad"
            )),
            "{job}"
        );
        // Rust is fetched only when the host has no cargo, over https, with no prompt.
        assert!(
            job.contains("https://sh.rustup.rs | sh -s -- -y --profile minimal"),
            "{job}"
        );
        assert!(!job.contains("sudo"), "{job}");
    }

    #[test]
    fn parses_results_after_banners() {
        assert_eq!(
            parse_start("Welcome!\nASTRA_MISSING Linux x86_64\n"),
            StartResult::Missing {
                os: "linux".into(),
                arch: "x86_64".into()
            }
        );
        assert_eq!(
            parse_start(
                "motd\nASTRA_PAIR {\"host\":\"127.0.0.1\",\"port\":40001,\"code\":\"ABCD2345\",\"fingerprint\":\"ff\"}\n"
            ),
            StartResult::Paired(Pairing {
                port: 40001,
                code: "ABCD2345".into(),
                fingerprint: "ff".into()
            })
        );
        assert_eq!(parse_start("ASTRA_STARTED"), StartResult::Started);
        assert_eq!(
            parse_start("ASTRA_ERROR astrad did not start: boom"),
            StartResult::Failed("astrad did not start: boom".into())
        );
        assert!(matches!(
            parse_start("fish: unknown"),
            StartResult::Failed(_)
        ));
    }

    /// The scripts run under `sh -n` (syntax check) on the machine running the tests.
    #[cfg(unix)]
    #[test]
    fn scripts_are_valid_sh() {
        use std::io::Write;
        let relay = Upstream::Relay {
            url: "wss://x/v1/sync".into(),
            token: "t".into(),
        };
        for script in [
            start(&Start {
                node_id: "n-ssh-1",
                workspace_id: "ws",
                me: "p",
                upstream: &Upstream::Peer,
            }),
            start(&Start {
                node_id: "n-ssh-1",
                workspace_id: "ws",
                me: "p",
                upstream: &relay,
            }),
            stop("n-ssh-1"),
            install_start(),
            install_poll(),
            install_job(),
        ] {
            let mut child = std::process::Command::new("sh")
                .arg("-n")
                .stdin(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .expect("sh");
            child
                .stdin
                .take()
                .expect("stdin")
                .write_all(script.as_bytes())
                .expect("write");
            let out = child.wait_with_output().expect("wait");
            assert!(
                out.status.success(),
                "{}\n{script}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }
}
