//! Astra credit and the Claude gateway: what lets the built-in agent work before anyone has an API key.
//!
//! - Every Astra account gets a one-time grant (`ASTRA_CREDIT_GRANT_USD`, US$5 by default), which is also what the
//!   7-day trial spends, and an Astra Member gets an allowance each calendar month that depends on the membership
//!   (`ASTRA_CREDIT_MEMBER_MONTHLY_USD` for Sync, `ASTRA_CREDIT_PRO_MONTHLY_USD`, `ASTRA_CREDIT_MAX_MONTHLY_USD`),
//!   spent first and not carried over.
//! - `POST /v1/agents/viorant/run` runs one task on Astra's own agent hosted on Viorant (`ASTRA_VIORANT_ENDPOINT`,
//!   paid with Astra's run key `ASTRA_VIORANT_RUN_KEY`) for a flat price per run (`ASTRA_VIORANT_RUN_USD`) from
//!   the same balance, so members use the hosted Astra agent without a run key of their own.
//! - `GET /v1/credit` reads the signed-in person's balance; `GET /v1/credit/offer` says, to anyone, whether this
//!   relay offers credit at all.
//! - `POST /v1/llm/token` trades a session for a token that only the gateway accepts ([`TOKEN_AUDIENCE`]), for a
//!   day. That token is the only credential an agent process holds: it can spend that person's balance and do
//!   nothing else, so a session token never reaches an agent.
//! - `POST /v1/llm/anthropic/v1/messages` forwards one Messages request to Anthropic with the relay's own key
//!   (`ASTRA_ANTHROPIC_API_KEY`) and charges the person what Anthropic charges for it, from the token counts in
//!   the reply ([`cost_micros`]). It speaks Anthropic's wire format, errors included, so an agent harness points
//!   its base URL here and needs nothing else.
//!
//! What keeps the meter honest: only the models in [`MODELS`]; only the request fields in [`ALLOWED_FIELDS`], so
//! nothing that is priced another way (a faster mode, another region, tools that run on Anthropic's side) gets
//! through; `max_tokens` cut to what the balance can pay for; and money set aside while a request runs
//! ([`InFlight`]), so parallel requests can't each spend the same balance. That last part lives in this process,
//! which is right only while the relay runs as one instance.
//!
//! Prompts and replies pass through and are never logged or stored. A person's own provider keys never come here:
//! an agent that has one talks to Anthropic directly.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_protocol::PlanLevel;
use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Datelike, TimeZone, Utc};
use futures::StreamExt;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::ratelimit::Limiter;

/// The audience of a gateway token.
pub const TOKEN_AUDIENCE: &str = "astra-llm";
/// How long a gateway token lasts.
pub const TOKEN_TTL_SECS: i64 = 86_400;
/// The largest request the gateway reads. A million tokens of text is about 4 MB.
pub const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
/// The most output one request may ask for, whatever the balance.
pub const MAX_OUTPUT_TOKENS: i64 = 32_000;
/// A request is refused when the balance can't pay for its prompt and at least this much output.
pub const MIN_OUTPUT_TOKENS: i64 = 1_024;
/// Requests one person may have running at once.
pub const MAX_IN_FLIGHT: u32 = 8;
/// Requests one person may start per minute.
pub const REQUESTS_PER_MIN: u32 = 120;
/// The one-time grant when `ASTRA_CREDIT_GRANT_USD` is unset.
pub const DEFAULT_GRANT_USD: f64 = 5.0;
/// A Sync member's monthly allowance when `ASTRA_CREDIT_MEMBER_MONTHLY_USD` is unset.
pub const DEFAULT_MEMBER_MONTHLY_USD: f64 = 5.0;
/// A Pro member's monthly allowance when `ASTRA_CREDIT_PRO_MONTHLY_USD` is unset.
pub const DEFAULT_PRO_MONTHLY_USD: f64 = 15.0;
/// A Max member's monthly allowance when `ASTRA_CREDIT_MAX_MONTHLY_USD` is unset.
pub const DEFAULT_MAX_MONTHLY_USD: f64 = 90.0;
/// What one run of the Viorant-hosted Astra agent costs when `ASTRA_VIORANT_RUN_USD` is unset.
pub const DEFAULT_VIORANT_RUN_USD: f64 = 0.05;
/// The longest task sent to the hosted agent.
pub const MAX_TASK_BYTES: usize = 1024 * 1024;
/// How long one hosted run may take.
pub const VIORANT_RUN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Sent upstream when the caller names no `anthropic-version`.
pub const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";
/// How long an upstream response may go without a byte before it is given up.
pub const UPSTREAM_IDLE: Duration = Duration::from_secs(600);
/// After shutdown begins, how long a streaming reply may still run before it is cut and charged.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(6);
/// The prompt is taken to be one token for every this many bytes of request, until the reply says.
const BYTES_PER_TOKEN: i64 = 3;

/// US dollars as micro-USD, never negative.
pub fn usd_to_micros(usd: f64) -> i64 {
    if usd.is_finite() && usd > 0.0 {
        (usd * 1e6).round() as i64
    } else {
        0
    }
}

/// Credit settings, from the environment.
#[derive(Clone)]
pub struct LlmConfig {
    /// `ASTRA_ANTHROPIC_API_KEY`: Astra's own key, server-side only. Unset: credit is off, and `/v1/credit` and
    /// `/v1/llm/*` answer `notConfigured`.
    pub api_key: Option<String>,
    /// `https://api.anthropic.com` (override: `ASTRA_ANTHROPIC_API_BASE`).
    pub api_base: String,
    /// `ASTRA_CREDIT_GRANT_USD`, in micro-USD: what a new account gets, once.
    pub grant_micros: i64,
    /// `ASTRA_CREDIT_MEMBER_MONTHLY_USD`, in micro-USD: what a Sync member gets each calendar month (UTC).
    pub member_monthly_micros: i64,
    /// `ASTRA_CREDIT_PRO_MONTHLY_USD`, in micro-USD: what a Pro member gets each calendar month.
    pub pro_monthly_micros: i64,
    /// `ASTRA_CREDIT_MAX_MONTHLY_USD`, in micro-USD: what a Max member gets each calendar month.
    pub max_monthly_micros: i64,
    /// `ASTRA_VIORANT_ENDPOINT`: Astra's own agent on Viorant (`https://<name>.agents.viorant.io`). Unset: the
    /// hosted agent is off.
    pub viorant_endpoint: Option<String>,
    /// `ASTRA_VIORANT_RUN_KEY`: Astra's run key for it, server-side only. Never a person's.
    pub viorant_run_key: Option<String>,
    /// `ASTRA_VIORANT_RUN_USD`, in micro-USD: what one hosted run costs.
    pub viorant_run_micros: i64,
    /// Also accept a plain-HTTP loopback endpoint, for tests against a mock server. Set in code only; no
    /// environment variable selects it.
    pub viorant_loopback: bool,
    /// `ASTRA_CREDIT_DAILY_BUDGET_USD`, in micro-USD: the most all one-time grants together may spend in a UTC
    /// day. Past it, requests that would draw on a grant are refused until the next day. `None`: no limit.
    pub daily_budget_micros: Option<i64>,
}

impl Default for LlmConfig {
    fn default() -> Self {
        LlmConfig {
            api_key: None,
            api_base: "https://api.anthropic.com".into(),
            grant_micros: usd_to_micros(DEFAULT_GRANT_USD),
            member_monthly_micros: usd_to_micros(DEFAULT_MEMBER_MONTHLY_USD),
            pro_monthly_micros: usd_to_micros(DEFAULT_PRO_MONTHLY_USD),
            max_monthly_micros: usd_to_micros(DEFAULT_MAX_MONTHLY_USD),
            viorant_endpoint: None,
            viorant_run_key: None,
            viorant_run_micros: usd_to_micros(DEFAULT_VIORANT_RUN_USD),
            viorant_loopback: false,
            daily_budget_micros: None,
        }
    }
}

impl std::fmt::Debug for LlmConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LlmConfig")
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("api_base", &self.api_base)
            .field("grant_micros", &self.grant_micros)
            .field("member_monthly_micros", &self.member_monthly_micros)
            .field("pro_monthly_micros", &self.pro_monthly_micros)
            .field("max_monthly_micros", &self.max_monthly_micros)
            .field("viorant_endpoint", &self.viorant_endpoint)
            .field(
                "viorant_run_key",
                &self.viorant_run_key.as_ref().map(|_| "<redacted>"),
            )
            .field("viorant_run_micros", &self.viorant_run_micros)
            .field("daily_budget_micros", &self.daily_budget_micros)
            .finish()
    }
}

