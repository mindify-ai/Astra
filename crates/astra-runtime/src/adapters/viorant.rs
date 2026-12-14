//! Viorant adapter: one `POST {endpoint}/run` with `{"task": <prompt>}` per turn, authorized with the run key
//! kept on this runner node (secret `viorant_run_key`, issued by `vio run-key <agent id>`). The reply becomes
//! message text; when it is the run's event stream ([`run_events`]), its final output is the text and its tool
//! calls are log lines.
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
use crate::secrets::names::VIORANT_RUN_KEY;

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

/// Astra's own agents on Viorant: Astra Agent's, and the one the built-in row pointed at before Astra Agent
/// moved to Astra Cloud. Their run key is on Astra Cloud, never on a runner node.
const ASTRA_HOSTED: [&str; 2] = [
    "agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io",
    "agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io",
];

/// Whether a Viorant row points at one of Astra's own agents. A runner node has no key for those, so the row
/// runs as Astra Agent on Astra Cloud instead ([`super::resolve`]).
pub fn astra_hosted(endpoint: &str) -> bool {
    reqwest::Url::parse(endpoint.trim()).is_ok_and(|url| {
        url.scheme() == "https" && url.host_str().is_some_and(|h| ASTRA_HOSTED.contains(&h))
    })
}

/// `{endpoint}/run`, keeping any base path.
fn run_url(endpoint: &reqwest::Url) -> String {
    format!("{}/run", endpoint.as_str().trim_end_matches('/'))
}

/// The body of one `/run` call.
pub fn run_body(task: &str) -> Value {
    json!({ "task": task })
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
const TEXT_FIELDS: [&str; 7] = [
    "final_output",
    "output",
    "result",
    "response",
    "text",
    "message",
    "content",
];

/// The first string answer field of a JSON object.
fn answer_field(v: &Value) -> Option<String> {
    TEXT_FIELDS
        .iter()
        .find_map(|f| v[*f].as_str().map(str::to_string))
}

/// The text of a `/run` reply: the run's `outputs` (a string, or its first string answer field), else the
/// first string answer field of the body, else the JSON itself, else the raw body.
pub fn reply_text(body: &str) -> String {
    match serde_json::from_str::<Value>(body) {
        Ok(Value::String(s)) => s,
        Ok(v @ Value::Object(_)) => match &v["outputs"] {
            Value::String(s) => Some(s.clone()),
            o @ Value::Object(_) => answer_field(o),
            _ => None,
        }
        .or_else(|| answer_field(&v))
        .unwrap_or_else(|| serde_json::to_string_pretty(&v).unwrap_or_default()),
        Ok(v) => serde_json::to_string_pretty(&v).unwrap_or_default(),
        Err(_) => body.to_string(),
    }
}

/// What a `/run` reply says: the answer, and what the agent did on the way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub text: String,
    pub log: Vec<LogLine>,
}

/// What a run's event stream says when it has no final output.
pub const NO_ANSWER: &str = "The run ended without an answer.";

/// A tool as people read it: `server__tool` is `tool (server)`.
fn tool_label(name: &str) -> String {
    match name.split_once("__") {
        Some((server, tool)) if !server.is_empty() && !tool.is_empty() => {
            format!("{tool} ({server})")
        }
        _ => name.to_string(),
    }
}

/// The log line an event stands for, if any.
fn event_line(event: &Value) -> Option<LogLine> {
    let line = |verb: &str, target: String| {
        Some(LogLine {
            verb: verb.into(),
            target,
        })
    };
    let tool = || event["tool_name"].as_str().filter(|t| !t.is_empty());
    match event["kind"].as_str()? {
        "task.tool_call" => line("call", tool_label(tool()?)),
        "task.tool_result" if event["ok"] == Value::Bool(false) => {
            let label = tool_label(tool()?);
            line(
                "failed",
                match event["reason"].as_str().filter(|r| !r.is_empty()) {
                    Some(reason) => format!("{label}: {reason}"),
                    None => label,
                },
            )
        }
        "memory.loaded" => {
            let names: Vec<&str> = event["docs"]
                .as_array()?
                .iter()
                .filter_map(|d| d["name"].as_str().filter(|n| !n.is_empty()))
                .collect();
            if names.is_empty() {
                return None;
            }
            line("memory", names.join(", "))
        }
        _ => None,
    }
}

/// A reply that is a run's event stream: two or more JSON objects, each with a string `kind`, with only
/// whitespace (or nothing) between them. The text is the last non-blank `final_output` (else [`NO_ANSWER`]);
/// tool calls, failed tool results and loaded memory become log lines. `None` for any other body.
///
/// The clients read stored messages the same way (`packages/client/src/agentReply.ts`);
/// `fixtures/agent-reply-conformance.json` pins both.
pub fn run_events(body: &str) -> Option<Reply> {
    let mut events = Vec::new();
    for value in serde_json::Deserializer::from_str(body).into_iter::<Value>() {
        let value = value.ok()?;
        if !value.is_object() || !value["kind"].is_string() {
            return None;
        }
        events.push(value);
    }
    if events.len() < 2 {
        return None;
    }
    let text = events
        .iter()
        .rev()
        .find_map(|e| e["final_output"].as_str().filter(|t| !t.trim().is_empty()))
        .unwrap_or(NO_ANSWER)
        .to_string();
    Some(Reply {
        text,
        log: events.iter().filter_map(event_line).collect(),
    })
}

