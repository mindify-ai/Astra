//! Viorant adapter: one `POST {endpoint}/run` with `{"task": <prompt>}` per turn, authorized with the run key
//! kept on this runner node (secret `viorant_run_key`). The reply becomes message text.
//!
//! Without a run key, a node signed in to Astra runs the Astra agent Astra hosts on Viorant through its relay
//! instead (`POST <relay>/v1/agents/viorant/run` with a gateway token, `{endpoint, task}`), paid from the
//! person's Astra credit with Astra's own run key, which never reaches this node.
//!
//! The run key is read per turn and only ever goes into the `Authorization` header: never into an op, a log
//! line or an error.
//!
//! The endpoint is part of the agent entity, which any workspace member can edit, so it is untrusted: the key
//! is only ever sent to `https://<name>.agents.viorant.io` ([`check_endpoint`]), with redirects off.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::*;
use crate::gateway::{SESSION_ENDED, UNREACHABLE, USED_UP};
use crate::secrets::names::VIORANT_RUN_KEY;

/// No run key here, and the node is not signed in to Astra.
pub const NO_KEY: &str = "No Viorant run key on this runner node. Sign in to Astra to run the hosted Astra agent \
                          on your credit, or add a run key in Connect.";
/// The relay hosts a different Viorant agent (or none at that address).
pub const NOT_HOSTED: &str = "Astra does not host this Viorant agent. Add its run key in Connect.";
/// The relay hosts no Viorant agent.
pub const NOT_OFFERED: &str = "This sync server does not host the Astra agent on Viorant. Add a Viorant run key in \
                               Connect.";

/// Talks to an agent hosted on Viorant.
pub struct ViorantAdapter {
    /// The agent's base URL (`https://agent-<id>.agents.viorant.io`).
    pub endpoint: String,
    /// Which endpoints may receive the run key.
    pub hosts: ViorantHosts,
}

/// The domain every Viorant-hosted agent lives under.
pub const VIORANT_AGENT_DOMAIN: &str = "agents.viorant.io";

/// Which endpoints may receive the run key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ViorantHosts {
    /// `https://<name>.agents.viorant.io` only. The only mode a runner node uses.
    #[default]
    Viorant,
    /// Also plain-HTTP loopback (`127.0.0.1`, `[::1]`, `localhost`), for tests against a mock server. Set in
    /// code only; nothing in an op can select it.
    AlsoLoopback,
}

/// The endpoint as a URL, if the run key may be sent there: `https`, a host under
/// [`VIORANT_AGENT_DOMAIN`], the default port, and no user info, query or fragment.
pub fn check_endpoint(endpoint: &str, hosts: ViorantHosts) -> Result<reqwest::Url, String> {
    let bad = |why: &str| Err(format!("Viorant endpoint refused: {why}"));
    let Ok(url) = reqwest::Url::parse(endpoint.trim()) else {
        return bad("not a URL");
    };
    if !url.username().is_empty() || url.password().is_some() {
        return bad("it must not contain user info");
    }
    if url.query().is_some() || url.fragment().is_some() {
        return bad("it must not have a query or fragment");
    }
    let loopback = hosts == ViorantHosts::AlsoLoopback
        && url.scheme() == "http"
        && url.host_str().is_some_and(|h| {
            h == "localhost"
                || h.trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
    if loopback {
        return Ok(url);
    }
    if url.scheme() != "https" {
        return bad("it must use https");
    }
    // `port()` is `None` for an absent or default (443) port.
    if url.port().is_some() {
        return bad("it must use the default port");
    }
    // The parsed host is lowercase and punycode, so a suffix match is exact.
    let under_domain = url
        .host_str()
        .and_then(|h| h.strip_suffix(VIORANT_AGENT_DOMAIN))
        .and_then(|sub| sub.strip_suffix('.'))
        .is_some_and(|name| !name.is_empty() && !name.ends_with('.'));
    if !under_domain {
        return bad("its host must be under agents.viorant.io");
    }
    Ok(url)
}

/// `{endpoint}/run`, keeping any base path.
fn run_url(endpoint: &reqwest::Url) -> String {
    format!("{}/run", endpoint.as_str().trim_end_matches('/'))
}

/// An HTTP client that may carry the run key: no redirects (a redirect could take the request elsewhere), and
/// HTTPS only unless loopback is allowed for tests.
pub fn http_client(
    hosts: ViorantHosts,
    timeout: Option<Duration>,
) -> reqwest::Result<reqwest::Client> {
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .https_only(hosts == ViorantHosts::Viorant);
    if let Some(t) = timeout {
        b = b.timeout(t);
    }
    b.build()
}

/// Longest slice of an error body shown to people.
const ERROR_BODY_CHARS: usize = 300;

/// Fields that commonly hold an agent's answer, in order of preference.
const TEXT_FIELDS: [&str; 6] = ["output", "result", "response", "text", "message", "content"];

/// The text of a `/run` reply: the first string answer field of a JSON body, else the JSON itself, else the
/// raw body.
pub fn reply_text(body: &str) -> String {
    match serde_json::from_str::<Value>(body) {
        Ok(Value::String(s)) => s,
        Ok(v @ Value::Object(_)) => TEXT_FIELDS
            .iter()
            .find_map(|f| v[*f].as_str().map(str::to_string))
            .unwrap_or_else(|| serde_json::to_string_pretty(&v).unwrap_or_default()),
        Ok(v) => serde_json::to_string_pretty(&v).unwrap_or_default(),
        Err(_) => body.to_string(),
    }
}

/// The endpoint's host, for log lines (never the path or query).
fn host_of(endpoint: &str) -> String {
    reqwest::Url::parse(endpoint)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| "endpoint".into())
}

fn truncate(s: &str, max: usize) -> String {
    let s = s.trim();
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

/// Where one turn goes.
enum Target<'a> {
    /// The agent itself, with this node's run key.
    Direct { url: &'a str, key: &'a str },
    /// The relay's hosted route, with a gateway token, for the agent at `endpoint`.
    Hosted {
        url: &'a str,
        token: &'a str,
        endpoint: &'a str,
    },
}

/// The sentence for a refused hosted run.
fn hosted_refusal(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 => SESSION_ENDED,
        402 => USED_UP,
        404 => NOT_HOSTED,
        503 => NOT_OFFERED,
        429 => "Too many runs on Astra credit right now. Try again in a moment.",
        502 => "The hosted Astra agent on Viorant did not answer. Try again in a moment.",
        _ => UNREACHABLE,
    }
    .to_string()
}

