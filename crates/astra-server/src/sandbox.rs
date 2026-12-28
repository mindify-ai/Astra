//! The cloud sandbox (Astra Member): a runner node the relay starts for one person, so a mission can run off
//! their computer. The relay still runs no agent itself: it asks Cloud Run to run one execution of a job whose
//! container is `astrad`, signed in as that person to one of their workspaces. The sandbox then syncs like any
//! runner node and shows under _Runs on_. It has no key of the person's: Astra Agent there runs on Astra credit
//! or Astra Cloud.
//!
//! - `GET /v1/sandbox` (session): what this person may use and what is running:
//!   `{enabled, allowed, minLevel, state, nodeId, workspaceId, startedAt, idleMinutes, dailyMinutes,
//!   usedMinutes, error}`. `state` is `off`, `starting` or `running`.
//! - `POST /v1/sandbox/start` (session, `{workspaceId}`): starts it (or answers with the one already going).
//! - `POST /v1/sandbox/stop` (session): stops it.
//!
//! Keeping it cheap: one sandbox a person, started only when asked for; it stops itself after
//! `ASTRA_SANDBOX_IDLE_MINS` with nothing working (`astrad --exit-when-idle-mins`); Cloud Run ends it at the
//! person's daily allowance or `ASTRA_SANDBOX_SESSION_MINS`, whichever is nearer, whatever the relay does
//! (the execution's own timeout); and nothing is billed while none runs. The session it is given lasts only
//! as long as that timeout.
//!
//! The registry and the day's usage live in this process (one relay instance; see `relay_max_instances`): a
//! relay restart forgets a running sandbox, which still ends by its idle timer and its timeout.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use astra_protocol::PlanLevel;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::ratelimit::Limiter;

/// How long a sandbox may take to connect before the start counts as failed.
pub const START_TIMEOUT: Duration = Duration::from_secs(4 * 60);
/// Starts one person may ask for in a minute.
pub const STARTS_PER_MIN: u32 = 6;
/// Added to the session the sandbox is given, past the execution's timeout.
const TOKEN_SLACK_SECS: i64 = 5 * 60;
/// The shortest run worth starting.
const MIN_RUN_SECS: u64 = 5 * 60;
/// Where the sandbox clones repositories (`astrad --clone-root`); `sandboxRepository` in `@astra/client`
/// puts a repository's path directly inside it.
pub const CLONE_ROOT: &str = "/workspace";

/// Cloud sandbox settings, from the environment.
#[derive(Debug, Clone)]
pub struct SandboxConfig {
    /// `ASTRA_SANDBOX_JOB`: the Cloud Run job to run, `projects/<p>/locations/<l>/jobs/<j>`. Unset: no cloud
    /// sandbox here.
    pub job: Option<String>,
    /// `ASTRA_SANDBOX_RELAY_URL`: the relay as the sandbox reaches it (`https://…`); else `ASTRA_PUBLIC_URL`.
    pub relay_url: Option<String>,
    /// `ASTRA_SANDBOX_MIN_LEVEL`: the lowest membership that includes the sandbox.
    pub min_level: PlanLevel,
    /// `ASTRA_SANDBOX_IDLE_MINS`: the sandbox stops itself after this long with nothing working.
    pub idle_mins: u32,
    /// `ASTRA_SANDBOX_SESSION_MINS`: the longest one run lasts.
    pub session_mins: u32,
    /// `ASTRA_SANDBOX_DAILY_MINS`: minutes a UTC day for Sync, Pro and Max (`60,180,720`).
    pub daily_mins: [u32; 3],
    /// `ASTRA_SANDBOX_TRIAL_DAILY_MINS`: minutes a day on the no-card trial; 0 leaves the trial out.
    pub trial_daily_mins: u32,
    /// Cloud Run's API. Only tests point it elsewhere.
    pub api_base: String,
    /// The metadata server that gives the relay's service account a token. Only tests point it elsewhere.
    pub metadata_base: String,
}

impl Default for SandboxConfig {
    fn default() -> Self {
        SandboxConfig {
            job: None,
            relay_url: None,
            min_level: PlanLevel::Sync,
            idle_mins: 15,
            session_mins: 240,
            daily_mins: [60, 180, 720],
            trial_daily_mins: 30,
            api_base: "https://run.googleapis.com".into(),
            metadata_base: "http://metadata.google.internal".into(),
        }
    }
}

