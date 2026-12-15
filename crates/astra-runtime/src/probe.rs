//! The checks behind `connectAgent` and `testAgent`: each one does real work against the agent, short of
//! starting a session or a run, so CONNECT and TEST say whether the agent will actually work, and why not.
//!
//! - An ACP agent is started in an empty scratch directory and must answer the protocol's `initialize`
//!   handshake; it is stopped straight after, before any session exists, so it never sees a repository.
//! - A plain command must resolve to an executable file. It cannot be run: every run of it is a prompt.
//! - A LangGraph server must answer `GET /ok` with a success, and know the configured graph.
//! - A Viorant endpoint must answer without a server error. `/run` is never called: it would start and bill
//!   a run.
//!
//! Network checks are retried on errors that pass (a timeout, a refused or reset connection, `502`, `503`,
//! `504`), with a short backoff, so a blip does not read as a broken agent. Every error is a plain sentence that
//! says what was tried and what to change.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::adapters::acp::PROTOCOL_VERSION;
use crate::process::Supervised;

/// How long an ACP agent may take to answer `initialize` when checked. Long enough for a bridge that npx
/// downloads on first use; the apps wait longer than this for the answer.
pub const ACP_TIMEOUT: Duration = Duration::from_secs(120);
/// How long one HTTP attempt may take.
pub const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
/// The waits before the second and third attempt of a network check.
pub const RETRY_DELAYS: [Duration; 2] = [Duration::from_millis(500), Duration::from_millis(1500)];
/// Lines of an agent's stderr kept to explain a failed handshake.
const STDERR_LINES: usize = 12;

/// What an ACP agent said about itself in its `initialize` answer, for the success note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpInfo {
    /// `agentInfo.name` and `agentInfo.version`, when the agent sent them.
    pub name: Option<String>,
    pub version: Option<String>,
}

/// Starts `program args` (already resolved) in a fresh empty directory and runs the ACP `initialize`
/// handshake, within `timeout`. The process group is killed afterwards, answer or not. `shown` names the agent
/// in messages (the command it was set up with, not the path it resolved to).
pub async fn acp(
    program: &Path,
    args: &[String],
    shown: &str,
    timeout: Duration,
) -> Result<AcpInfo, String> {
    let dir = scratch_dir()?;
    let result = acp_in(program, args, shown, timeout, &dir).await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}

async fn acp_in(
    program: &Path,
    args: &[String],
    shown: &str,
    timeout: Duration,
    dir: &Path,
) -> Result<AcpInfo, String> {
    let mut proc = Supervised::spawn(&program.to_string_lossy(), args, dir)
        .map_err(|e| format!("`{shown}` could not be started: {e}"))?;
    let (Some(mut stdin), Some(stdout)) = (proc.child.stdin.take(), proc.child.stdout.take())
    else {
        return Err(format!("`{shown}` started without its stdio"));
    };
    let stderr: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(err) = proc.child.stderr.take() {
        let kept = stderr.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(mut k) = kept.lock() {
                    if k.len() == STDERR_LINES {
                        k.pop_front();
                    }
                    k.push_back(line);
                }
            }
        });
    }
    let hello = json!({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
            "clientInfo": {"name": "astra-check", "version": env!("CARGO_PKG_VERSION")}
        }
    });
    let sent = async {
        stdin.write_all(hello.to_string().as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await
    };
    // An agent that exits at once closes stdin before this lands; what it printed explains why.
    let write_failed = sent.await.is_err();

    let mut text_lines = 0usize;
    let answer = tokio::time::timeout(timeout, async {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(line) else {
                        text_lines += 1;
                        continue;
                    };
                    if msg.get("id") == Some(&json!(0))
                        && (msg.get("result").is_some() || msg.get("error").is_some())
                    {
                        return Some(msg);
                    }
                }
                Ok(None) | Err(_) => return None,
            }
        }
    })
    .await;
    proc.kill();
    // Give the stderr reader a moment to take the last lines.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let tail = stderr
        .lock()
        .map(|k| k.iter().cloned().collect::<Vec<_>>())
        .unwrap_or_default();
    let tail = if tail.is_empty() {
        String::new()
    } else {
        format!(" It said: {}", tail.join(" / "))
    };
    match answer {
        Err(_) => Err(format!(
            "`{shown}` started but did not answer the Agent Client Protocol handshake within {} s. If it is \
             not an ACP agent, choose Plain command under More options.{tail}",
            timeout.as_secs()
        )),
        Ok(None) if text_lines > 0 => Err(format!(
            "`{shown}` printed text instead of speaking the Agent Client Protocol. Choose Plain command under \
             More options, or the agent's ACP command.{tail}"
        )),
        Ok(None) => Err(format!(
            "`{shown}` exited before answering{}.{tail}",
            if write_failed {
                " (it closed its input at once)"
            } else {
                ""
            }
        )),
        Ok(Some(msg)) => {
            if let Some(err) = msg.get("error") {
                let why = err["message"].as_str().unwrap_or("an error");
                return Err(format!("`{shown}` refused the handshake: {why}."));
            }
            let result = &msg["result"];
            if let Some(v) = result["protocolVersion"].as_u64()
                && v != PROTOCOL_VERSION
            {
                return Err(format!(
                    "`{shown}` speaks Agent Client Protocol version {v}; Astra speaks version {PROTOCOL_VERSION}. \
                     Update the agent."
                ));
            }
            let field = |k: &str| {
                result["agentInfo"][k]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            Ok(AcpInfo {
                name: field("name"),
                version: field("version"),
            })
        }
    }
}