impl LlmConfig {
    fn key(&self) -> Option<&str> {
        self.api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
    /// True when this relay offers credit (it has a key to pay with).
    pub fn ready(&self) -> bool {
        self.key().is_some()
    }
    /// What a member at `level` gets each month.
    pub fn monthly_for(&self, level: PlanLevel) -> i64 {
        match level {
            PlanLevel::Sync => self.member_monthly_micros,
            PlanLevel::Pro => self.pro_monthly_micros,
            PlanLevel::Max => self.max_monthly_micros,
        }
    }
    /// Astra's hosted Viorant agent and its run key, when both are set and the endpoint may receive the key.
    pub fn viorant(&self) -> Option<(reqwest::Url, &str)> {
        let key = self
            .viorant_run_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let endpoint = self.viorant_endpoint.as_deref()?;
        let url = hosted_endpoint(endpoint).or_else(|| {
            let url = reqwest::Url::parse(endpoint.trim()).ok()?;
            let loopback = url.scheme() == "http"
                && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
            (self.viorant_loopback && loopback).then_some(url)
        })?;
        Some((url, key))
    }
    /// True when this relay hosts the Astra agent on Viorant.
    pub fn viorant_ready(&self) -> bool {
        self.viorant().is_some()
    }
}

/// The hosted endpoint as a URL if Astra's run key may go there: `https`, a host under `agents.viorant.io`, the
/// default port, no user info, query or fragment (the runner nodes' own rule, `check_endpoint`).
fn hosted_endpoint(endpoint: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(endpoint.trim()).ok()?;
    let host = url.host_str()?;
    let name = host.strip_suffix("agents.viorant.io")?.strip_suffix('.')?;
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && !name.is_empty()
        && !name.ends_with('.'))
    .then_some(url)
}

/// The same endpoint, written either way: lowercase host, no trailing slash.
pub fn same_endpoint(a: &str, b: &reqwest::Url) -> bool {
    reqwest::Url::parse(a.trim())
        .is_ok_and(|a| a.as_str().trim_end_matches('/') == b.as_str().trim_end_matches('/'))
}

// ---------------------------------------------------------------------------------------------- prices

/// What one token costs, in nano-USD (a US dollar per million tokens is 1000).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Price {
    pub input: i64,
    pub cache_write_5m: i64,
    pub cache_write_1h: i64,
    pub cache_read: i64,
    pub output: i64,
}

/// A model the credit covers, at Anthropic's list price.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Model {
    pub id: &'static str,
    pub name: &'static str,
    pub price: Price,
    /// A second price list for a request whose whole prompt (cache reads and writes included) is longer than
    /// this many tokens.
    pub long_prompt: Option<(i64, Price)>,
}

impl Model {
    /// The price list for a request with this many prompt tokens.
    pub fn price_for(&self, prompt_tokens: i64) -> &Price {
        match &self.long_prompt {
            Some((over, price)) if prompt_tokens > *over => price,
            _ => &self.price,
        }
    }
}

/// The models the credit covers. The first is the default. Prices are Anthropic's published list prices; when
/// they change, change them here (`docs/PROTOCOL.md` lists the same table).
pub const MODELS: [Model; 3] = [
    Model {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        price: Price {
            input: 2_000,
            cache_write_5m: 2_500,
            cache_write_1h: 4_000,
            cache_read: 100,
            output: 10_000,
        },
        long_prompt: None,
    },
    Model {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        price: Price {
            input: 4_000,
            cache_write_5m: 5_000,
            cache_write_1h: 8_000,
            cache_read: 200,
            output: 20_000,
        },
        long_prompt: None,
    },
    Model {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        price: Price {
            input: 100,
            cache_write_5m: 125,
            cache_write_1h: 200,
            cache_read: 10,
            output: 500,
        },
        long_prompt: Some((
            100_000,
            Price {
                input: 500,
                cache_write_5m: 625,
                cache_write_1h: 1_000,
                cache_read: 50,
                output: 2_500,
            },
        )),
    },
];

/// The model with this id, if the credit covers it.
pub fn model(id: &str) -> Option<&'static Model> {
    MODELS.iter().find(|m| m.id == id)
}

/// Token counts of one request, as the provider reports them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Usage {
    /// Prompt tokens that were neither read from nor written to the cache.
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write_5m: i64,
    pub cache_write_1h: i64,
}

fn count(v: &Value) -> Option<i64> {
    v.as_i64().map(|n| n.max(0))
}

impl Usage {
    /// Takes the counts a `usage` object carries and keeps the rest. A streamed reply reports its prompt first
    /// and its output, cumulatively, later.
    pub fn merge(&mut self, usage: &Value) {
        if let Some(n) = count(&usage["input_tokens"]) {
            self.input = n;
        }
        if let Some(n) = count(&usage["output_tokens"]) {
            self.output = n;
        }
        if let Some(n) = count(&usage["cache_read_input_tokens"]) {
            self.cache_read = n;
        }
        let total = count(&usage["cache_creation_input_tokens"]);
        let split = &usage["cache_creation"];
        if split.is_object() {
            let short = count(&split["ephemeral_5m_input_tokens"]).unwrap_or(0);
            self.cache_write_1h = count(&split["ephemeral_1h_input_tokens"]).unwrap_or(0);
            // Anything the split doesn't account for is priced as a five-minute write, the default kind.
            self.cache_write_5m = short.max(total.unwrap_or(0) - self.cache_write_1h);
        } else if let Some(total) = total {
            self.cache_write_5m = (total - self.cache_write_1h).max(0);
        }
    }

    /// The whole prompt: what decides a model's long-prompt price.
    pub fn prompt_tokens(&self) -> i64 {
        self.input + self.cache_read + self.cache_write_5m + self.cache_write_1h
    }
}

/// What a request with this usage costs on `model`, in micro-USD, rounded up.
pub fn cost_micros(model: &Model, usage: &Usage) -> i64 {
    let p = model.price_for(usage.prompt_tokens());
    let nanos = i128::from(usage.input) * i128::from(p.input)
        + i128::from(usage.cache_write_5m) * i128::from(p.cache_write_5m)
        + i128::from(usage.cache_write_1h) * i128::from(p.cache_write_1h)
        + i128::from(usage.cache_read) * i128::from(p.cache_read)
        + i128::from(usage.output) * i128::from(p.output);
    i64::try_from((nanos + 999) / 1000).unwrap_or(i64::MAX)
}

// ---------------------------------------------------------------------------------------------- ledger

/// A person's credit.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Account {
    /// The one-time grant.
    pub granted: i64,
    /// Spent from the grant. It can pass `granted` by about one reply.
    pub used: i64,
    /// The month (`YYYY-MM`, UTC) the member allowance below belongs to.
    pub member_period: Option<String>,
    pub member_granted: i64,
    pub member_used: i64,
}

impl Account {
    /// What is left of the one-time grant.
    pub fn grant_left(&self) -> i64 {
        (self.granted - self.used).max(0)
    }
    /// What is left of the member allowance for `period`; nothing for another month or for someone who isn't a
    /// member now (`None`).
    pub fn member_left(&self, period: Option<&str>) -> i64 {
        match period {
            Some(p) if self.member_period.as_deref() == Some(p) => {
                (self.member_granted - self.member_used).max(0)
            }
            _ => 0,
        }
    }
    /// What the person can spend now.
    pub fn balance(&self, period: Option<&str>) -> i64 {
        self.grant_left() + self.member_left(period)
    }
}

/// One charged request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageRecord {
    pub id: String,
    pub person_id: String,
    pub model: String,
    pub usage: Usage,
    pub cost_micros: i64,
    /// The part of the cost taken from the member allowance.
    pub member_micros: i64,
    /// True when the reply was cut off and its output was estimated from what had streamed.
    pub estimated: bool,
}

/// The in-memory ledger (no `DATABASE_URL`).
#[derive(Default)]
pub struct MemoryCredit {
    accounts: HashMap<String, Account>,
    days: HashMap<String, i64>,
    usage: Vec<UsageRecord>,
}

/// Where credit is kept.
pub enum CreditStore {
    Memory(Mutex<MemoryCredit>),
    Postgres(sqlx::PgPool),
}

type AccountRow = (i64, i64, Option<String>, i64, i64);

fn account_from(r: AccountRow) -> Account {
    Account {
        granted: r.0,
        used: r.1,
        member_period: r.2,
        member_granted: r.3,
        member_used: r.4,
    }
}

const SELECT_ACCOUNT: &str =
    "SELECT granted_micros, used_micros, member_period, member_granted_micros,
         member_used_micros
     FROM credit_accounts WHERE person_id = $1";
const SELECT_ACCOUNT_FOR_UPDATE: &str =
    "SELECT granted_micros, used_micros, member_period, member_granted_micros,
         member_used_micros
     FROM credit_accounts WHERE person_id = $1 FOR UPDATE";

fn poisoned<T>(_: T) -> String {
    "poisoned".to_string()
}

fn db(e: sqlx::Error) -> String {
    e.to_string()
}

