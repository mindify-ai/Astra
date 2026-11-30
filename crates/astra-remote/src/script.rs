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
