//! Astra Agent on Astra Cloud: Mindify AI hosts Astra Agent, and the relay holds both its address
//! ([`ENDPOINT`], fixed in code) and Astra's own Viorant run key (`ASTRA_VIORANT_RUN_KEY`). Neither is in an
//! agent entity, a client or a runner node: a runner sends only the task. Astra Agent comes with Astra Member,
//! its free trial included; a relay that does not sell the membership lets everyone signed in use it.
//!
//! - `GET /v1/agent` (session): `200 {enabled: true}` when this person may run Astra Agent here. The runner's
//!   agent check uses it; it never starts a run.
//! - `POST /v1/agent/run` (session, `{task}`): one `POST {ENDPOINT}/run` with `{"task"}` and the relay's key.
//!   The reply body comes back as it was.
//!
//! The key goes to the fixed endpoint only, and redirects are never followed. Neither the key nor the endpoint
//! appears in a reply or a log.
//! Tasks and replies pass through and are never logged or stored. One person may have [`MAX_IN_FLIGHT`] runs
//! going and start [`RUNS_PER_MIN`] a minute, and `ASTRA_AGENT_DAILY_RUNS` caps all runs together in a UTC day.
//! Those counters live in this process, which is right only while the relay runs as one instance.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use serde_json::{Value, json};

use crate::AppState;
use crate::ratelimit::Limiter;

/// Where Astra Agent is hosted. Fixed: no setting, op or request can send the relay's key anywhere else.
pub const ENDPOINT: &str = "https://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io";
/// The longest task, in bytes.
pub const MAX_TASK_BYTES: usize = 256 * 1024;
/// Runs one person may have going at once.
pub const MAX_IN_FLIGHT: u32 = 2;
/// Runs one person may start a minute.
pub const RUNS_PER_MIN: u32 = 10;
/// How long one run may take. Cloud Run allows a request an hour.
pub const RUN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Longest slice of an upstream error body passed back.
const ERROR_BODY_CHARS: usize = 300;

/// Astra Agent settings, from the environment.
#[derive(Clone)]
pub struct AgentConfig {
    /// `ASTRA_VIORANT_RUN_KEY`: Astra's own run key, server-side only. Unset: Astra Agent is not offered here.
    pub run_key: Option<String>,
    /// [`ENDPOINT`]. Only tests point it elsewhere (a mock); nothing outside the code can.
    pub endpoint: String,
    /// `ASTRA_AGENT_DAILY_RUNS`: the most runs all people together may start in a UTC day. `None`: no cap.
    pub daily_runs: Option<u32>,
}

impl Default for AgentConfig {
    fn default() -> Self {
        AgentConfig {
            run_key: None,
            endpoint: ENDPOINT.into(),
            daily_runs: None,
        }
    }
}

impl std::fmt::Debug for AgentConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentConfig")
            .field("run_key", &self.run_key.as_ref().map(|_| "<redacted>"))
            .field("daily_runs", &self.daily_runs)
            .finish()
    }
}

impl AgentConfig {
    fn key(&self) -> Option<&str> {
        self.run_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    /// True when this relay runs Astra Agent: it has the run key.
    pub fn ready(&self) -> bool {
        self.key().is_some()
    }
}

/// `{endpoint}/run`, keeping any base path. Same rule as the runner's Viorant adapter.
pub fn run_url(endpoint: &str) -> String {
    format!("{}/run", endpoint.trim_end_matches('/'))
}

/// What the relay keeps between runs.
pub struct AgentRuns {
    /// No redirects (the key is in a header) and a whole-run timeout.
    http: reqwest::Client,
    running: Arc<Mutex<HashMap<String, u32>>>,
    limiter: Limiter,
    /// The UTC day and how many runs started on it.
    day: Mutex<(String, u32)>,
}

/// One person's run, counted while it lasts.
struct Running {
    running: Arc<Mutex<HashMap<String, u32>>>,
    person: String,
}

impl Drop for Running {
    fn drop(&mut self) {
        let Ok(mut m) = self.running.lock() else {
            return;
        };
        if let Some(n) = m.get_mut(&self.person) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                m.remove(&self.person);
            }
        }
    }
}

/// Why a run was not started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refused {
    RateLimited,
    TooMany,
    DailyLimit,
}

impl AgentRuns {
    pub fn new() -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(RUN_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(AgentRuns {
            http,
            running: Arc::new(Mutex::new(HashMap::new())),
            limiter: Limiter::new(RUNS_PER_MIN),
            day: Mutex::new((String::new(), 0)),
        })
    }

    fn admit(&self, person: &str, daily: Option<u32>) -> Result<Running, Refused> {
        if !self.limiter.check(person) {
            return Err(Refused::RateLimited);
        }
        let mut running = self.running.lock().map_err(|_| Refused::TooMany)?;
        let n = running.get(person).copied().unwrap_or(0);
        if n >= MAX_IN_FLIGHT {
            return Err(Refused::TooMany);
        }
        if let Some(cap) = daily {
            let today = Utc::now().format("%Y-%m-%d").to_string();
            let mut day = self.day.lock().map_err(|_| Refused::DailyLimit)?;
            if day.0 != today {
                *day = (today, 0);
            }
            if day.1 >= cap {
                return Err(Refused::DailyLimit);
            }
            day.1 += 1;
        }
        running.insert(person.to_string(), n + 1);
        Ok(Running {
            running: self.running.clone(),
            person: person.to_string(),
        })
    }
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

fn truncate(s: &str, max: usize) -> String {
    let s = s.trim();
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

/// The signed-in person when they may run Astra Agent here, or the answer to give.
async fn authorize(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, (StatusCode, &'static str)> {
    let Some(claims) = crate::auth::bearer_claims(state, headers) else {
        return Err((StatusCode::UNAUTHORIZED, "unauthorized"));
    };
    if !state.config.agent.ready() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "notConfigured"));
    }
    // Astra Member, its free trial included; everyone, where the relay does not sell the membership.
    match crate::remote::allowed(state, &claims.sub).await {
        Ok(true) => Ok(claims.sub),
        Ok(false) => Err((StatusCode::FORBIDDEN, "proRequired")),
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            Err((StatusCode::INTERNAL_SERVER_ERROR, "internal"))
        }
    }
}