impl CreditStore {
    /// The person's account; a new person gets `grant` micro-USD.
    pub async fn account(&self, person_id: &str, grant: i64) -> Result<Account, String> {
        match self {
            CreditStore::Memory(m) => Ok(m
                .lock()
                .map_err(poisoned)?
                .accounts
                .entry(person_id.to_string())
                .or_insert_with(|| Account {
                    granted: grant,
                    ..Account::default()
                })
                .clone()),
            CreditStore::Postgres(pool) => {
                if let Some(row) = sqlx::query_as::<_, AccountRow>(SELECT_ACCOUNT)
                    .bind(person_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db)?
                {
                    return Ok(account_from(row));
                }
                sqlx::query(
                    "INSERT INTO credit_accounts (person_id, granted_micros) VALUES ($1, $2)
                     ON CONFLICT (person_id) DO NOTHING",
                )
                .bind(person_id)
                .bind(grant)
                .execute(pool)
                .await
                .map_err(db)?;
                sqlx::query_as::<_, AccountRow>(SELECT_ACCOUNT)
                    .bind(person_id)
                    .fetch_one(pool)
                    .await
                    .map(account_from)
                    .map_err(db)
            }
        }
    }

    /// Starts the member allowance for `period` unless the account is already on it: `allowance` to spend,
    /// nothing spent. What was left of an earlier month is gone. On the same month, a larger allowance (an
    /// upgrade) raises it; a smaller one leaves it until the month ends.
    pub async fn open_member_period(
        &self,
        person_id: &str,
        period: &str,
        allowance: i64,
    ) -> Result<Account, String> {
        match self {
            CreditStore::Memory(m) => {
                let mut m = m.lock().map_err(poisoned)?;
                let account = m.accounts.entry(person_id.to_string()).or_default();
                if account.member_period.as_deref() != Some(period) {
                    account.member_period = Some(period.to_string());
                    account.member_granted = allowance;
                    account.member_used = 0;
                } else if account.member_granted < allowance {
                    account.member_granted = allowance;
                }
                Ok(account.clone())
            }
            CreditStore::Postgres(pool) => {
                sqlx::query(
                    "UPDATE credit_accounts
                     SET member_period = $2, member_granted_micros = $3, member_used_micros = 0,
                         updated_at = now()
                     WHERE person_id = $1 AND member_period IS DISTINCT FROM $2",
                )
                .bind(person_id)
                .bind(period)
                .bind(allowance)
                .execute(pool)
                .await
                .map_err(db)?;
                sqlx::query(
                    "UPDATE credit_accounts SET member_granted_micros = $3, updated_at = now()
                     WHERE person_id = $1 AND member_period = $2 AND member_granted_micros < $3",
                )
                .bind(person_id)
                .bind(period)
                .bind(allowance)
                .execute(pool)
                .await
                .map_err(db)?;
                sqlx::query_as::<_, AccountRow>(SELECT_ACCOUNT)
                    .bind(person_id)
                    .fetch_one(pool)
                    .await
                    .map(account_from)
                    .map_err(db)
            }
        }
    }

    /// Charges one request: from the member allowance for `period` first (`None`: not a member now), the rest
    /// from the grant, and counts the grant's part against `day`. Records the request with the split filled in.
    pub async fn debit(
        &self,
        record: &UsageRecord,
        period: Option<&str>,
        day: &str,
    ) -> Result<Account, String> {
        let cost = record.cost_micros.max(0);
        match self {
            CreditStore::Memory(m) => {
                let mut m = m.lock().map_err(poisoned)?;
                let account = m.accounts.entry(record.person_id.clone()).or_default();
                let from_member = cost.min(account.member_left(period));
                account.member_used += from_member;
                account.used += cost - from_member;
                let account = account.clone();
                *m.days.entry(day.to_string()).or_default() += cost - from_member;
                if m.usage.len() >= 10_000 {
                    m.usage.drain(..1_000);
                }
                m.usage.push(UsageRecord {
                    member_micros: from_member,
                    ..record.clone()
                });
                Ok(account)
            }
            CreditStore::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db)?;
                sqlx::query(
                    "INSERT INTO credit_accounts (person_id, granted_micros) VALUES ($1, 0)
                     ON CONFLICT (person_id) DO NOTHING",
                )
                .bind(&record.person_id)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
                let mut account = sqlx::query_as::<_, AccountRow>(SELECT_ACCOUNT_FOR_UPDATE)
                    .bind(&record.person_id)
                    .fetch_one(&mut *tx)
                    .await
                    .map(account_from)
                    .map_err(db)?;
                let from_member = cost.min(account.member_left(period));
                account.member_used += from_member;
                account.used += cost - from_member;
                sqlx::query(
                    "UPDATE credit_accounts
                     SET used_micros = $2, member_used_micros = $3, updated_at = now()
                     WHERE person_id = $1",
                )
                .bind(&record.person_id)
                .bind(account.used)
                .bind(account.member_used)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
                sqlx::query(
                    "INSERT INTO credit_usage (id, person_id, model, input_tokens, output_tokens,
                         cache_read_tokens, cache_write_tokens, cost_micros, member_micros, estimated)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
                )
                .bind(&record.id)
                .bind(&record.person_id)
                .bind(&record.model)
                .bind(record.usage.input)
                .bind(record.usage.output)
                .bind(record.usage.cache_read)
                .bind(record.usage.cache_write_5m + record.usage.cache_write_1h)
                .bind(cost)
                .bind(from_member)
                .bind(record.estimated)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
                if cost > from_member {
                    sqlx::query(
                        "INSERT INTO credit_days (day, grant_micros) VALUES ($1, $2)
                         ON CONFLICT (day) DO UPDATE
                         SET grant_micros = credit_days.grant_micros + excluded.grant_micros",
                    )
                    .bind(day)
                    .bind(cost - from_member)
                    .execute(&mut *tx)
                    .await
                    .map_err(db)?;
                }
                tx.commit().await.map_err(db)?;
                Ok(account)
            }
        }
    }

    /// What one-time grants spent on `day` (`YYYY-MM-DD`, UTC), all accounts together.
    pub async fn grant_spent(&self, day: &str) -> Result<i64, String> {
        match self {
            CreditStore::Memory(m) => Ok(m
                .lock()
                .map_err(poisoned)?
                .days
                .get(day)
                .copied()
                .unwrap_or(0)),
            CreditStore::Postgres(pool) => {
                sqlx::query_as::<_, (i64,)>("SELECT grant_micros FROM credit_days WHERE day = $1")
                    .bind(day)
                    .fetch_optional(pool)
                    .await
                    .map(|r| r.map_or(0, |(n,)| n))
                    .map_err(db)
            }
        }
    }

    /// The person's charged requests, oldest first (the last 100).
    pub async fn usage(&self, person_id: &str) -> Result<Vec<UsageRecord>, String> {
        match self {
            CreditStore::Memory(m) => Ok(m
                .lock()
                .map_err(poisoned)?
                .usage
                .iter()
                .filter(|u| u.person_id == person_id)
                .cloned()
                .collect()),
            CreditStore::Postgres(pool) => {
                let mut rows = sqlx::query_as::<_, (String, String, i64, i64, i64, i64, i64, i64, bool)>(
                    "SELECT id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                         cost_micros, member_micros, estimated
                     FROM credit_usage WHERE person_id = $1 ORDER BY id DESC LIMIT 100",
                )
                .bind(person_id)
                .fetch_all(pool)
                .await
                .map_err(db)?;
                rows.reverse();
                Ok(rows
                    .into_iter()
                    .map(|r| UsageRecord {
                        id: r.0,
                        person_id: person_id.to_string(),
                        model: r.1,
                        usage: Usage {
                            input: r.2,
                            output: r.3,
                            cache_read: r.4,
                            // The table keeps cache writes as one number.
                            cache_write_5m: r.5,
                            cache_write_1h: 0,
                        },
                        cost_micros: r.6,
                        member_micros: r.7,
                        estimated: r.8,
                    })
                    .collect())
            }
        }
    }
}

/// The month an instant falls in, `YYYY-MM` (UTC).
pub fn period_of(now: DateTime<Utc>) -> String {
    format!("{:04}-{:02}", now.year(), now.month())
}

/// The day an instant falls in, `YYYY-MM-DD` (UTC).
pub fn day_of(now: DateTime<Utc>) -> String {
    now.format("%Y-%m-%d").to_string()
}

/// When the month after `now` begins (UTC): when a member's allowance is replaced.
pub fn next_period_start(now: DateTime<Utc>) -> DateTime<Utc> {
    let (year, month) = if now.month() == 12 {
        (now.year() + 1, 1)
    } else {
        (now.year(), now.month() + 1)
    };
    Utc.with_ymd_and_hms(year, month, 1, 0, 0, 0)
        .single()
        .unwrap_or(now)
}

// ---------------------------------------------------------------------------------- requests in flight

/// Money set aside for requests that are running, and how many each person has running.
#[derive(Default)]
pub struct InFlight(Mutex<HashMap<String, (i64, u32)>>);