/// A new empty directory for a check to run in.
fn scratch_dir() -> Result<PathBuf, String> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("astra-check-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("could not make a scratch directory: {e}"))?;
    Ok(dir)
}

/// A plain command can only be checked for being there: running it would send it a prompt.
pub fn executable(program: &Path, shown: &str) -> Result<(), String> {
    let meta = std::fs::metadata(program).map_err(|e| format!("`{shown}` cannot be read: {e}"))?;
    if !meta.is_file() {
        return Err(format!("`{shown}` is not a file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "`{shown}` is not executable. Run `chmod +x` on it."
            ));
        }
    }
    Ok(())
}

/// Whether a failed attempt is worth another try.
fn passing(e: &reqwest::Error) -> bool {
    e.is_timeout() || e.is_connect() || e.is_request()
}

fn passing_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 502..=504)
}

/// A sentence for a failed request to `what` (an address as the person typed it).
pub fn describe(e: &reqwest::Error, what: &str) -> String {
    let mut chain = String::new();
    let mut source: Option<&dyn std::error::Error> = Some(e);
    while let Some(s) = source {
        chain.push_str(&s.to_string().to_lowercase());
        chain.push(' ');
        source = s.source();
    }
    if e.is_timeout() {
        format!("{what} did not answer within {} s", HTTP_TIMEOUT.as_secs())
    } else if chain.contains("dns")
        || chain.contains("failed to lookup")
        || chain.contains("name or service")
    {
        format!("{what}: the host name could not be found")
    } else if chain.contains("certificate") || chain.contains("tls") || chain.contains("ssl") {
        format!("{what}: the secure connection failed (TLS certificate)")
    } else if chain.contains("refused") {
        format!("{what} refused the connection. Is the server running?")
    } else if e.is_redirect() || e.status().is_some_and(|s| s.is_redirection()) {
        format!("{what} answered with a redirect, which Astra does not follow")
    } else {
        format!("{what} is not reachable")
    }
}

/// Sends what `build` makes, up to three times while the failure is one that passes. Returns the last answer,
/// whatever its status, or the sentence for the last error.
pub async fn send_retrying(
    build: impl Fn() -> reqwest::RequestBuilder,
    what: &str,
) -> Result<reqwest::Response, String> {
    let mut last: Result<reqwest::Response, String> = Err(format!("{what} is not reachable"));
    for attempt in 0..=RETRY_DELAYS.len() {
        if attempt > 0 {
            tokio::time::sleep(RETRY_DELAYS[attempt - 1]).await;
        }
        match build().send().await {
            Ok(r) if passing_status(r.status()) && attempt < RETRY_DELAYS.len() => {
                last = Ok(r);
            }
            Ok(r) => return Ok(r),
            Err(e) => {
                let again = passing(&e);
                last = Err(describe(&e, what));
                if !again {
                    return last;
                }
            }
        }
    }
    last
}

