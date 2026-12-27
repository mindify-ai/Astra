//! PostHog AI Observability for the Claude gateway ([`crate::llm`]): one `$ai_generation` event per Messages
//! request, sent to PostHog's capture endpoint by hand, because there is no PostHog SDK for Rust.
//!
//! Config (env, both optional): `POSTHOG_PROJECT_TOKEN` (the public project token) and `POSTHOG_HOST`
//! (default `https://us.i.posthog.com`). Unset token: nothing is sent and the gateway runs as before.
//!
//! Privacy: the gateway's promise is that prompts and replies pass through and are never logged or stored, so
//! these events carry the model, token counts, latency and status, and never `$ai_input` or `$ai_output_choices`.
//! Sending is fire and forget on its own task with a short timeout: a reply never waits on PostHog, and PostHog
//! being down changes nothing for the caller.

use std::time::Duration;

use serde_json::{Value, json};

/// Where events go when `POSTHOG_HOST` is unset.
const DEFAULT_HOST: &str = "https://us.i.posthog.com";

/// One finished request to the provider.
pub struct Generation<'a> {
    /// The person the gateway token names: the same id the apps identify with.
    pub person: &'a str,
    /// Groups the events of one request.
    pub trace_id: &'a str,
    pub model: &'a str,
    pub stream: bool,
    /// Seconds from receiving the request to its reply being done.
    pub latency_secs: f64,
    /// The provider's HTTP status; `None` when it could not be reached.
    pub http_status: Option<u16>,
    /// Token counts, when the reply carried them.
    pub usage: Option<crate::llm::Usage>,
    /// The request failed, or the reply was cut off.
    pub is_error: bool,
}

/// A sender for `$ai_generation` events.
#[derive(Clone)]
pub struct AiObservability {
    http: reqwest::Client,
    url: String,
    token: String,
}

impl AiObservability {
    /// Reads the config from the environment. `None` (with a warning in debug builds) when there is no token.
    pub fn from_env() -> Option<Self> {
        let token = std::env::var("POSTHOG_PROJECT_TOKEN")
            .ok()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        let Some(token) = token else {
            if cfg!(debug_assertions) {
                tracing::warn!(
                    "POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured"
                );
            }
            return None;
        };
        let host = std::env::var("POSTHOG_HOST")
            .ok()
            .map(|h| h.trim().trim_end_matches('/').to_string())
            .filter(|h| !h.is_empty())
            .unwrap_or_else(|| DEFAULT_HOST.to_string());
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(AiObservability {
            http,
            url: format!("{host}/i/v0/e/"),
            token,
        })
    }

    /// The event body for `g`.
    fn body(&self, g: &Generation<'_>) -> Value {
        let mut props = json!({
            "distinct_id": g.person,
            "$ai_trace_id": g.trace_id,
            // One request is one trace; the gateway sees no conversation, so there is no session to name.
            "$ai_session_id": Value::Null,
            "$ai_span_name": "astra_credit_messages",
            "$ai_model": g.model,
            "$ai_provider": "anthropic",
            "$ai_stream": g.stream,
            "$ai_latency": g.latency_secs,
            "$ai_is_error": g.is_error,
        });
        if let Some(status) = g.http_status {
            props["$ai_http_status"] = json!(status);
        }
        if let Some(u) = &g.usage {
            props["$ai_input_tokens"] = json!(u.input);
            props["$ai_output_tokens"] = json!(u.output);
            props["$ai_cache_read_input_tokens"] = json!(u.cache_read);
            props["$ai_cache_creation_5m_input_tokens"] = json!(u.cache_write_5m);
            props["$ai_cache_creation_1h_input_tokens"] = json!(u.cache_write_1h);
            props["$ai_cache_creation_input_tokens"] = json!(u.cache_write_5m + u.cache_write_1h);
        }
        json!({"api_key": self.token, "event": "$ai_generation", "properties": props})
    }

    /// Sends `g` in the background. Never waits, never fails the caller.
    pub fn generation(&self, g: &Generation<'_>) {
        let body = self.body(g);
        let http = self.http.clone();
        let url = self.url.clone();
        tokio::spawn(async move {
            if let Err(e) = http.post(url).json(&body).send().await {
                tracing::debug!(error = %e.without_url(), "posthog: could not send an AI generation");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::Usage;

    #[test]
    fn a_generation_has_no_prompt_or_reply() {
        let ai = AiObservability {
            http: reqwest::Client::new(),
            url: "http://127.0.0.1:1/i/v0/e/".into(),
            token: "phc_test".into(),
        };
        let body = ai.body(&Generation {
            person: "person-1",
            trace_id: "trace-1",
            model: "claude-sonnet-5-5",
            stream: true,
            latency_secs: 1.5,
            http_status: Some(200),
            usage: Some(Usage {
                input: 10,
                output: 20,
                ..Usage::default()
            }),
            is_error: false,
        });
        let props = &body["properties"];
        assert_eq!(body["event"], "$ai_generation");
        assert_eq!(props["distinct_id"], "person-1");
        assert_eq!(props["$ai_input_tokens"], 10);
        assert_eq!(props["$ai_output_tokens"], 20);
        assert!(props["$ai_session_id"].is_null());
        assert!(props.get("$ai_input").is_none());
        assert!(props.get("$ai_output_choices").is_none());
    }
}