/// Why a request was not admitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// The person already has [`MAX_IN_FLIGHT`] requests running.
    TooMany,
    /// The balance, less what running requests set aside, can't pay for this one.
    Empty,
}

/// Money set aside for one running request. Dropping it gives the money back; the real cost is charged apart.
pub struct Reservation {
    inflight: Arc<InFlight>,
    person: String,
    micros: i64,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let Ok(mut m) = self.inflight.0.lock() else {
            return;
        };
        if let Some((reserved, running)) = m.get_mut(&self.person) {
            *reserved = (*reserved - self.micros).max(0);
            *running = running.saturating_sub(1);
            if *running == 0 {
                m.remove(&self.person);
            }
        }
    }
}

impl InFlight {
    /// Admits a request if `balance` (micro-USD), less what the person's running requests set aside, pays for a
    /// prompt of `prompt_tokens` and some output. Returns the money set aside and the `max_tokens` to send:
    /// what was asked for, cut to [`MAX_OUTPUT_TOKENS`] and to what the balance can pay for.
    pub fn admit(
        self: &Arc<Self>,
        person: &str,
        balance: i64,
        price: &Price,
        prompt_tokens: i64,
        requested_output: i64,
    ) -> Result<(Reservation, i64), Refused> {
        let mut m = self.0.lock().map_err(|_| Refused::TooMany)?;
        let (reserved, running) = m.get(person).copied().unwrap_or((0, 0));
        if running >= MAX_IN_FLIGHT {
            return Err(Refused::TooMany);
        }
        let available = i128::from((balance - reserved).max(0)) * 1000;
        let prompt = i128::from(prompt_tokens) * i128::from(price.input);
        let output = i128::from(price.output.max(1));
        let wanted = requested_output.clamp(1, MAX_OUTPUT_TOKENS);
        let least = i128::from(wanted.min(MIN_OUTPUT_TOKENS));
        if available < prompt + least * output {
            return Err(Refused::Empty);
        }
        let affordable = i64::try_from((available - prompt) / output).unwrap_or(i64::MAX);
        let max_tokens = wanted.min(affordable);
        let micros = i64::try_from((prompt + i128::from(max_tokens) * output + 999) / 1000)
            .unwrap_or(i64::MAX);
        m.insert(person.to_string(), (reserved + micros, running + 1));
        Ok((
            Reservation {
                inflight: self.clone(),
                person: person.to_string(),
                micros,
            },
            max_tokens,
        ))
    }

    /// Admits a request with a known price (`micros`), like a hosted agent run, if the balance less what running
    /// requests set aside pays for it.
    pub fn admit_flat(
        self: &Arc<Self>,
        person: &str,
        balance: i64,
        micros: i64,
    ) -> Result<Reservation, Refused> {
        let mut m = self.0.lock().map_err(|_| Refused::TooMany)?;
        let (reserved, running) = m.get(person).copied().unwrap_or((0, 0));
        if running >= MAX_IN_FLIGHT {
            return Err(Refused::TooMany);
        }
        let micros = micros.max(0);
        if balance - reserved < micros.max(1) {
            return Err(Refused::Empty);
        }
        m.insert(person.to_string(), (reserved + micros, running + 1));
        Ok(Reservation {
            inflight: self.clone(),
            person: person.to_string(),
            micros,
        })
    }

    /// What the person's running requests set aside, and how many there are.
    pub fn of(&self, person: &str) -> (i64, u32) {
        self.0
            .lock()
            .ok()
            .and_then(|m| m.get(person).copied())
            .unwrap_or((0, 0))
    }
}

/// What the gateway keeps between requests.
pub struct Gateway {
    /// Its own client: a reply may stream for minutes, so there is no overall timeout.
    pub http: reqwest::Client,
    pub inflight: Arc<InFlight>,
    /// Requests per person per minute.
    pub limiter: Limiter,
    user_key: [u8; 32],
}

impl Gateway {
    /// `secret` is the relay's signing secret: the ids sent upstream are keyed with it, so they can't be turned
    /// back into people by anyone else.
    pub fn new(secret: &[u8]) -> Result<Self, String> {
        // No redirects: the relay's key is in a header, and must not follow one to another host.
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(UPSTREAM_IDLE)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        let mut h = Sha256::new();
        h.update(b"astra-llm-user-id:");
        h.update(secret);
        Ok(Gateway {
            http,
            inflight: Arc::new(InFlight::default()),
            limiter: Limiter::new(REQUESTS_PER_MIN),
            user_key: h.finalize().into(),
        })
    }

    /// The id a person's requests carry upstream (`metadata.user_id`): the same for each of their requests, so
    /// abuse can be traced to one account, and meaningless outside this relay.
    pub fn user_id(&self, person: &str) -> String {
        let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(&self.user_key) else {
            return "astra".into();
        };
        mac.update(person.as_bytes());
        format!("astra_{}", hex::encode(&mac.finalize().into_bytes()[..16]))
    }
}

// --------------------------------------------------------------------------------------- the request

/// The top-level fields of a Messages request the gateway forwards. Anything else is refused: a field the meter
/// doesn't know may change what the request costs.
/// The feature flags (`anthropic-beta`) that go on to the provider: ones that change how a reply is shaped, never
/// what it costs. Any other flag is left out, since a flag can turn on something the meter has no price for.
pub const ALLOWED_BETAS: [&str; 4] = [
    "interleaved-thinking-2025-05-14",
    "fine-grained-tool-streaming-2025-05-14",
    "thinking-binding-controls-2026-08-01",
    "thinking-display-updates-2026-08-18",
];

/// The caller's `anthropic-beta` header with only the flags in [`ALLOWED_BETAS`], or `None` when none is left.
pub fn allowed_betas(header: &str) -> Option<String> {
    let kept: Vec<&str> = header
        .split(',')
        .map(str::trim)
        .filter(|flag| ALLOWED_BETAS.contains(flag))
        .collect();
    (!kept.is_empty()).then(|| kept.join(","))
}

pub const ALLOWED_FIELDS: [&str; 17] = [
    "model",
    "messages",
    "system",
    "max_tokens",
    "stream",
    "tools",
    "tool_choice",
    "thinking",
    "metadata",
    "stop_sequences",
    "temperature",
    "top_p",
    "top_k",
    "output_config",
    "cache_control",
    "service_tier",
    "inference_geo",
];

/// Tool types that run on the caller's side and are priced as plain tokens. A tool with no `type` is one too.
const CLIENT_TOOL_PREFIXES: [&str; 4] = ["custom", "bash_", "text_editor_", "memory_"];

/// Checks a Messages request the credit can pay for; the error is a sentence for the person.
pub fn check_request(body: &Value) -> Result<&'static Model, String> {
    let obj = body
        .as_object()
        .ok_or("The request body must be a JSON object.")?;
    for key in obj.keys() {
        if !ALLOWED_FIELDS.contains(&key.as_str()) {
            return Err(format!(
                "Astra credit does not cover requests that set `{key}`. Use your own Anthropic key for that."
            ));
        }
    }
    let covered = || {
        let ids: Vec<&str> = MODELS.iter().map(|m| m.id).collect();
        format!("Astra credit covers these models: {}.", ids.join(", "))
    };
    let model = body["model"].as_str().and_then(model).ok_or_else(covered)?;
    if !body["max_tokens"].as_i64().is_some_and(|n| n > 0) {
        return Err("`max_tokens` must be a positive number.".into());
    }
    if !(body["stream"].is_null() || body["stream"].is_boolean()) {
        return Err("`stream` must be true or false.".into());
    }
    if !body["messages"].is_array() {
        return Err("`messages` must be a list.".into());
    }
    match body["service_tier"].as_str() {
        None if body["service_tier"].is_null() => {}
        Some("auto" | "standard_only") => {}
        _ => return Err("Astra credit covers the standard service tier only.".into()),
    }
    match body["inference_geo"].as_str() {
        None if body["inference_geo"].is_null() => {}
        Some("global") => {}
        _ => return Err("Astra credit covers global routing only.".into()),
    }
    match &body["tools"] {
        Value::Null => {}
        Value::Array(tools) => {
            for tool in tools {
                let kind = match &tool["type"] {
                    Value::Null => continue,
                    Value::String(s) => s.as_str(),
                    _ => return Err("A tool's `type` must be text.".into()),
                };
                if !CLIENT_TOOL_PREFIXES.iter().any(|p| kind.starts_with(p)) {
                    return Err(format!(
                        "Astra credit does not cover the `{kind}` tool. Use your own Anthropic key for that."
                    ));
                }
            }
        }
        _ => return Err("`tools` must be a list.".into()),
    }
    Ok(model)
}

/// Reads the token counts out of a streamed reply as it passes.
#[derive(Default)]
pub struct StreamMeter {
    buf: Vec<u8>,
    usage: Usage,
    started: bool,
    complete: bool,
    streamed_bytes: i64,
}