/// A client for checks: a timeout per attempt, and no redirects (a redirect could take a request elsewhere).
pub fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(HTTP_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

/// A LangGraph server at `endpoint` that knows `graph`.
pub async fn langgraph(http: &reqwest::Client, endpoint: &str, graph: &str) -> Result<(), String> {
    let base = endpoint.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("No endpoint configured".into());
    }
    let ok = send_retrying(|| http.get(format!("{base}/ok")), endpoint).await?;
    match ok.status().as_u16() {
        200..=299 => {}
        404 => {
            return Err(format!(
                "{endpoint} answered, but it is not a LangGraph server (no /ok). Check the address and port."
            ));
        }
        401 | 403 => return Err(format!("{endpoint} refused the request ({}).", ok.status())),
        _ => {
            return Err(format!(
                "{endpoint} answered {}: the server is not healthy.",
                ok.status()
            ));
        }
    }
    let graph = graph.trim();
    if graph.is_empty() {
        return Err("No graph configured. Give the graph's name, as in langgraph.json.".into());
    }
    let found = send_retrying(
        || {
            http.post(format!("{base}/assistants/search"))
                .json(&json!({"graph_id": graph, "limit": 1}))
        },
        endpoint,
    )
    .await?;
    // A server without the assistants API predates it; its `/ok` is all there is to check.
    if matches!(found.status().as_u16(), 404 | 405) {
        return Ok(());
    }
    if !found.status().is_success() {
        return Err(format!(
            "{endpoint} could not list its graphs ({}).",
            found.status()
        ));
    }
    let list = found.json::<Value>().await.unwrap_or(Value::Null);
    if list.as_array().is_some_and(|a| !a.is_empty()) {
        return Ok(());
    }
    // Name the graphs it has, so a typo is easy to fix.
    let names = match http
        .post(format!("{base}/assistants/search"))
        .json(&json!({"limit": 50}))
        .send()
        .await
    {
        Ok(r) => {
            let mut names: Vec<String> = r
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default()
                .iter()
                .filter_map(|a| a["graph_id"].as_str().map(str::to_string))
                .collect();
            names.sort();
            names.dedup();
            names
        }
        Err(_) => Vec::new(),
    };
    Err(if names.is_empty() {
        format!("{endpoint} has no graph named `{graph}`.")
    } else {
        format!(
            "{endpoint} has no graph named `{graph}`. It has: {}.",
            names.join(", ")
        )
    })
}