/// Runs one task. `Ok(Some(text))` when it finished, `Ok(None)` when cancelled.
async fn run_task(
    http: &reqwest::Client,
    target: Target<'_>,
    task: &str,
    ctl: &mut mpsc::UnboundedReceiver<AgentControl>,
    queued: &mut Vec<String>,
) -> Result<Option<String>, String> {
    let call = async {
        let (url, secret, body) = match target {
            Target::Direct { url, key } => (url, key, json!({ "task": task })),
            Target::Hosted {
                url,
                token,
                endpoint,
            } => (url, token, json!({ "endpoint": endpoint, "task": task })),
        };
        let resp = http
            .post(url)
            .bearer_auth(secret)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Viorant run failed: {}", e.without_url()))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("Viorant run failed: {}", e.without_url()))?;
        if !status.is_success() {
            if matches!(target, Target::Hosted { .. }) {
                return Err(hosted_refusal(status));
            }
            let detail = truncate(&body, ERROR_BODY_CHARS).replace(secret, "***");
            return Err(if detail.is_empty() {
                format!("Viorant run failed: HTTP {status}")
            } else {
                format!("Viorant run failed: HTTP {status}: {detail}")
            });
        }
        Ok(reply_text(&body))
    };
    tokio::pin!(call);
    loop {
        tokio::select! {
            r = &mut call => return r.map(Some),
            c = ctl.recv() => match c {
                Some(AgentControl::Message(m)) => queued.push(m),
                Some(AgentControl::Pause) | Some(AgentControl::Resume) => {}
                Some(AgentControl::Cancel) | None => return Ok(None),
            }
        }
    }
}