fn rank(level: PlanLevel) -> usize {
    match level {
        PlanLevel::Sync => 0,
        PlanLevel::Pro => 1,
        PlanLevel::Max => 2,
    }
}

/// `projects/<p>/locations/<l>/jobs/<j>`, each part a plain name: it becomes part of a request path.
pub fn job_name_ok(job: &str) -> bool {
    let parts: Vec<&str> = job.split('/').collect();
    let plain = |s: &str| {
        !s.is_empty()
            && s.len() <= 63
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    matches!(parts.as_slice(), ["projects", p, "locations", l, "jobs", j] if plain(p) && plain(l) && plain(j))
}

/// `"60,180,720"` as minutes a day for Sync, Pro and Max; `None` unless it is three numbers that never go down.
pub fn parse_daily_mins(s: &str) -> Option<[u32; 3]> {
    let v: Vec<u32> = s
        .split(',')
        .map(|p| p.trim().parse().ok())
        .collect::<Option<_>>()?;
    match v.as_slice() {
        [a, b, c] if a <= b && b <= c => Some([*a, *b, *c]),
        _ => None,
    }
}

impl SandboxConfig {
    fn job(&self) -> Option<&str> {
        self.job
            .as_deref()
            .map(str::trim)
            .filter(|j| job_name_ok(j))
    }

    /// True when this relay can start a sandbox: it has the job. (It also needs its own address, which may
    /// come from `ASTRA_PUBLIC_URL`.)
    pub fn ready(&self) -> bool {
        self.job().is_some()
    }

    /// Minutes a day for a membership; `None` when it does not include the sandbox.
    pub fn allowance(&self, level: PlanLevel, trial: bool) -> Option<u32> {
        if trial {
            return (self.trial_daily_mins > 0).then_some(self.trial_daily_mins);
        }
        (rank(level) >= rank(self.min_level)).then(|| self.daily_mins[rank(level)])
    }
}

/// The sync address (`wss://…/v1/sync`) of a relay's base URL; `None` unless it is http(s).
pub fn sync_url(base: &str) -> Option<String> {
    let base = base.trim().trim_end_matches('/');
    let rest = base
        .strip_prefix("https://")
        .map(|r| format!("wss://{r}"))
        .or_else(|| base.strip_prefix("http://").map(|r| format!("ws://{r}")))?;
    Some(format!("{rest}/v1/sync"))
}

/// The runner node id of a person's sandbox: one a person, so it is the same node every time it starts.
pub fn node_id(person: &str) -> String {
    let safe: String = person
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .take(96)
        .collect();
    format!("n-sandbox-{safe}")
}

/// A sandbox the relay started.
struct Instance {
    /// Cloud Run's name for the execution, to cancel it.
    execution: String,
    node_id: String,
    workspace: String,
    started: Instant,
    started_at: String,
    /// It has connected at least once.
    seen: bool,
}

#[derive(Default)]
struct Registry {
    /// By person id.
    running: HashMap<String, Instance>,
    /// By person id: the UTC day and the seconds used on it by sandboxes that have ended.
    used: HashMap<String, (String, u64)>,
    /// By person id: why the last start did not work.
    failed: HashMap<String, &'static str>,
}

/// An access token for Cloud Run, kept until shortly before it runs out.
struct Token {
    value: String,
    until: Instant,
}

/// Sandboxes that are going, what each person has used today, and the client that talks to Cloud Run.
pub struct Sandboxes {
    http: reqwest::Client,
    registry: Mutex<Registry>,
    token: tokio::sync::Mutex<Option<Token>>,
    limiter: Limiter,
}

fn today() -> String {
    Utc::now().format("%Y-%m-%d").to_string()
}

impl Sandboxes {
    pub fn new() -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Sandboxes {
            http,
            registry: Mutex::new(Registry::default()),
            token: tokio::sync::Mutex::new(None),
            limiter: Limiter::new(STARTS_PER_MIN),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The relay's own Google access token, from the metadata server.
    async fn access_token(&self, cfg: &SandboxConfig) -> Result<String, String> {
        let mut cached = self.token.lock().await;
        if let Some(t) = cached.as_ref().filter(|t| t.until > Instant::now()) {
            return Ok(t.value.clone());
        }
        let url = format!(
            "{}/computeMetadata/v1/instance/service-accounts/default/token",
            cfg.metadata_base.trim_end_matches('/')
        );
        let res = self
            .http
            .get(url)
            .header("Metadata-Flavor", "Google")
            .send()
            .await
            .map_err(|e| format!("metadata server: {}", e.without_url()))?;
        if !res.status().is_success() {
            return Err(format!("metadata server answered {}", res.status()));
        }
        let v: Value = res.json().await.map_err(|e| e.to_string())?;
        let value = v["access_token"]
            .as_str()
            .filter(|t| !t.is_empty())
            .ok_or("metadata server gave no token")?
            .to_string();
        let ttl = v["expires_in"].as_u64().unwrap_or(300).saturating_sub(60);
        *cached = Some(Token {
            value: value.clone(),
            until: Instant::now() + Duration::from_secs(ttl),
        });
        Ok(value)
    }

    /// Runs one execution of the job with `env`, for at most `timeout_secs`; resolves with its name.
    async fn run_job(
        &self,
        cfg: &SandboxConfig,
        job: &str,
        env: &[(&str, String)],
        timeout_secs: u64,
    ) -> Result<String, String> {
        let token = self.access_token(cfg).await?;
        let env: Vec<Value> = env
            .iter()
            .map(|(name, value)| json!({"name": name, "value": value}))
            .collect();
        let res = self
            .http
            .post(format!(
                "{}/v2/{job}:run",
                cfg.api_base.trim_end_matches('/')
            ))
            .bearer_auth(token)
            .json(&json!({"overrides": {
                "taskCount": 1,
                "timeout": format!("{timeout_secs}s"),
                "containerOverrides": [{"env": env}],
            }}))
            .send()
            .await
            .map_err(|e| format!("Cloud Run: {}", e.without_url()))?;
        let status = res.status();
        let v: Value = res.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let why = v["error"]["message"].as_str().unwrap_or("no reason given");
            return Err(format!("Cloud Run answered {status}: {why}"));
        }
        v["metadata"]["name"]
            .as_str()
            .filter(|n| execution_name_ok(job, n))
            .map(str::to_string)
            .ok_or_else(|| "Cloud Run did not name the execution".to_string())
    }

    /// Cancels an execution. One that already ended is fine.
    async fn cancel(&self, cfg: &SandboxConfig, execution: &str) -> Result<(), String> {
        let token = self.access_token(cfg).await?;
        let res = self
            .http
            .post(format!(
                "{}/v2/{execution}:cancel",
                cfg.api_base.trim_end_matches('/')
            ))
            .bearer_auth(token)
            .json(&json!({}))
            .send()
            .await
            .map_err(|e| format!("Cloud Run: {}", e.without_url()))?;
        let status = res.status();
        if status.is_success()
            || status == StatusCode::NOT_FOUND
            || status == StatusCode::BAD_REQUEST
            || status == StatusCode::CONFLICT
        {
            return Ok(());
        }
        Err(format!("Cloud Run answered {status}"))
    }

    /// Seconds `person` has used today, a running sandbox included.
    fn used_secs(reg: &Registry, person: &str) -> u64 {
        let ended = reg
            .used
            .get(person)
            .filter(|(day, _)| *day == today())
            .map_or(0, |(_, s)| *s);
        ended
            + reg
                .running
                .get(person)
                .map_or(0, |i| i.started.elapsed().as_secs())
    }

    /// Forgets `person`'s sandbox, adding its time to the day's use.
    fn end(reg: &mut Registry, person: &str) -> Option<Instance> {
        let inst = reg.running.remove(person)?;
        let day = today();
        let spent = inst.started.elapsed().as_secs();
        let entry = reg
            .used
            .entry(person.to_string())
            .or_insert((day.clone(), 0));
        if entry.0 != day {
            *entry = (day, 0);
        }
        entry.1 += spent;
        Some(inst)
    }

    /// Where `person`'s sandbox stands, settling one that has gone away. `online` says whether a node is
    /// connected to a workspace now.
    fn settle(&self, person: &str, online: impl Fn(&str, &str) -> bool) -> (&'static str, Value) {
        let mut reg = self.lock();
        let Some(inst) = reg.running.get_mut(person) else {
            return ("off", Value::Null);
        };
        let detail = json!({"workspaceId": inst.workspace, "startedAt": inst.started_at});
        if online(&inst.workspace, &inst.node_id) {
            inst.seen = true;
            return ("running", detail);
        }
        if !inst.seen && inst.started.elapsed() < START_TIMEOUT {
            return ("starting", detail);
        }
        // It stopped by itself (idle, or its time was up), or it never came up.
        let seen = inst.seen;
        Self::end(&mut reg, person);
        if !seen {
            reg.failed.insert(person.to_string(), "startFailed");
        }
        ("off", Value::Null)
    }
}

/// True when `name` is an execution of `job`, as Cloud Run names them.
fn execution_name_ok(job: &str, name: &str) -> bool {
    let Some((prefix, exec)) = name.rsplit_once("/executions/") else {
        return false;
    };
    let Some((location, _)) = job.rsplit_once("/jobs/") else {
        return false;
    };
    // `projects/p/locations/l/executions/e` or `projects/p/locations/l/jobs/j/executions/e`.
    (prefix == job || prefix == location)
        && !exec.is_empty()
        && exec
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

/// Minutes a day `person` may use, or `None` when their plan does not include the sandbox. Where the relay does
/// not sell the membership, everyone signed in gets the largest allowance.
async fn allowance(state: &AppState, person: &str) -> Result<Option<u32>, String> {
    let cfg = &state.config.sandbox;
    if !state.config.stripe.checkout_ready() {
        return Ok(Some(cfg.daily_mins[2]));
    }
    Ok(crate::billing::membership(state, person)
        .await?
        .and_then(|m| cfg.allowance(m.level, m.trial)))
}

fn status_json(
    state: &AppState,
    person: &str,
    allowed: Option<u32>,
    sandbox: (&'static str, Value),
) -> Value {
    let cfg = &state.config.sandbox;
    let (used, failed) = {
        let reg = state.sandboxes.lock();
        (
            Sandboxes::used_secs(&reg, person),
            reg.failed.get(person).copied(),
        )
    };
    let (name, detail) = sandbox;
    json!({
        "enabled": true,
        "allowed": allowed.is_some(),
        "minLevel": cfg.min_level,
        "state": name,
        "nodeId": node_id(person),
        "workspaceId": detail["workspaceId"],
        "startedAt": detail["startedAt"],
        "idleMinutes": cfg.idle_mins,
        "dailyMinutes": allowed.unwrap_or(0),
        "usedMinutes": used.div_ceil(60),
        "error": if name == "off" { failed } else { None },
    })
}

fn online(state: &AppState) -> impl Fn(&str, &str) -> bool + '_ {
    |workspace, node| state.hub.online_nodes(workspace).iter().any(|n| n == node)
}

/// `GET /v1/sandbox`: what the signed-in person may use, and what is running.
pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(claims) = crate::auth::bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !state.config.sandbox.ready() {
        return Json(json!({"enabled": false})).into_response();
    }
    let allowed = match allowance(&state, &claims.sub).await {
        Ok(a) => a,
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    let sandbox = state.sandboxes.settle(&claims.sub, online(&state));
    Json(status_json(&state, &claims.sub, allowed, sandbox)).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub workspace_id: String,
}

/// `POST /v1/sandbox/start`: starts the person's sandbox in one of their workspaces.
pub async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StartRequest>,
) -> Response {
    let Some(claims) = crate::auth::bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let person = claims.sub;
    let cfg = &state.config.sandbox;
    let Some(job) = cfg.job() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    let relay = cfg
        .relay_url
        .as_deref()
        .or(state.config.public_url.as_deref())
        .and_then(sync_url);
    let Some(relay) = relay else {
        tracing::error!("cloud sandbox: set ASTRA_PUBLIC_URL or ASTRA_SANDBOX_RELAY_URL");
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    let allowed = match allowance(&state, &person).await {
        Ok(Some(mins)) => mins,
        Ok(None) => return error(StatusCode::FORBIDDEN, "proRequired"),
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    match state.directory.role(&req.workspace_id, &person).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::FORBIDDEN, "notAMember"),
        Err(e) => {
            tracing::error!(error = %e, "directory lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    }
    // The one already going answers, when it is in this workspace; one elsewhere must be stopped first.
    let current = state.sandboxes.settle(&person, online(&state));
    if current.0 != "off" {
        if current.1["workspaceId"] != json!(req.workspace_id) {
            return error(StatusCode::CONFLICT, "elsewhere");
        }
        return Json(status_json(&state, &person, Some(allowed), current)).into_response();
    }
    // A relay that restarted has forgotten a sandbox that is still up: take it back instead of starting another.
    let node = node_id(&person);
    if online(&state)(&req.workspace_id, &node) {
        state.sandboxes.lock().running.insert(
            person.clone(),
            Instance {
                execution: String::new(),
                node_id: node,
                workspace: req.workspace_id.clone(),
                started: Instant::now(),
                started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                seen: true,
            },
        );
        let current = state.sandboxes.settle(&person, online(&state));
        return Json(status_json(&state, &person, Some(allowed), current)).into_response();
    }
    if !state.sandboxes.limiter.check(&person) {
        return error(StatusCode::TOO_MANY_REQUESTS, "rateLimited");
    }
    let used = Sandboxes::used_secs(&state.sandboxes.lock(), &person);
    let left = (u64::from(allowed) * 60).saturating_sub(used);
    if left < MIN_RUN_SECS {
        return error(StatusCode::TOO_MANY_REQUESTS, "dailyLimit");
    }
    let timeout = left.min(u64::from(cfg.session_mins.max(5)) * 60);
    let token = match state.jwt.issue_for(
        &person,
        &req.workspace_id,
        i64::try_from(timeout).unwrap_or(i64::MAX / 2) + TOKEN_SLACK_SECS,
    ) {
        Ok((t, _)) => t,
        Err(e) => {
            tracing::error!(error = %e, "could not sign the sandbox's session");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    // Held in the registry before Cloud Run is asked, so two starts at once make one sandbox.
    {
        let mut reg = state.sandboxes.lock();
        if reg.running.contains_key(&person) {
            drop(reg);
            let current = state.sandboxes.settle(&person, online(&state));
            return Json(status_json(&state, &person, Some(allowed), current)).into_response();
        }
        reg.failed.remove(&person);
        reg.running.insert(
            person.clone(),
            Instance {
                execution: String::new(),
                node_id: node.clone(),
                workspace: req.workspace_id.clone(),
                started: Instant::now(),
                started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                seen: false,
            },
        );
    }
    let env = [
        ("ASTRA_RELAY_URL", relay),
        ("ASTRA_TOKEN", token),
        ("ASTRA_WORKSPACE", req.workspace_id.clone()),
        ("ASTRA_NODE_ID", node),
        ("ASTRA_ME", person.clone()),
        ("ASTRA_NODE_NAME", "Astra Cloud sandbox".to_string()),
        (
            "ASTRA_EXIT_WHEN_IDLE_MINS",
            cfg.idle_mins.max(1).to_string(),
        ),
        ("ASTRA_CLONE_ROOT", CLONE_ROOT.to_string()),
    ];
    match state.sandboxes.run_job(cfg, job, &env, timeout).await {
        Ok(execution) => {
            tracing::info!(timeout_secs = timeout, "cloud sandbox started");
            if let Some(inst) = state.sandboxes.lock().running.get_mut(&person) {
                inst.execution = execution;
            }
        }
        Err(e) => {
            tracing::error!(error = %e, "cloud sandbox did not start");
            let mut reg = state.sandboxes.lock();
            reg.running.remove(&person);
            reg.failed.insert(person.clone(), "startFailed");
            return error(StatusCode::BAD_GATEWAY, "unavailable");
        }
    }
    let current = state.sandboxes.settle(&person, online(&state));
    Json(status_json(&state, &person, Some(allowed), current)).into_response()
}

/// `POST /v1/sandbox/stop`: stops the person's sandbox. Its disk goes with it.
pub async fn stop(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(claims) = crate::auth::bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let person = claims.sub;
    let cfg = &state.config.sandbox;
    if !cfg.ready() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    let execution = state
        .sandboxes
        .lock()
        .running
        .get(&person)
        .map(|i| i.execution.clone());
    if let Some(execution) = execution.filter(|e| !e.is_empty())
        && let Err(e) = state.sandboxes.cancel(cfg, &execution).await
    {
        // Still counted as running, so the person can try again and its time keeps adding up.
        tracing::error!(error = %e, "cloud sandbox did not stop");
        return error(StatusCode::BAD_GATEWAY, "unavailable");
    }
    {
        let mut reg = state.sandboxes.lock();
        Sandboxes::end(&mut reg, &person);
        reg.failed.remove(&person);
    }
    let allowed = allowance(&state, &person).await.unwrap_or(None);
    Json(status_json(&state, &person, allowed, ("off", Value::Null))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_names_are_plain() {
        assert!(job_name_ok(
            "projects/astra-prod/locations/us-central1/jobs/astra-sandbox"
        ));
        for bad in [
            "",
            "astra-sandbox",
            "projects/p/locations/l/jobs/",
            "projects/p/locations/l/jobs/j/executions/e",
            "projects/p/locations/l/jobs/j:run",
            "projects/p/locations/../jobs/j",
            "projects/P/locations/l/jobs/j",
        ] {
            assert!(!job_name_ok(bad), "{bad}");
        }
    }

    #[test]
    fn executions_belong_to_the_job() {
        let job = "projects/p/locations/l/jobs/j";
        assert!(execution_name_ok(
            job,
            "projects/p/locations/l/jobs/j/executions/j-abc12"
        ));
        assert!(!execution_name_ok(
            job,
            "projects/p/locations/l/jobs/other/executions/x"
        ));
        assert!(!execution_name_ok(
            job,
            "projects/q/locations/l/jobs/j/executions/x"
        ));
        assert!(!execution_name_ok(
            job,
            "projects/p/locations/l/jobs/j/executions/x:cancel"
        ));
        assert!(!execution_name_ok(job, "projects/p/locations/l/jobs/j"));
    }

    #[test]
    fn allowances_follow_the_plan() {
        let cfg = SandboxConfig::default();
        assert_eq!(cfg.allowance(PlanLevel::Sync, false), Some(60));
        assert_eq!(cfg.allowance(PlanLevel::Pro, false), Some(180));
        assert_eq!(cfg.allowance(PlanLevel::Max, false), Some(720));
        assert_eq!(cfg.allowance(PlanLevel::Sync, true), Some(30));
        let pro_up = SandboxConfig {
            min_level: PlanLevel::Pro,
            trial_daily_mins: 0,
            ..SandboxConfig::default()
        };
        assert_eq!(pro_up.allowance(PlanLevel::Sync, false), None);
        assert_eq!(pro_up.allowance(PlanLevel::Pro, false), Some(180));
        assert_eq!(pro_up.allowance(PlanLevel::Max, true), None);
    }

    #[test]
    fn daily_minutes_are_three_numbers_that_never_go_down() {
        assert_eq!(parse_daily_mins("60, 180,720"), Some([60, 180, 720]));
        assert_eq!(parse_daily_mins("0,0,0"), Some([0, 0, 0]));
        assert_eq!(parse_daily_mins("60,180"), None);
        assert_eq!(parse_daily_mins("180,60,720"), None);
        assert_eq!(parse_daily_mins("a,b,c"), None);
    }

    #[test]
    fn the_sandbox_dials_the_sync_address() {
        assert_eq!(
            sync_url("https://goastra.cloud.run/").as_deref(),
            Some("wss://goastra.cloud.run/v1/sync")
        );
        assert_eq!(
            sync_url("http://127.0.0.1:8080").as_deref(),
            Some("ws://127.0.0.1:8080/v1/sync")
        );
        assert_eq!(sync_url("goastra.cloud.run"), None);
    }

    #[test]
    fn one_node_a_person() {
        assert_eq!(node_id("p-dev-mark"), "n-sandbox-p-dev-mark");
        assert_eq!(node_id("user/1 2"), "n-sandbox-user-1-2");
    }

    #[test]
    fn a_sandbox_that_never_connects_is_starting_then_failed() {
        let s = Sandboxes::new().expect("sandboxes");
        let inst = |started: Instant| Instance {
            execution: "e".into(),
            node_id: "n-sandbox-p".into(),
            workspace: "ws".into(),
            started,
            started_at: "2026-01-01T00:00:00Z".into(),
            seen: false,
        };
        assert_eq!(s.settle("p", |_, _| false).0, "off");
        s.lock().running.insert("p".into(), inst(Instant::now()));
        assert_eq!(s.settle("p", |_, _| false).0, "starting");
        assert_eq!(
            s.settle("p", |w, n| w == "ws" && n == "n-sandbox-p").0,
            "running"
        );
        // Once it has been seen, going offline means it stopped: its time is counted.
        assert_eq!(s.settle("p", |_, _| false).0, "off");
        assert!(!s.lock().failed.contains_key("p"));
        assert!(s.lock().used.contains_key("p"));
        if let Some(long_ago) = Instant::now().checked_sub(START_TIMEOUT + Duration::from_secs(1)) {
            s.lock().running.insert("q".into(), inst(long_ago));
            assert_eq!(s.settle("q", |_, _| false).0, "off");
            assert_eq!(s.lock().failed.get("q").copied(), Some("startFailed"));
            assert!(Sandboxes::used_secs(&s.lock(), "q") >= START_TIMEOUT.as_secs());
        }
    }
}