/// What a `/run` reply says: a run's event stream ([`run_events`]), or one document ([`reply_text`]).
pub fn reply(body: &str) -> Reply {
    run_events(body).unwrap_or_else(|| Reply {
        text: reply_text(body),
        log: Vec::new(),
    })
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

/// Sends a finished run's log lines and text as agent events.
pub(super) fn send_reply(events: &mpsc::UnboundedSender<AgentEvent>, reply: Reply) {
    for line in reply.log {
        let _ = events.send(AgentEvent::Log(line));
    }
    if !reply.text.is_empty() {
        let _ = events.send(AgentEvent::Text(reply.text));
    }
}

/// Runs one task. `Ok(Some(reply))` when it finished, `Ok(None)` when cancelled.
async fn run_task(
    http: &reqwest::Client,
    url: &str,
    key: &str,
    task: &str,
    ctl: &mut mpsc::UnboundedReceiver<AgentControl>,
    queued: &mut Vec<String>,
) -> Result<Option<Reply>, String> {
    let call = async {
        let resp = http
            .post(url)
            .bearer_auth(key)
            .json(&run_body(task))
            .send()
            .await
            .map_err(|e| format!("Viorant run failed: {}", e.without_url()))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("Viorant run failed: {}", e.without_url()))?;
        if !status.is_success() {
            let detail = truncate(&body, ERROR_BODY_CHARS).replace(key, "***");
            return Err(if detail.is_empty() {
                format!("Viorant run failed: HTTP {status}")
            } else {
                format!("Viorant run failed: HTTP {status}: {detail}")
            });
        }
        Ok(reply(&body))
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
        tokio::spawn(async move {
            let result: Result<(), String> = async {
                let mut prompt = Some(ctx.prompt.clone());
                let mut queued = Vec::new();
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
                        .filter(|k| !k.trim().is_empty())
                        .ok_or("No Viorant run key on this runner node")?;
                    ctx.logs.push(format!("viorant run {host}"));
                    let Some(reply) =
                        run_task(&http, &url, key.trim(), &task, &mut ctl_rx, &mut queued).await?
                    else {
                        return Ok(());
                    };
                    send_reply(&ev_tx, reply);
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
        // A run's `outputs` come first, as a string or an object with an answer field.
        assert_eq!(reply_text(r#"{"outputs":"done","status":"ok"}"#), "done");
        assert_eq!(
            reply_text(r#"{"run_id":"r1","outputs":{"result":"benchmarked"},"message":"m"}"#),
            "benchmarked"
        );
        // `outputs` with no answer field falls back to the body's own fields.
        assert_eq!(reply_text(r#"{"outputs":{"n":3},"message":"m"}"#), "m");
    }

    #[test]
    fn a_lone_run_event_gives_its_final_output() {
        assert_eq!(
            reply_text(r#"{"kind":"run.completed","final_output":"done","output":"no"}"#),
            "done"
        );
    }

    #[test]
    fn run_events_conformance_fixture() {
        let raw = include_str!("../../../../fixtures/agent-reply-conformance.json");
        let doc: Value = serde_json::from_str(raw).expect("json");
        let cases = doc["cases"].as_array().expect("cases");
        assert!(!cases.is_empty());
        for case in cases {
            let body = case["body"].as_str().expect("body");
            let got = run_events(body).map(|r| json!({"text": r.text, "log": r.log}));
            assert_eq!(
                got.unwrap_or(Value::Null),
                case["reply"],
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn reply_reads_a_stream_or_a_document() {
        let stream = "{\"kind\":\"task.tool_call\",\"tool_name\":\"s__t\"}\n\
                      {\"kind\":\"run.completed\",\"final_output\":\"done\"}";
        let r = reply(stream);
        assert_eq!(r.text, "done");
        assert_eq!(
            r.log,
            vec![LogLine {
                verb: "call".into(),
                target: "t (s)".into()
            }]
        );
        assert_eq!(
            reply(r#"{"outputs":"done"}"#),
            Reply {
                text: "done".into(),
                log: vec![]
            }
        );
    }

    #[test]
    fn run_body_is_the_task() {
        assert_eq!(run_body("go"), json!({"task": "go"}));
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
            u("https://a.agents.viorant.io/"),
            "https://a.agents.viorant.io/run"
        );
        assert_eq!(
            u("https://a.agents.viorant.io/base/"),
            "https://a.agents.viorant.io/base/run"
        );
    }
}