impl StreamMeter {
    /// Feed the next bytes of the stream.
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
        while let Some(end) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=end).collect();
            self.line(&line);
        }
        // An event line is never this long; a stream that sends one isn't one the meter can read.
        if self.buf.len() > MAX_BODY_BYTES {
            self.buf.clear();
        }
    }

    fn line(&mut self, line: &[u8]) {
        let Some(data) = line.strip_prefix(b"data:") else {
            return;
        };
        let Ok(event) = serde_json::from_slice::<Value>(data) else {
            return;
        };
        match event["type"].as_str() {
            Some("message_start") => {
                self.started = true;
                self.usage.merge(&event["message"]["usage"]);
            }
            Some("message_delta") => {
                self.usage.merge(&event["usage"]);
                self.complete = true;
            }
            Some("content_block_delta") => {
                let delta = &event["delta"];
                for field in ["text", "thinking", "partial_json"] {
                    if let Some(s) = delta[field].as_str() {
                        self.streamed_bytes += s.len() as i64;
                    }
                }
            }
            _ => {}
        }
    }

    /// True once the reply reported its final counts.
    pub fn complete(&self) -> bool {
        self.complete
    }

    /// What to charge for: `None` if the reply never began. For a reply that was cut off, the output is what
    /// had streamed, by size.
    pub fn usage(&self) -> Option<Usage> {
        if !self.started {
            return None;
        }
        let mut usage = self.usage;
        if !self.complete {
            usage.output = usage
                .output
                .max((self.streamed_bytes + BYTES_PER_TOKEN - 1) / BYTES_PER_TOKEN);
        }
        Some(usage)
    }
}

// ------------------------------------------------------------------------------------------- handlers

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

/// An error in Anthropic's shape, which is what the caller of the gateway expects.
fn api_error(status: StatusCode, kind: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"type": "error", "error": {"type": kind, "message": message}})),
    )
        .into_response()
}

/// What an agent shows when the credit is gone.
pub const USED_UP: &str =
    "Astra credit is used up. Add your own Anthropic key in Connect, or become an Astra Member.";
/// What an agent shows when the day's budget for free credit is spent.
pub const PAUSED: &str = "Astra's free credit is paused until tomorrow (UTC). Add your own Anthropic key in Connect, or become an Astra Member.";

fn models_json() -> Value {
    Value::Array(
        MODELS
            .iter()
            .enumerate()
            .map(|(i, m)| json!({"id": m.id, "name": m.name, "default": i == 0}))
            .collect(),
    )
}

/// The person's account as it stands now: made if they are new, and on this month's allowance for their
/// membership if they have one (the trial has none: it spends the grant). Returns the month too, or `None` for
/// someone with no allowance.
async fn current(
    state: &AppState,
    person: &str,
    membership: Option<crate::billing::Membership>,
    now: DateTime<Utc>,
) -> Result<(Account, Option<String>), String> {
    let cfg = &state.config.llm;
    let account = state.credit.account(person, cfg.grant_micros).await?;
    let allowance = membership
        .filter(|m| !m.trial)
        .map_or(0, |m| cfg.monthly_for(m.level));
    if allowance <= 0 {
        return Ok((account, None));
    }
    let period = period_of(now);
    let account = if account.member_period.as_deref() == Some(period.as_str())
        && account.member_granted >= allowance
    {
        account
    } else {
        state
            .credit
            .open_member_period(person, &period, allowance)
            .await?
    };
    Ok((account, Some(period)))
}

/// True when one-time grants have spent the day's budget.
async fn budget_spent(state: &AppState, now: DateTime<Utc>) -> Result<bool, String> {
    match state.config.llm.daily_budget_micros {
        None => Ok(false),
        Some(budget) => Ok(state.credit.grant_spent(&day_of(now)).await? >= budget),
    }
}

/// `GET /v1/credit/offer`: whether this relay offers credit, and how much. No sign-in needed, so an app can say
/// what signing in gets you.
pub async fn offer(State(state): State<AppState>) -> Response {
    let cfg = &state.config.llm;
    let enabled = cfg.ready();
    let monthly = |level| if enabled { cfg.monthly_for(level) } else { 0 };
    Json(json!({
        "enabled": enabled,
        "grantMicros": if enabled { cfg.grant_micros } else { 0 },
        "memberMonthlyMicros": monthly(PlanLevel::Sync),
        "levels": {
            "sync": {"monthlyMicros": monthly(PlanLevel::Sync)},
            "pro": {"monthlyMicros": monthly(PlanLevel::Pro)},
            "max": {"monthlyMicros": monthly(PlanLevel::Max)},
        },
        // Agents Astra hosts that the same credit pays for, besides the Claude gateway.
        "hosted": if cfg.viorant_ready() { json!(["viorant"]) } else { json!([]) },
        "viorantRunMicros": if cfg.viorant_ready() { cfg.viorant_run_micros } else { 0 },
        "models": if enabled { models_json() } else { json!([]) },
    }))
    .into_response()
}