impl AgentAdapter for ViorantAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        // Before anything else: an endpoint that may not receive the key never starts a session.
        let endpoint = check_endpoint(&self.endpoint, self.hosts).map_err(AdapterError::Other)?;
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let url = run_url(&endpoint);
        let host = host_of(endpoint.as_str());
        let http = http_client(self.hosts, None).map_err(|e| AdapterError::Other(e.to_string()))?;
        // The relay may be plain HTTP on a developer's machine; redirects stay off either way.
        let relay_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| AdapterError::Other(e.to_string()))?;
        let endpoint_str = endpoint.as_str().to_string();
        tokio::spawn(async move {
            let result: Result<(), String> = async {
                let mut prompt = Some(ctx.prompt.clone());
                let mut queued = Vec::new();
                // A gateway token for the hosted agent, fetched once per session when there is no run key.
                let mut hosted: Option<(String, String)> = None;
                loop {
                    let Some(task) = prompt.take() else {
                        match ctl_rx.recv().await {
                            Some(AgentControl::Message(m)) => prompt = Some(m),
                            Some(AgentControl::Cancel) | None => return Ok(()),
                            _ => {}
                        }
                        continue;
                    };
                    // Read per turn, so a key saved after the agent started is used.
                    let key = ctx
                        .secrets
                        .get(VIORANT_RUN_KEY)
                        .filter(|k| !k.trim().is_empty());
                    let done = match key {
                        Some(key) => {
                            ctx.logs.push(format!("viorant run {host}"));
                            let target = Target::Direct {
                                url: &url,
                                key: key.trim(),
                            };
                            run_task(&http, target, &task, &mut ctl_rx, &mut queued).await?
                        }
                        None => {
                            if hosted.is_none() {
                                let gateway = ctx.llm_gateway.as_ref().ok_or(NO_KEY)?;
                                let access = gateway.access().await.map_err(|e| {
                                    if e == crate::gateway::SIGN_IN {
                                        NO_KEY.to_string()
                                    } else {
                                        e
                                    }
                                })?;
                                let at = access.hosted_viorant_url().ok_or(NOT_OFFERED)?;
                                hosted = Some((at, access.token));
                            }
                            let (at, token) = hosted.as_ref().ok_or(NO_KEY)?;
                            ctx.logs.push(format!("viorant run {host} on Astra credit"));
                            let target = Target::Hosted {
                                url: at,
                                token,
                                endpoint: &endpoint_str,
                            };
                            run_task(&relay_http, target, &task, &mut ctl_rx, &mut queued).await?
                        }
                    };
                    let Some(text) = done else {
                        return Ok(());
                    };
                    if !text.is_empty() {
                        let _ = ev_tx.send(AgentEvent::Text(text));
                    }
                    let _ = ev_tx.send(AgentEvent::TurnDone);
                    if !queued.is_empty() {
                        prompt = Some(std::mem::take(&mut queued).join("\n\n"));
                    }
                }
            }
            .await;
            if let Err(e) = result {
                let _ = ev_tx.send(AgentEvent::Error(e));
            }
            let _ = ev_tx.send(AgentEvent::Exited);
        });
        Ok(AgentSession {
            control: ctl_tx,
            events: ev_rx,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reply_text_prefers_answer_fields() {
        assert_eq!(reply_text(r#"{"output":"done","text":"no"}"#), "done");
        assert_eq!(reply_text(r#"{"id":1,"result":"ok"}"#), "ok");
        assert_eq!(reply_text(r#""just a string""#), "just a string");
        assert_eq!(reply_text("plain words"), "plain words");
        assert_eq!(reply_text(r#"{"a":1}"#), "{\n  \"a\": 1\n}");
        // A non-string answer field falls through to the next, then to the whole document.
        assert_eq!(reply_text(r#"{"output":{"x":1},"message":"m"}"#), "m");
    }

    #[test]
    fn truncates_on_char_boundaries() {
        assert_eq!(truncate("  short ", 300), "short");
        assert_eq!(truncate("ééé", 2), "éé…");
    }

    #[test]
    fn host_only() {
        assert_eq!(
            host_of("https://a.agents.viorant.io/x?y=1"),
            "a.agents.viorant.io"
        );
        assert_eq!(host_of("not a url"), "endpoint");
    }

    #[test]
    fn endpoint_allowlist() {
        let ok = |e: &str| check_endpoint(e, ViorantHosts::Viorant).is_ok();
        assert!(ok("https://agent-1.agents.viorant.io"));
        assert!(ok("https://agent-1.agents.viorant.io/"));
        assert!(ok("https://AGENT-1.Agents.Viorant.IO"));
        assert!(ok("https://agent-1.agents.viorant.io:443"));
        assert!(ok("https://a.b.agents.viorant.io/base"));
        for bad in [
            "http://agent-1.agents.viorant.io",
            "https://agents.viorant.io",
            "https://.agents.viorant.io",
            "https://agent-1.agents.viorant.io.evil.com",
            "https://evilagents.viorant.io",
            "https://agent-1.agents.viorant.io.",
            "https://evil.com/agent-1.agents.viorant.io",
            "https://user:pw@agent-1.agents.viorant.io",
            "https://agent-1.agents.viorant.io@evil.com",
            "https://agent-1.agents.viorant.io:8443",
            "https://agent-1.agents.viorant.io/?x=1",
            "https://agent-1.agents.viorant.io/#x",
            "https://agent-1.agents.viorant.io/?",
            "https://agent-1.agents.viorant.io/#",
            "https://127.0.0.1",
            "http://127.0.0.1:8080",
            "ftp://agent-1.agents.viorant.io",
            "not a url",
            "",
        ] {
            assert!(!ok(bad), "{bad} should be refused");
        }
        // Loopback only when a test asks for it, and only loopback.
        let test = |e: &str| check_endpoint(e, ViorantHosts::AlsoLoopback).is_ok();
        assert!(test("http://127.0.0.1:8080"));
        assert!(test("http://[::1]:8080"));
        assert!(test("http://localhost:8080"));
        assert!(!test("http://10.0.0.1:8080"));
        assert!(!test("http://evil.com"));
    }

    #[test]
    fn run_url_keeps_base_path() {
        let u = |e: &str| run_url(&check_endpoint(e, ViorantHosts::Viorant).expect("ok"));
        assert_eq!(
            u("https://a.agents.viorant.io"),
            "https://a.agents.viorant.io/run"
        );
        assert_eq!(
            u("https://a.agents.viorant.io/v1/"),
            "https://a.agents.viorant.io/v1/run"
        );
    }
}
