//! Viorant adapter: one `POST {endpoint}/run` with `{"task": <prompt>}` per turn, authorized with the run key
//! kept on this runner node (secret `viorant_run_key`). The reply becomes message text.
//!
//! The run key is read per turn and only ever goes into the `Authorization` header: never into an op, a log
//! line or an error.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::*;
use crate::secrets::names::VIORANT_RUN_KEY;

/// Talks to an agent hosted on Viorant.
pub struct ViorantAdapter {
    /// The agent's base URL (`https://agent-<id>.agents.viorant.io`).
    pub endpoint: String,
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

/// Runs one task. `Ok(Some(text))` when it finished, `Ok(None)` when cancelled.
async fn run_task(
    http: &reqwest::Client,
    url: &str,
    key: &str,
    task: &str,
    ctl: &mut mpsc::UnboundedReceiver<AgentControl>,
    queued: &mut Vec<String>,
) -> Result<Option<String>, String> {
    let call = async {
        let resp = http
            .post(url)
            .bearer_auth(key)
            .json(&json!({ "task": task }))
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
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let base = self.endpoint.trim_end_matches('/').to_string();
        let url = format!("{base}/run");
        let host = host_of(&base);
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| AdapterError::Other(e.to_string()))?;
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
                    let Some(text) =
                        run_task(&http, &url, key.trim(), &task, &mut ctl_rx, &mut queued).await?
                    else {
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
}