/// `GET /v1/credit`: the signed-in person's balance. Served where the credit pays for anything: the Claude
/// gateway, or only the hosted Viorant agent (then with no models).
pub async fn credit(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(claims) = crate::auth::bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let cfg = &state.config.llm;
    if !cfg.ready() && !cfg.viorant_ready() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    let claude = cfg.ready();
    let hosted = if cfg.viorant_ready() {
        json!(["viorant"])
    } else {
        json!([])
    };
    let now = Utc::now();
    let read = async {
        let membership = crate::billing::membership(&state, &claims.sub).await?;
        let (account, period) = current(&state, &claims.sub, membership, now).await?;
        let spent = budget_spent(&state, now).await?;
        Ok::<_, String>((account, period, spent))
    };
    let (account, period, spent) = match read.await {
        Ok(v) => v,
        Err(e) => {
            tracing::error!(error = %e, "credit lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    let period = period.as_deref();
    let member = period.map(|p| {
        json!({
            "period": p,
            "grantedMicros": account.member_granted,
            "usedMicros": account.member_used.min(account.member_granted),
            "resetsAt": next_period_start(now).to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        })
    });
    Json(json!({
        "enabled": true,
        "balanceMicros": account.balance(period),
        "grantedMicros": account.granted,
        "usedMicros": account.used.min(account.granted),
        "member": member,
        // The grant can't be spent today, and there is no allowance to spend instead.
        "paused": spent && account.member_left(period) == 0 && account.grant_left() > 0,
        "models": if claude { models_json() } else { json!([]) },
        "hosted": hosted,
    }))
    .into_response()
}

/// `POST /v1/llm/token`: a token for the gateway, for the signed-in person.
pub async fn token(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(claims) = crate::auth::bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !state.config.llm.ready() && !state.config.llm.viorant_ready() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    match state
        .jwt
        .issue_scoped(&claims.sub, &claims.ws, TOKEN_AUDIENCE, TOKEN_TTL_SECS)
    {
        Ok((token, scoped)) => Json(json!({
            "token": token,
            "expiresAt": DateTime::<Utc>::from_timestamp(scoped.exp, 0)
                .unwrap_or_default()
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        }))
        .into_response(),
        Err(e) => {
            tracing::error!(error = %e, "could not issue a gateway token");
            error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
        }
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// The person a gateway token names. The token comes the way an Anthropic key does (`x-api-key`), or as a bearer.
fn gateway_person(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let token = header_str(headers, "x-api-key").or_else(|| {
        header_str(headers, header::AUTHORIZATION.as_str()).and_then(|v| v.strip_prefix("Bearer "))
    })?;
    state
        .jwt
        .verify_scoped(token, TOKEN_AUDIENCE)
        .ok()
        .map(|c| c.sub)
}

/// What is needed to charge a request once its reply is known.
struct Charge {
    state: AppState,
    person: String,
    period: Option<String>,
    model: &'static Model,
    reservation: Reservation,
}

impl Charge {
    /// Charges `usage` (nothing, for `None`) and gives the reserved money back.
    async fn settle(self, usage: Option<Usage>, estimated: bool) {
        if let Some(usage) = usage {
            let record = UsageRecord {
                id: ulid::Ulid::generate().to_string(),
                person_id: self.person.clone(),
                model: self.model.id.to_string(),
                usage,
                cost_micros: cost_micros(self.model, &usage),
                member_micros: 0,
                estimated,
            };
            if let Err(e) = self
                .state
                .credit
                .debit(&record, self.period.as_deref(), &day_of(Utc::now()))
                .await
            {
                tracing::error!(error = %e, cost_micros = record.cost_micros, "could not charge a request");
            }
        }
        // Held until the charge is in, so the balance never looks larger than it is.
        drop(self.reservation);
    }
}

/// Copies the headers of an upstream reply that mean something to the caller.
fn passed_headers(from: &reqwest::header::HeaderMap, to: &mut HeaderMap) {
    for name in ["content-type", "retry-after", "request-id"] {
        if let Some(v) = from
            .get(name)
            .and_then(|v| HeaderValue::from_bytes(v.as_bytes()).ok())
        {
            to.insert(header::HeaderName::from_static(name), v);
        }
    }
}

/// `POST /v1/llm/anthropic/v1/messages`: one Messages request, paid from the caller's Astra credit.
pub async fn messages(
    State(state): State<AppState>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let cfg = &state.config.llm;
    let Some(key) = cfg.key() else {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "api_error",
            "Astra credit is not set up on this server.",
        );
    };
    let Some(person) = gateway_person(&state, &headers) else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "This Astra credit token is not valid or has expired. Sign in to Astra again.",
        );
    };
    if !state.llm.limiter.check(&person) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limit_error",
            "Too many requests on Astra credit. Try again in a moment.",
        );
    }
    let Ok(mut body) = serde_json::from_slice::<Value>(&raw) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "The request body is not JSON.",
        );
    };
    let model = match check_request(&body) {
        Ok(m) => m,
        Err(message) => {
            return api_error(StatusCode::BAD_REQUEST, "invalid_request_error", &message);
        }
    };

    let now = Utc::now();
    let read = async {
        // The membership on record decides; `GET /v1/credit` is where it is checked against Stripe.
        let membership = state
            .billing
            .get(&person)
            .await?
            .and_then(|s| s.membership(now.timestamp()));
        let (account, period) = current(&state, &person, membership, now).await?;
        let spent = budget_spent(&state, now).await?;
        Ok::<_, String>((account, period, spent))
    };
    let (account, period, spent) = match read.await {
        Ok(v) => v,
        Err(e) => {
            tracing::error!(error = %e, "credit lookup failed");
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "api_error",
                "Astra credit is unavailable right now.",
            );
        }
    };
    // Past the day's budget only a member's allowance can pay.
    let balance = if spent {
        account.member_left(period.as_deref())
    } else {
        account.balance(period.as_deref())
    };
    let prompt_tokens = raw.len() as i64 / BYTES_PER_TOKEN;
    let (reservation, max_tokens) = match state.llm.inflight.admit(
        &person,
        balance,
        model.price_for(prompt_tokens),
        prompt_tokens,
        body["max_tokens"].as_i64().unwrap_or(1),
    ) {
        Ok(v) => v,
        Err(Refused::TooMany) => {
            return api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "Too many requests are running on Astra credit. Try again in a moment.",
            );
        }
        Err(Refused::Empty) => {
            let message = if spent && account.grant_left() > 0 {
                PAUSED
            } else {
                USED_UP
            };
            return api_error(StatusCode::PAYMENT_REQUIRED, "billing_error", message);
        }
    };
    let charge = Charge {
        state: state.clone(),
        person: person.clone(),
        period,
        model,
        reservation,
    };

    body["max_tokens"] = json!(max_tokens);
    body["metadata"] = json!({"user_id": state.llm.user_id(&person)});
    let streaming = body["stream"].as_bool().unwrap_or(false);
    let mut url = format!("{}/v1/messages", cfg.api_base.trim_end_matches('/'));
    if query.as_deref() == Some("beta=true") {
        url.push_str("?beta=true");
    }
    // The caller's own credentials stop here: only the version and the feature flags go on.
    let mut request = state
        .llm
        .http
        .post(url)
        .header("x-api-key", key)
        .header(
            "anthropic-version",
            header_str(&headers, "anthropic-version").unwrap_or(DEFAULT_ANTHROPIC_VERSION),
        )
        .json(&body);
    if let Some(beta) = header_str(&headers, "anthropic-beta").and_then(allowed_betas) {
        request = request.header("anthropic-beta", beta);
    }
    let unavailable = || {
        api_error(
            StatusCode::BAD_GATEWAY,
            "api_error",
            "Astra credit could not reach the model provider. Try again in a moment.",
        )
    };
    let upstream = match request.send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e.without_url(), "gateway: upstream request failed");
            return unavailable();
        }
    };
    let status = upstream.status();
    let mut out = HeaderMap::new();
    passed_headers(upstream.headers(), &mut out);

    if !status.is_success() {
        // The relay's own key was refused: that is Astra's problem to fix, not something to show the caller.
        if matches!(status.as_u16(), 401 | 403) {
            tracing::error!(%status, "gateway: the provider refused the relay's key");
            return unavailable();
        }
        // An error costs nothing. It goes back as it came, so the caller's own retry rules apply.
        let bytes = upstream.bytes().await.unwrap_or_default();
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            out,
            bytes,
        )
            .into_response();
    }

    if !streaming {
        let bytes = match upstream.bytes().await {
            Ok(b) => b,
            Err(e) => {
                tracing::warn!(error = %e.without_url(), "gateway: upstream reply was cut off");
                return unavailable();
            }
        };
        let usage = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .filter(|v| v["usage"].is_object())
            .map(|v| {
                let mut u = Usage::default();
                u.merge(&v["usage"]);
                u
            });
        if usage.is_none() {
            tracing::error!("gateway: a reply carried no usage and was not charged");
        }
        charge.settle(usage, false).await;
        return (StatusCode::OK, out, bytes).into_response();
    }

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(32);
    tokio::spawn(pump(upstream, tx, charge));
    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    out.insert("x-accel-buffering", HeaderValue::from_static("no"));
    (StatusCode::OK, out, Body::from_stream(stream)).into_response()
}

// ------------------------------------------------------------------------------------- the hosted agent

/// A hosted run, as the runner node asks for it.
#[derive(serde::Deserialize)]
pub struct HostedRun {
    /// The agent's endpoint, from its agent entity: it must be the one Astra hosts.
    pub endpoint: String,
    pub task: String,
}