/// `GET /v1/agent`: whether the signed-in person may run Astra Agent here.
pub async fn hosted(State(state): State<AppState>, headers: HeaderMap) -> Response {
    match authorize(&state, &headers).await {
        Ok(_) => Json(json!({"enabled": true})).into_response(),
        Err((status, code)) => error(status, code),
    }
}

/// `POST /v1/agent/run`: one Astra Agent run, with the relay's key.
pub async fn run(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let person = match authorize(&state, &headers).await {
        Ok(p) => p,
        Err((status, code)) => return error(status, code),
    };
    let cfg = &state.config.agent;
    let Some(key) = cfg.key() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    let Ok(req) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "badRequest");
    };
    let task = req["task"].as_str().unwrap_or_default();
    if task.trim().is_empty() || task.len() > MAX_TASK_BYTES {
        return error(StatusCode::BAD_REQUEST, "badRequest");
    }
    let _running = match state.agent.admit(&person, cfg.daily_runs) {
        Ok(r) => r,
        Err(Refused::RateLimited) => return error(StatusCode::TOO_MANY_REQUESTS, "rateLimited"),
        Err(Refused::TooMany) => return error(StatusCode::TOO_MANY_REQUESTS, "tooMany"),
        Err(Refused::DailyLimit) => return error(StatusCode::TOO_MANY_REQUESTS, "dailyLimit"),
    };
    let started = Instant::now();
    let sent = state
        .agent
        .http
        .post(run_url(&cfg.endpoint))
        .bearer_auth(key)
        .json(&json!({ "task": task }))
        .send()
        .await;
    let response = match sent {
        Ok(r) => r,
        Err(e) => {
            let timeout = e.is_timeout();
            tracing::warn!(timeout, error = %e.without_url(), "astra agent run failed");
            return if timeout {
                error(StatusCode::GATEWAY_TIMEOUT, "timeout")
            } else {
                error(StatusCode::BAD_GATEWAY, "unreachable")
            };
        }
    };
    let status = response.status();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .cloned()
        .unwrap_or_else(|| HeaderValue::from_static("application/json"));
    let reply = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            let timeout = e.is_timeout();
            tracing::warn!(timeout, error = %e.without_url(), "astra agent reply failed");
            return if timeout {
                error(StatusCode::GATEWAY_TIMEOUT, "timeout")
            } else {
                error(StatusCode::BAD_GATEWAY, "unreachable")
            };
        }
    };
    tracing::info!(
        status = status.as_u16(),
        ms = started.elapsed().as_millis() as u64,
        "astra agent run"
    );
    if !status.is_success() {
        let detail =
            truncate(&String::from_utf8_lossy(&reply), ERROR_BODY_CHARS).replace(key, "***");
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": "upstream", "status": status.as_u16(), "detail": detail})),
        )
            .into_response();
    }
    ([(header::CONTENT_TYPE, content_type)], reply).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_endpoint_is_fixed_and_https() {
        assert_eq!(AgentConfig::default().endpoint, ENDPOINT);
        let url = reqwest::Url::parse(ENDPOINT).expect("url");
        assert_eq!(url.scheme(), "https");
        assert!(
            url.host_str()
                .expect("host")
                .ends_with(".agents.viorant.io")
        );
        assert_eq!(
            run_url(ENDPOINT),
            "https://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io/run"
        );
    }

    #[test]
    fn run_url_matches_the_runner() {
        assert_eq!(
            run_url("https://a.agents.viorant.io"),
            "https://a.agents.viorant.io/run"
        );
        assert_eq!(
            run_url("https://a.agents.viorant.io/"),
            "https://a.agents.viorant.io/run"
        );
        assert_eq!(
            run_url("https://a.agents.viorant.io/b"),
            "https://a.agents.viorant.io/b/run"
        );
    }

    #[test]
    fn ready_needs_a_key() {
        let mut c = AgentConfig::default();
        assert!(!c.ready());
        c.run_key = Some("  ".into());
        assert!(!c.ready());
        c.run_key = Some("vio-key".into());
        assert!(c.ready());
        assert!(!format!("{c:?}").contains("vio-key"));
        assert!(!format!("{c:?}").contains("agents.viorant.io"));
    }

    #[test]
    fn admits_within_the_limits() {
        let runs = AgentRuns::new().expect("runs");
        let a = runs.admit("p-a", None).expect("first");
        let b = runs.admit("p-a", None).expect("second");
        assert_eq!(runs.admit("p-a", None).err(), Some(Refused::TooMany));
        drop(a);
        let _c = runs.admit("p-a", None).expect("after one ends");
        drop(b);
        // The daily cap counts every person's runs.
        let capped = AgentRuns::new().expect("runs");
        let _x = capped.admit("p-x", Some(2)).expect("1");
        let _y = capped.admit("p-y", Some(2)).expect("2");
        assert_eq!(
            capped.admit("p-z", Some(2)).err(),
            Some(Refused::DailyLimit)
        );
    }
}