/// A Viorant endpoint (already checked against the allowlist) that answers without a server error.
pub async fn viorant(http: &reqwest::Client, url: &str, shown: &str) -> Result<(), String> {
    let r = send_retrying(|| http.get(url.trim_end_matches('/')), shown).await?;
    let status = r.status();
    if status.is_server_error() {
        return Err(format!(
            "{shown} answered {status}: the agent is not running. Deploy it again, or try later."
        ));
    }
    if status.is_redirection() {
        return Err(format!(
            "{shown} answered with a redirect, which Astra does not follow"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use wiremock::matchers::{body_json, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;

    #[tokio::test]
    async fn langgraph_needs_a_healthy_server_that_knows_the_graph() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/assistants/search"))
            .and(body_json(json!({"graph_id": "agent", "limit": 1})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([{"graph_id": "agent"}])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/assistants/search"))
            .and(body_json(json!({"graph_id": "agnet", "limit": 1})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/assistants/search"))
            .and(body_json(json!({"limit": 50})))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!([{"graph_id": "agent"}, {"graph_id": "researcher"}])),
            )
            .mount(&server)
            .await;
        let http = http_client().unwrap();
        langgraph(&http, &server.uri(), "agent").await.unwrap();
        let e = langgraph(&http, &server.uri(), "agnet").await.unwrap_err();
        assert!(
            e.ends_with("has no graph named `agnet`. It has: agent, researcher."),
            "{e}"
        );
        let e = langgraph(&http, &server.uri(), " ").await.unwrap_err();
        assert!(e.starts_with("No graph configured"), "{e}");
    }

    #[tokio::test]
    async fn langgraph_refuses_a_server_that_only_answers() {
        // Any web server answers; only a LangGraph server answers `/ok` with a success.
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let e = langgraph(&http_client().unwrap(), &server.uri(), "agent")
            .await
            .unwrap_err();
        assert!(e.contains("not a LangGraph server"), "{e}");

        let sick = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&sick)
            .await;
        let e = langgraph(&http_client().unwrap(), &sick.uri(), "agent")
            .await
            .unwrap_err();
        assert!(e.contains("answered 500"), "{e}");
    }

    #[tokio::test]
    async fn a_passing_failure_is_tried_again() {
        let server = MockServer::start().await;
        // Two 503s, then the server is up.
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(503))
            .up_to_n_times(2)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/assistants/search"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        langgraph(&http_client().unwrap(), &server.uri(), "agent")
            .await
            .unwrap();
        assert_eq!(server.received_requests().await.unwrap().len(), 4);
    }

    #[tokio::test]
    async fn a_closed_port_says_the_connection_was_refused() {
        // Bind and drop: nothing listens on the port any more.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let endpoint = format!("http://127.0.0.1:{port}");
        let e = langgraph(&http_client().unwrap(), &endpoint, "agent")
            .await
            .unwrap_err();
        assert!(e.contains("refused the connection"), "{e}");
    }

    #[tokio::test]
    async fn viorant_must_answer_without_a_server_error() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;
        viorant(&http_client().unwrap(), &server.uri(), "the agent")
            .await
            .unwrap();
        let down = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&down)
            .await;
        let e = viorant(&http_client().unwrap(), &down.uri(), "the agent")
            .await
            .unwrap_err();
        assert!(e.contains("answered 500"), "{e}");
    }

    #[cfg(unix)]
    mod acp {
        use std::os::unix::fs::PermissionsExt;

        use super::*;

        /// A shell script as an agent, in its own directory.
        fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        }

        #[tokio::test]
        async fn an_acp_agent_must_answer_the_handshake() {
            let dir = tempfile::tempdir().unwrap();
            let good = script(
                dir.path(),
                "good",
                r#"read line; echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentInfo":{"name":"good-agent","version":"1.2.3"}}}'; sleep 30"#,
            );
            let info = acp(&good, &[], "good", Duration::from_secs(10))
                .await
                .unwrap();
            assert_eq!(info.name.as_deref(), Some("good-agent"));
            assert_eq!(info.version.as_deref(), Some("1.2.3"));
        }

        #[tokio::test]
        async fn a_program_that_is_not_an_acp_agent_says_so() {
            let dir = tempfile::tempdir().unwrap();
            let chatty = script(dir.path(), "chatty", "echo 'Hello! What should I build?'");
            let e = acp(&chatty, &[], "chatty", Duration::from_secs(10))
                .await
                .unwrap_err();
            assert!(e.contains("printed text instead"), "{e}");

            let crash = script(dir.path(), "crash", "echo 'missing API key' >&2; exit 1");
            let e = acp(&crash, &[], "crash", Duration::from_secs(10))
                .await
                .unwrap_err();
            assert!(e.contains("exited before answering"), "{e}");
            assert!(e.contains("missing API key"), "{e}");

            let silent = script(dir.path(), "silent", "sleep 30");
            let e = acp(&silent, &[], "silent", Duration::from_millis(300))
                .await
                .unwrap_err();
            assert!(e.contains("did not answer"), "{e}");

            let old = script(
                dir.path(),
                "old",
                r#"read line; echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":9}}'"#,
            );
            let e = acp(&old, &[], "old", Duration::from_secs(10))
                .await
                .unwrap_err();
            assert!(e.contains("version 9"), "{e}");
        }

        #[test]
        fn a_plain_command_must_be_executable() {
            let dir = tempfile::tempdir().unwrap();
            let p = dir.path().join("agent");
            std::fs::write(&p, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(executable(&p, "agent").unwrap_err().contains("chmod +x"));
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            executable(&p, "agent").unwrap();
        }
    }
}