/// `POST /v1/agents/viorant/run` (gateway token) `{endpoint, task}`: one task on the Astra agent Astra hosts on
/// Viorant, with Astra's run key, charged [`LlmConfig::viorant_run_micros`] from the person's balance when it
/// answers. The reply is Viorant's, as it came. Errors: `401 unauthorized`, `503 notConfigured`, `404 notHosted`
/// (another Viorant agent: it needs its own run key), `400 badRequest`, `402 usedUp`, `429 tooMany`,
/// `502 providerError`.
pub async fn viorant_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let cfg = &state.config.llm;
    let Some((endpoint, key)) = cfg.viorant() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    let Some(person) = gateway_person(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if raw.len() > MAX_TASK_BYTES + 4096 {
        return error(StatusCode::BAD_REQUEST, "badRequest");
    }
    let Ok(run) = serde_json::from_slice::<HostedRun>(&raw) else {
        return error(StatusCode::BAD_REQUEST, "badRequest");
    };
    if !same_endpoint(&run.endpoint, &endpoint) {
        return error(StatusCode::NOT_FOUND, "notHosted");
    }
    if !state.llm.limiter.check(&person) {
        return error(StatusCode::TOO_MANY_REQUESTS, "tooMany");
    }
    let now = Utc::now();
    let read = async {
        let membership = state
            .billing
            .get(&person)
            .await?
            .and_then(|s| s.membership(now.timestamp()));
        let (account, period) = current(&state, &person, membership, now).await?;
        let spent = budget_spent(&state, now).await?;
        Ok::<_, String>((account, period, spent))
    };
    let (account, period, spent) = match read.await {
        Ok(v) => v,
        Err(e) => {
            tracing::error!(error = %e, "credit lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    let balance = if spent {
        account.member_left(period.as_deref())
    } else {
        account.balance(period.as_deref())
    };
    let price = cfg.viorant_run_micros;
    let reservation = match state.llm.inflight.admit_flat(&person, balance, price) {
        Ok(r) => r,
        Err(Refused::TooMany) => return error(StatusCode::TOO_MANY_REQUESTS, "tooMany"),
        Err(Refused::Empty) => return error(StatusCode::PAYMENT_REQUIRED, "usedUp"),
    };
    let url = format!("{}/run", endpoint.as_str().trim_end_matches('/'));
    let sent = state
        .llm
        .http
        .post(url)
        .bearer_auth(key)
        .timeout(VIORANT_RUN_TIMEOUT)
        .json(&json!({ "task": run.task }))
        .send()
        .await;
    let (status, body) = match sent {
        Ok(r) => {
            let status = r.status();
            match r.bytes().await {
                Ok(b) => (status, b),
                Err(e) => {
                    tracing::warn!(error = %e.without_url(), "hosted Viorant run cut off");
                    return error(StatusCode::BAD_GATEWAY, "providerError");
                }
            }
        }
        Err(e) => {
            tracing::warn!(error = %e.without_url(), "hosted Viorant run failed");
            return error(StatusCode::BAD_GATEWAY, "providerError");
        }
    };
    if !status.is_success() {
        // Not charged; the run key never appears in what goes back.
        tracing::warn!(
            status = status.as_u16(),
            "hosted Viorant agent refused a run"
        );
        return error(StatusCode::BAD_GATEWAY, "providerError");
    }
    let record = UsageRecord {
        id: ulid::Ulid::generate().to_string(),
        person_id: person.clone(),
        model: "astra-viorant".into(),
        usage: Usage::default(),
        cost_micros: price,
        member_micros: 0,
        estimated: false,
    };
    if let Err(e) = state
        .credit
        .debit(&record, period.as_deref(), &day_of(Utc::now()))
        .await
    {
        tracing::error!(error = %e, cost_micros = price, "could not charge a hosted run");
    }
    drop(reservation);
    // The agent's reply as it came: the runner node reads the answer out of it as it does from Viorant.
    (
        [(header::CONTENT_TYPE, "application/octet-stream")],
        Body::from(body),
    )
        .into_response()
}

/// Passes a streamed reply to the caller byte for byte while reading its token counts, then charges it. Runs to
/// the end even if the caller goes away, so a reply is charged whether or not anyone was still listening.
async fn pump(
    upstream: reqwest::Response,
    tx: tokio::sync::mpsc::Sender<Result<Bytes, std::io::Error>>,
    charge: Charge,
) {
    let mut shutdown = charge.state.shutdown.clone();
    let cut = async move {
        while !*shutdown.borrow() {
            if shutdown.changed().await.is_err() {
                return std::future::pending::<()>().await;
            }
        }
        tokio::time::sleep(SHUTDOWN_GRACE).await;
    };
    tokio::pin!(cut);
    let mut bytes = upstream.bytes_stream();
    let mut meter = StreamMeter::default();
    loop {
        let next = tokio::select! {
            next = bytes.next() => next,
            () = &mut cut => break,
        };
        match next {
            Some(Ok(chunk)) => {
                meter.push(&chunk);
                if tx.send(Ok(chunk)).await.is_err() {
                    // The caller went away: stop the provider generating, and charge what was made.
                    break;
                }
            }
            Some(Err(e)) => {
                let _ = tx.send(Err(std::io::Error::other(e.without_url()))).await;
                break;
            }
            None => break,
        }
    }
    drop(bytes);
    drop(tx);
    charge.settle(meter.usage(), !meter.complete()).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sonnet() -> &'static Model {
        model("claude-sonnet-5-5").expect("model")
    }

    #[test]
    fn dollars_become_micros() {
        assert_eq!(usd_to_micros(5.0), 5_000_000);
        assert_eq!(usd_to_micros(7.5), 7_500_000);
        assert_eq!(usd_to_micros(0.0), 0);
        assert_eq!(usd_to_micros(-1.0), 0);
        assert_eq!(usd_to_micros(f64::NAN), 0);
    }

    #[test]
    fn a_request_costs_the_list_price() {
        // A million tokens of each kind, at the published prices per million.
        let each = |m: &Model, u: Usage| cost_micros(m, &u);
        let m = 1_000_000;
        assert_eq!(
            each(
                sonnet(),
                Usage {
                    input: m,
                    ..Usage::default()
                }
            ),
            2_000_000
        );
        assert_eq!(
            each(
                sonnet(),
                Usage {
                    output: m,
                    ..Usage::default()
                }
            ),
            10_000_000
        );
        assert_eq!(
            each(
                sonnet(),
                Usage {
                    cache_read: m,
                    ..Usage::default()
                }
            ),
            100_000
        );
        assert_eq!(
            each(
                sonnet(),
                Usage {
                    cache_write_5m: m,
                    ..Usage::default()
                }
            ),
            2_500_000
        );
        assert_eq!(
            each(
                sonnet(),
                Usage {
                    cache_write_1h: m,
                    ..Usage::default()
                }
            ),
            4_000_000
        );
        let opus = model("claude-opus-5-5").expect("model");
        assert_eq!(
            each(
                opus,
                Usage {
                    input: m,
                    output: m,
                    ..Usage::default()
                }
            ),
            24_000_000
        );
        assert_eq!(
            each(
                opus,
                Usage {
                    cache_read: m,
                    ..Usage::default()
                }
            ),
            200_000
        );
        // Parts of a micro-dollar round up, so a request is never free.
        assert_eq!(
            each(
                sonnet(),
                Usage {
                    cache_read: 1,
                    ..Usage::default()
                }
            ),
            1
        );
        assert_eq!(each(sonnet(), Usage::default()), 0);
    }

    #[test]
    fn the_small_model_costs_more_past_its_long_prompt_mark() {
        let haiku = model("claude-haiku-5-5").expect("model");
        let short = Usage {
            input: 40_000,
            cache_read: 60_000,
            output: 1_000,
            ..Usage::default()
        };
        // 100,000 prompt tokens is still the lower price: 40k × 0.10 + 60k × 0.01 + 1k × 0.50 per million.
        assert_eq!(short.prompt_tokens(), 100_000);
        assert_eq!(cost_micros(haiku, &short), 4_000 + 600 + 500);
        let long = Usage {
            input: 40_001,
            ..short
        };
        // One more token and the whole request is at the higher price, the cached part included.
        assert_eq!(cost_micros(haiku, &long), 20_001 + 3_000 + 2_500);
    }

    #[test]
    fn usage_is_read_from_both_ends_of_a_stream() {
        let mut u = Usage::default();
        u.merge(&json!({
            "input_tokens": 120, "output_tokens": 1,
            "cache_read_input_tokens": 3000, "cache_creation_input_tokens": 500,
            "cache_creation": {"ephemeral_5m_input_tokens": 200, "ephemeral_1h_input_tokens": 300},
        }));
        assert_eq!(
            u,
            Usage {
                input: 120,
                output: 1,
                cache_read: 3000,
                cache_write_5m: 200,
                cache_write_1h: 300
            }
        );
        // The end of a stream repeats the totals without the split: nothing is counted twice.
        u.merge(
            &json!({"output_tokens": 77, "cache_creation_input_tokens": 500, "input_tokens": 120}),
        );
        assert_eq!(
            u,
            Usage {
                input: 120,
                output: 77,
                cache_read: 3000,
                cache_write_5m: 200,
                cache_write_1h: 300
            }
        );
        // No split at all: a five-minute write.
        let mut plain = Usage::default();
        plain.merge(
            &json!({"input_tokens": 5, "output_tokens": 6, "cache_creation_input_tokens": 40}),
        );
        assert_eq!(plain.cache_write_5m, 40);
        assert_eq!(plain.cache_write_1h, 0);
        // Nonsense never becomes a refund.
        let mut odd = Usage::default();
        odd.merge(&json!({"input_tokens": -5, "output_tokens": "many"}));
        assert_eq!(odd, Usage::default());
    }

    fn sse(events: &[Value]) -> String {
        events
            .iter()
            .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or("")))
            .collect()
    }

    #[test]
    fn a_stream_is_metered_whole_or_cut() {
        let events = [
            json!({"type": "message_start", "message": {"usage": {"input_tokens": 120, "output_tokens": 1}}}),
            json!({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello there."}}),
            json!({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": "{\"a\":1}"}}),
            json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 9}}),
            json!({"type": "message_stop"}),
        ];
        let whole = sse(&events);
        // Fed a byte at a time, as a slow connection would.
        let mut meter = StreamMeter::default();
        for b in whole.as_bytes() {
            meter.push(std::slice::from_ref(b));
        }
        assert!(meter.complete());
        assert_eq!(
            meter.usage(),
            Some(Usage {
                input: 120,
                output: 9,
                ..Usage::default()
            })
        );

        // Cut before the final counts: the output is what had streamed (12 + 7 bytes, three to a token).
        let mut cut = StreamMeter::default();
        cut.push(sse(&events[..3]).as_bytes());
        assert!(!cut.complete());
        assert_eq!(
            cut.usage(),
            Some(Usage {
                input: 120,
                output: 7,
                ..Usage::default()
            })
        );

        // Nothing began: nothing to charge.
        let mut empty = StreamMeter::default();
        empty.push(b"event: ping\ndata: {\"type\": \"ping\"}\n\n");
        assert_eq!(empty.usage(), None);
    }

    #[test]
    fn requests_the_meter_cannot_price_are_refused() {
        let ok = json!({
            "model": "claude-sonnet-5-5", "max_tokens": 128000, "stream": true,
            "system": "be brief", "messages": [{"role": "user", "content": "hi"}],
            "thinking": {"type": "adaptive"},
            "tools": [
                {"name": "read", "description": "", "input_schema": {"type": "object"}},
                {"type": "custom", "name": "edit", "input_schema": {"type": "object"}},
                {"type": "bash_20250124", "name": "bash"},
            ],
        });
        assert_eq!(check_request(&ok).map(|m| m.id), Ok("claude-sonnet-5-5"));

        let with = |key: &str, value: Value| {
            let mut v = ok.clone();
            v[key] = value;
            check_request(&v).map(|m| m.id)
        };
        assert!(with("model", json!("claude-fable-5-2")).is_err());
        assert!(with("model", json!("gpt-5")).is_err());
        assert!(with("model", Value::Null).is_err());
        assert!(with("max_tokens", json!(0)).is_err());
        assert!(with("max_tokens", Value::Null).is_err());
        assert!(with("stream", json!("yes")).is_err());
        assert!(with("messages", Value::Null).is_err());
        for (field, value) in [
            ("speed", json!("fast")),
            ("fallbacks", json!("default")),
            ("mcp_servers", json!([])),
            ("container", json!("c")),
            ("context_management", json!({})),
            ("something_new", json!(1)),
        ] {
            let err = with(field, value).expect_err("refused");
            assert!(err.contains(field), "{err}");
        }
        assert!(with("service_tier", json!("auto")).is_ok());
        assert!(with("service_tier", json!("standard_only")).is_ok());
        assert!(with("service_tier", json!("priority")).is_err());
        assert!(with("inference_geo", json!("global")).is_ok());
        assert!(with("inference_geo", json!("us")).is_err());
        for tool in [
            "web_search_20260318",
            "code_execution_20250825",
            "computer_20251124",
        ] {
            let err = with("tools", json!([{"type": tool, "name": "t"}])).expect_err("refused");
            assert!(err.contains(tool), "{err}");
        }
        assert!(with("tools", json!({"type": "custom"})).is_err());
        assert!(check_request(&json!([])).is_err());
    }

    #[test]
    fn running_requests_set_money_aside() {
        let inflight = Arc::new(InFlight::default());
        let price = &sonnet().price;
        // $1 pays for a 30,000 token prompt and all the output anyone may ask for.
        let (first, max) = inflight
            .admit("p", 1_000_000, price, 30_000, 128_000)
            .expect("admitted");
        assert_eq!(max, MAX_OUTPUT_TOKENS);
        assert_eq!(inflight.of("p"), (60_000 + 320_000, 1));
        // A second gets what is left, …
        let (second, max) = inflight
            .admit("p", 1_000_000, price, 30_000, 128_000)
            .expect("admitted");
        assert_eq!(max, MAX_OUTPUT_TOKENS);
        // … a third has its output cut to what the rest can pay for, …
        let (third, max) = inflight
            .admit("p", 1_000_000, price, 30_000, 128_000)
            .expect("admitted");
        assert_eq!(max, (240_000 - 60_000) / 10);
        // … and a fourth is refused, while someone else is not.
        assert_eq!(
            inflight.admit("p", 1_000_000, price, 30_000, 128_000).err(),
            Some(Refused::Empty)
        );
        assert!(
            inflight
                .admit("q", 1_000_000, price, 30_000, 128_000)
                .is_ok()
        );
        drop(third);
        drop(second);
        drop(first);
        assert_eq!(inflight.of("p"), (0, 0));

        // A small ask needs only what it asks for.
        assert!(inflight.admit("p", 1, price, 0, 16).is_err());
        let (small, max) = inflight.admit("p", 200, price, 0, 16).expect("admitted");
        assert_eq!((max, inflight.of("p")), (16, (160, 1)));
        drop(small);
        // Nothing left: nothing runs.
        assert_eq!(
            inflight.admit("p", 0, price, 10, 128_000).err(),
            Some(Refused::Empty)
        );

        let held: Vec<_> = (0..MAX_IN_FLIGHT)
            .map(|_| {
                inflight
                    .admit("p", 100_000_000, price, 10, 100)
                    .expect("admitted")
            })
            .collect();
        assert_eq!(
            inflight.admit("p", 100_000_000, price, 10, 100).err(),
            Some(Refused::TooMany)
        );
        drop(held);
        assert_eq!(inflight.of("p"), (0, 0));
    }

    #[tokio::test]
    async fn the_allowance_is_spent_first_and_a_new_month_replaces_it() {
        let store = CreditStore::Memory(Mutex::new(MemoryCredit::default()));
        let account = store.account("p", 5_000_000).await.expect("account");
        assert_eq!(account.balance(None), 5_000_000);
        // The grant is given once.
        assert_eq!(
            store
                .account("p", 9_000_000)
                .await
                .expect("account")
                .granted,
            5_000_000
        );

        let record = |cost| UsageRecord {
            id: ulid::Ulid::generate().to_string(),
            person_id: "p".into(),
            model: "claude-sonnet-5-5".into(),
            usage: Usage::default(),
            cost_micros: cost,
            member_micros: 0,
            estimated: false,
        };
        store
            .debit(&record(1_000_000), None, "2026-11-30")
            .await
            .expect("debit");
        let nov = store
            .open_member_period("p", "2026-11", 5_000_000)
            .await
            .expect("open");
        assert_eq!(nov.balance(Some("2026-11")), 9_000_000);
        // A charge larger than what is left of the allowance takes the rest from the grant.
        store
            .debit(&record(4_500_000), Some("2026-11"), "2026-11-30")
            .await
            .expect("debit");
        let a = store
            .debit(&record(1_500_000), Some("2026-11"), "2026-11-30")
            .await
            .expect("debit");
        assert_eq!((a.member_used, a.used), (5_000_000, 2_000_000));
        assert_eq!(a.balance(Some("2026-11")), 3_000_000);
        assert_eq!(
            store.grant_spent("2026-11-30").await.expect("day"),
            2_000_000
        );
        assert_eq!(store.grant_spent("2026-12-01").await.expect("day"), 0);
        let usage = store.usage("p").await.expect("usage");
        assert_eq!(
            usage.iter().map(|u| u.member_micros).collect::<Vec<_>>(),
            [0, 4_500_000, 500_000]
        );

        // Opening the same month again changes nothing; the next month starts over.
        let again = store
            .open_member_period("p", "2026-11", 5_000_000)
            .await
            .expect("open");
        assert_eq!(again.member_used, 5_000_000);
        let dec = store
            .open_member_period("p", "2026-12", 5_000_000)
            .await
            .expect("open");
        assert_eq!(dec.balance(Some("2026-12")), 8_000_000);
        // Someone who stopped being a member keeps the grant only.
        assert_eq!(dec.balance(None), 3_000_000);
        // The grant can go below zero by one reply, and reads as nothing left.
        let over = store
            .debit(&record(4_000_000), None, "2026-12-01")
            .await
            .expect("debit");
        assert_eq!((over.used, over.grant_left()), (6_000_000, 0));
    }

    #[test]
    fn months_and_days_are_utc() {
        let t = Utc
            .with_ymd_and_hms(2026, 12, 31, 23, 59, 59)
            .single()
            .expect("t");
        assert_eq!(period_of(t), "2026-12");
        assert_eq!(day_of(t), "2026-12-31");
        assert_eq!(
            next_period_start(t).to_rfc3339(),
            "2027-01-01T00:00:00+00:00"
        );
        let t = Utc
            .with_ymd_and_hms(2026, 2, 1, 0, 0, 0)
            .single()
            .expect("t");
        assert_eq!(
            next_period_start(t).to_rfc3339(),
            "2026-03-01T00:00:00+00:00"
        );
    }

    #[test]
    fn upstream_ids_are_stable_and_keyed() {
        let a = Gateway::new(b"one-secret").expect("gateway");
        let b = Gateway::new(b"another-secret").expect("gateway");
        assert_eq!(a.user_id("p-gh-1"), a.user_id("p-gh-1"));
        assert_ne!(a.user_id("p-gh-1"), a.user_id("p-gh-2"));
        assert_ne!(a.user_id("p-gh-1"), b.user_id("p-gh-1"));
        assert!(!a.user_id("p-gh-1").contains("p-gh-1"));
    }

    #[test]
    fn only_known_feature_flags_go_upstream() {
        assert_eq!(
            allowed_betas("interleaved-thinking-2025-05-14, thinking-binding-controls-2026-08-01")
                .as_deref(),
            Some("interleaved-thinking-2025-05-14,thinking-binding-controls-2026-08-01"),
        );
        // A flag the meter knows nothing about is left out; the ones beside it stay.
        assert_eq!(
            allowed_betas("fast-mode-2026-02-01,interleaved-thinking-2025-05-14").as_deref(),
            Some("interleaved-thinking-2025-05-14"),
        );
        assert_eq!(allowed_betas("fast-mode-2026-02-01"), None);
        assert_eq!(allowed_betas(""), None);
        assert_eq!(allowed_betas(" , "), None);
    }

    #[test]
    fn the_key_is_never_printed() {
        let cfg = LlmConfig {
            api_key: Some("sk-ant-secret".into()),
            ..LlmConfig::default()
        };
        assert!(cfg.ready());
        assert!(!format!("{cfg:?}").contains("sk-ant-secret"));
        assert!(
            !LlmConfig {
                api_key: Some("  ".into()),
                ..LlmConfig::default()
            }
            .ready()
        );
    }
}
