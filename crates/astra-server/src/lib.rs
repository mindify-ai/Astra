//! The Astra SaaS backend: identity, shared workspaces (invites), sync relay (per-workspace op log, replay, fan-out, command routing),
//! presence relay and node registry, and the Claude gateway that Astra credit pays through ([`llm`]). It never
//! stores or runs agents and never sees a person's own provider keys; the provider keys it holds are Astra's own
//! (Anthropic for Astra credit, Viorant for Astra Agent on Astra Cloud, [`agent`]).
//!
//! Runtime contract (env): `PORT` (default 8080) or `ASTRA_BIND`; `DATABASE_URL` (unset → in-memory);
//! `ASTRA_DB_MAX_CONNECTIONS` (10); `ASTRA_JWT_SECRET` (required unless `ASTRA_DEV_AUTH=1`; at least
//! [`MIN_JWT_SECRET_BYTES`] bytes of random data, e.g. `openssl rand -base64 48`);
//! `GITHUB_CLIENT_ID` / `GITLAB_CLIENT_ID`; `ASTRA_GITHUB_OAUTH_BASE` / `ASTRA_GITHUB_API_BASE` /
//! `ASTRA_GITLAB_BASE`; `ASTRA_CLERK_ISSUER` or `CLERK_PUBLISHABLE_KEY` (Clerk sign-in), `CLERK_SECRET_KEY`
//! (optional: names and GitHub linking), `ASTRA_CLERK_API_BASE`, `ASTRA_WEB_URL`; `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRO_PRICE_ID`, `STRIPE_AUTOMATIC_TAX`, `STRIPE_TRIAL_DAYS`, `STRIPE_PORTAL_CONFIGURATION_ID`,
//! `ASTRA_STRIPE_API_BASE` (Astra Member); `ASTRA_ANTHROPIC_API_KEY`, `ASTRA_CREDIT_GRANT_USD`,
//! `ASTRA_CREDIT_MEMBER_MONTHLY_USD`, `ASTRA_CREDIT_DAILY_BUDGET_USD`, `ASTRA_ANTHROPIC_API_BASE` (Astra credit);
//! `ASTRA_VIORANT_RUN_KEY`, `ASTRA_AGENT_DAILY_RUNS` (Astra Agent on Astra Cloud);
//! `ASTRA_TYPESAFE_API_KEY`, `ASTRA_DECISIONS_MODEL`, `ASTRA_DECISIONS_DAILY` (topology decisions);
//! `ASTRA_SANDBOX_JOB`, `ASTRA_SANDBOX_RELAY_URL`, `ASTRA_SANDBOX_MIN_LEVEL`, `ASTRA_SANDBOX_IDLE_MINS`,
//! `ASTRA_SANDBOX_SESSION_MINS`, `ASTRA_SANDBOX_DAILY_MINS`, `ASTRA_SANDBOX_TRIAL_DAILY_MINS` (the cloud sandbox);
//! `ASTRA_ALLOWED_ORIGINS` (the desktop app's origins are always allowed); `ASTRA_RATE_LIMIT_PER_MIN`; `ASTRA_PROXY_HOPS` (1); `RUST_LOG`; `ASTRA_LOG_FORMAT=json`;
//! `ASTRA_ADMINS` (optional: person ids who may read [`usage`]);
//! `ASTRA_WEB_DIR` (optional: serve the built web app at `/`, when one service is all of Astra; see [`web`]).

pub mod agent;
pub mod aiobs;
pub mod auth;
pub mod billing;
pub mod clerk;
pub mod decide;
pub mod llm;
pub mod notes;
pub mod pg;
pub mod ratelimit;
pub mod remote;
pub mod sandbox;
pub mod usage;
pub mod web;
pub mod workspaces;
pub mod ws;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_protocol::HlcClock;
use astra_sync::{Hub, MemoryOpLog, OpLog};
use axum::Router;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use tokio::sync::watch;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::TraceLayer;

use crate::auth::{Directory, Jwt, JwtAuthorizer, Providers};

/// Development JWT secret used only with `ASTRA_DEV_AUTH=1` and no `ASTRA_JWT_SECRET`.
pub const DEV_JWT_SECRET: &str = "astra-dev-secret-do-not-use-in-production";

/// The shortest `ASTRA_JWT_SECRET` the relay accepts: an HS256 key must be at least as long as the hash output,
/// 256 bits (RFC 7518 §3.2). Anyone who guesses the secret can mint a session for any person.
pub const MIN_JWT_SECRET_BYTES: usize = 32;

/// Server configuration.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    pub database_url: Option<String>,
    pub db_max_connections: u32,
    pub jwt_secret: Option<String>,
    pub dev_auth: bool,
    pub providers: Providers,
    /// Astra membership through Clerk (`/v1/auth/clerk/*`).
    pub clerk: clerk::ClerkConfig,
    /// Astra Member through Stripe (`/v1/billing/*`).
    pub stripe: billing::StripeConfig,
    /// Astra credit and the Claude gateway (`/v1/credit`, `/v1/llm/*`).
    pub llm: llm::LlmConfig,
    /// Astra Agent on Astra Cloud (`/v1/agent/*`).
    pub agent: agent::AgentConfig,
    /// Topology decisions by a decision model (`/v1/decisions`).
    pub decide: decide::DecideConfig,
    /// The cloud sandbox (`/v1/sandbox/*`).
    pub sandbox: sandbox::SandboxConfig,
    /// `None` = no CORS origins (or `*` in dev auth mode); `Some(list)` = exactly these.
    pub allowed_origins: Option<Vec<String>>,
    pub rate_limit_per_min: u32,
    /// Proxies in front of the relay that append to `X-Forwarded-For` (`ASTRA_PROXY_HOPS`): 1 for Cloud Run
    /// directly, 2 behind a Google load balancer. The rate limiter keys on the address the outermost one saw.
    pub proxy_hops: usize,
    /// The web app's address (`ASTRA_WEB_URL`), for the desktop's Clerk sign-in; else the first allowed origin.
    pub web_url: Option<String>,
    /// The relay's public base URL (`ASTRA_PUBLIC_URL`), for the OAuth callback; else taken from the request.
    pub public_url: Option<String>,
    /// WebSocket ping interval.
    pub ping_interval: Duration,
    /// The built web app (`ASTRA_WEB_DIR`), served at `/` with the relay's own paths kept; `None` = API only.
    pub web_dir: Option<PathBuf>,
    /// `ASTRA_DISABLE_INVITES`: refuse to create or accept workspace invites (existing members keep syncing).
    pub disable_invites: bool,
    /// `ASTRA_ADMINS`: the person ids who may read how Astra is used (`/v1/admin/usage`). Empty: nobody.
    pub admins: Vec<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            bind: SocketAddr::from(([0, 0, 0, 0], 8080)),
            database_url: None,
            db_max_connections: 10,
            jwt_secret: None,
            dev_auth: false,
            providers: Providers::default(),
            clerk: clerk::ClerkConfig::default(),
            stripe: billing::StripeConfig::default(),
            llm: llm::LlmConfig::default(),
            agent: agent::AgentConfig::default(),
            decide: decide::DecideConfig::default(),
            sandbox: sandbox::SandboxConfig::default(),
            allowed_origins: None,
            rate_limit_per_min: 600,
            proxy_hops: 1,
            public_url: None,
            web_url: None,
            ping_interval: Duration::from_secs(25),
            web_dir: None,
            disable_invites: false,
            admins: Vec::new(),
        }
    }
}

/// Startup errors.
#[derive(Debug, thiserror::Error)]
pub enum StartupError {
    #[error("ASTRA_JWT_SECRET is required (set ASTRA_DEV_AUTH=1 for local development)")]
    MissingJwtSecret,
    #[error(
        "ASTRA_JWT_SECRET must be at least {MIN_JWT_SECRET_BYTES} bytes of random data (e.g. `openssl rand -base64 48`)"
    )]
    WeakJwtSecret,
    #[error("ASTRA_JWT_SECRET is the public development secret; generate a random one")]
    DevJwtSecretInProduction,
    #[error(
        "ASTRA_DEV_AUTH=1 is for local development only and is refused with {0}: it lets anyone mint a session"
    )]
    DevAuthInProduction(&'static str),
    #[error("database: {0}")]
    Database(#[from] sqlx::Error),
    #[error("migrations: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("http client: {0}")]
    Http(String),
    #[error("jwt: {0}")]
    Jwt(#[from] jsonwebtoken::errors::Error),
}

/// Refuses developer sign-in where it could be reached by real users: on Cloud Run (`K_SERVICE` is set) or
/// with a real database (`DATABASE_URL`). `POST /v1/auth/dev-token` mints a session for any name, and without
/// `ASTRA_JWT_SECRET` sessions are signed with the public [`DEV_JWT_SECRET`]. Called by the binary at startup;
/// tests that build state directly may still combine dev auth with Postgres.
pub fn check_dev_auth(
    dev_auth: bool,
    database_url: Option<&str>,
    cloud_run_service: Option<&str>,
) -> Result<(), StartupError> {
    if !dev_auth {
        return Ok(());
    }
    if cloud_run_service.is_some_and(|s| !s.is_empty()) {
        return Err(StartupError::DevAuthInProduction("K_SERVICE (Cloud Run)"));
    }
    if database_url.is_some_and(|u| !u.is_empty()) {
        return Err(StartupError::DevAuthInProduction("DATABASE_URL"));
    }
    Ok(())
}

/// The secret sessions are signed with. Outside dev auth it must be set, at least [`MIN_JWT_SECRET_BYTES`] long
/// and not the public [`DEV_JWT_SECRET`]: a short or known secret lets anyone forge a session. Dev auth without
/// a secret falls back to [`DEV_JWT_SECRET`], which is safe only because dev auth already lets anyone sign in.
pub fn jwt_secret(configured: Option<&str>, dev_auth: bool) -> Result<String, StartupError> {
    match configured.filter(|s| !s.is_empty()) {
        Some(s) if dev_auth => Ok(s.to_string()),
        Some(DEV_JWT_SECRET) => Err(StartupError::DevJwtSecretInProduction),
        Some(s) if s.len() < MIN_JWT_SECRET_BYTES => Err(StartupError::WeakJwtSecret),
        Some(s) => Ok(s.to_string()),
        None if dev_auth => {
            tracing::warn!(
                "ASTRA_DEV_AUTH=1 without ASTRA_JWT_SECRET: using the development secret"
            );
            Ok(DEV_JWT_SECRET.to_string())
        }
        None => Err(StartupError::MissingJwtSecret),
    }
}

/// Shared handler state.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ServerConfig>,
    pub hub: Arc<Hub>,
    pub jwt: Jwt,
    pub db: Option<sqlx::PgPool>,
    pub directory: Arc<Directory>,
    pub clock: Arc<Mutex<HlcClock>>,
    pub http: reqwest::Client,
    pub shutdown: watch::Receiver<bool>,
    pub limiter: Arc<ratelimit::Limiter>,
    /// Redirect-flow one-time codes waiting to be traded in.
    pub oauth: Arc<auth::PendingCodes>,
    /// The Clerk instance's public keys, cached.
    pub clerk_keys: Arc<clerk::ClerkKeys>,
    /// Who subscribed to Astra Member.
    pub billing: Arc<billing::BillingStore>,
    /// Paces asking Stripe about people whose stored membership may be out of date.
    pub reconciler: Arc<billing::Reconciler>,
    /// What Stripe last said of each membership price.
    pub prices: Arc<billing::PriceChecks>,
    /// Computers offering remote access, and phones dialing them (in process).
    pub remote: Arc<remote::RemoteRegistry>,
    /// What each person has left of their Astra credit.
    pub credit: Arc<llm::CreditStore>,
    /// The Claude gateway: its client, and the requests that are running.
    pub llm: Arc<llm::Gateway>,
    /// Astra Agent runs that are going, and the limits on them.
    pub agent: Arc<agent::AgentRuns>,
    /// The decision model's client, and the limits on asking it.
    pub decisions: Arc<decide::Decisions>,
    /// Cloud sandboxes that are going, and what each person has used today.
    pub sandboxes: Arc<sandbox::Sandboxes>,
    /// Notes shared with people outside their workspace, as reduced from the op log.
    pub shared_notes: Arc<notes::SharedNotes>,
}

/// Build the state: connect + migrate Postgres (or fall back to memory), set up auth.
pub async fn build_state(
    config: ServerConfig,
    shutdown: watch::Receiver<bool>,
) -> Result<AppState, StartupError> {
    let secret = jwt_secret(config.jwt_secret.as_deref(), config.dev_auth)?;
    let jwt = Jwt::new(secret.as_bytes())?;
    let (log, db, directory, billing, credit): (
        Arc<dyn OpLog>,
        Option<sqlx::PgPool>,
        Directory,
        billing::BillingStore,
        llm::CreditStore,
    ) = match &config.database_url {
        Some(url) if !url.is_empty() => {
            let pool = sqlx::postgres::PgPoolOptions::new()
                .max_connections(config.db_max_connections)
                .acquire_timeout(Duration::from_secs(10))
                .connect(url)
                .await?;
            pg::migrate(&pool).await?;
            tracing::info!("using Postgres");
            (
                Arc::new(pg::PgOpLog::new(pool.clone())),
                Some(pool.clone()),
                Directory::Postgres(pool.clone()),
                billing::BillingStore::Postgres(pool.clone()),
                llm::CreditStore::Postgres(pool),
            )
        }
        _ => {
            tracing::warn!(
                "DATABASE_URL is not set: using the in-memory backend (data is lost on restart)"
            );
            (
                Arc::new(MemoryOpLog::new()),
                None,
                Directory::Memory(Mutex::new(auth::MemoryDirectory::default())),
                billing::BillingStore::Memory(Mutex::new(Default::default())),
                llm::CreditStore::Memory(Mutex::new(Default::default())),
            )
        }
    };
    let directory = Arc::new(directory);
    let billing = Arc::new(billing);
    let hub = Hub::new(
        log,
        Arc::new(JwtAuthorizer {
            directory: directory.clone(),
            jwt: jwt.clone(),
            // Syncing is for Astra Members wherever this relay sells the membership.
            members: config.stripe.checkout_ready().then(|| billing.clone()),
        }),
    );
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| StartupError::Http(e.to_string()))?;
    let limiter = Arc::new(ratelimit::Limiter::new(config.rate_limit_per_min));
    let gateway = llm::Gateway::new(secret.as_bytes()).map_err(StartupError::Http)?;
    if config.llm.ready() {
        tracing::info!(
            grant_micros = config.llm.grant_micros,
            member_monthly_micros = config.llm.member_monthly_micros,
            daily_budget_micros = ?config.llm.daily_budget_micros,
            "Astra credit is on"
        );
    }
    let agent_runs = agent::AgentRuns::new().map_err(StartupError::Http)?;
    if config.agent.ready() {
        tracing::info!(
            daily_runs = ?config.agent.daily_runs,
            "Astra Agent on Astra Cloud is on"
        );
    }
    let decisions = decide::Decisions::new().map_err(StartupError::Http)?;
    if config.decide.ready() {
        tracing::info!(
            model = %config.decide.model,
            daily = ?config.decide.daily,
            "topology decisions by a decision model are on"
        );
    }
    let sandboxes = sandbox::Sandboxes::new().map_err(StartupError::Http)?;
    if config.sandbox.ready() {
        tracing::info!(
            min_level = ?config.sandbox.min_level,
            idle_mins = config.sandbox.idle_mins,
            daily_mins = ?config.sandbox.daily_mins,
            "the cloud sandbox is on"
        );
    }
    Ok(AppState {
        config: Arc::new(config),
        hub,
        jwt,
        db,
        directory,
        clock: Arc::new(auth::server_clock()),
        http,
        shutdown,
        limiter,
        oauth: Arc::new(auth::PendingCodes::default()),
        clerk_keys: Arc::new(clerk::ClerkKeys::default()),
        billing,
        reconciler: Arc::new(billing::Reconciler::default()),
        prices: Arc::new(billing::PriceChecks::default()),
        remote: Arc::new(remote::RemoteRegistry::default()),
        credit: Arc::new(credit),
        llm: Arc::new(gateway),
        agent: Arc::new(agent_runs),
        decisions: Arc::new(decisions),
        sandboxes: Arc::new(sandboxes),
        shared_notes: Arc::new(notes::SharedNotes::default()),
    })
}

async fn healthz() -> &'static str {
    "ok"
}

async fn readyz(State(state): State<AppState>) -> impl IntoResponse {
    match &state.db {
        None => (StatusCode::OK, "ok"),
        Some(pool) => match sqlx::query("SELECT 1").execute(pool).await {
            Ok(_) => (StatusCode::OK, "ok"),
            Err(e) => {
                tracing::warn!(error = %e, "readiness check failed");
                (StatusCode::SERVICE_UNAVAILABLE, "database unavailable")
            }
        },
    }
}

/// Origins of the desktop app's webview (macOS/Linux, Windows, Windows with `useHttpsScheme`). The desktop app
/// signs in through the same device-flow endpoints as the web app, so these are always allowed.
pub const DESKTOP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

fn cors(config: &ServerConfig) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);
    let desktop = DESKTOP_ORIGINS.iter().map(|o| HeaderValue::from_static(o));
    match &config.allowed_origins {
        Some(list) => {
            let origins: Vec<HeaderValue> = list
                .iter()
                .filter_map(|o| HeaderValue::from_str(o.trim()).ok())
                .chain(desktop)
                .collect();
            base.allow_origin(AllowOrigin::list(origins))
        }
        None if config.dev_auth => base.allow_origin(AllowOrigin::any()),
        None => base.allow_origin(AllowOrigin::list(desktop)),
    }
}

/// The HTTP router.
pub fn router(state: AppState) -> Router {
    let limited = Router::new()
        .route("/v1/sync", get(ws::sync_handler))
        .route("/v1/auth/dev-token", post(auth::dev_token))
        .route("/v1/auth/device/start", post(auth::device_start))
        .route("/v1/auth/device/poll", post(auth::device_poll))
        .route("/v1/auth/redirect/start", post(auth::redirect_start))
        .route(auth::CALLBACK_PATH, get(auth::redirect_callback))
        .route("/v1/auth/redirect/exchange", post(auth::redirect_exchange))
        .route("/v1/auth/clerk/exchange", post(clerk::exchange))
        .route("/v1/auth/clerk/handoff", post(clerk::handoff))
        .route("/v1/auth/clerk/begin", get(clerk::begin))
        .route("/v1/me", get(auth::me))
        .route("/v1/admin/usage", get(usage::usage))
        .route("/v1/workspaces", get(workspaces::list))
        .route("/v1/workspaces/switch", post(workspaces::switch))
        .route("/v1/invites", post(workspaces::create))
        .route("/v1/invites/preview", post(workspaces::preview))
        .route("/v1/invites/revoke", post(workspaces::revoke))
        .route("/v1/invites/accept", post(workspaces::accept))
        .route("/v1/shared/note", get(notes::read))
        .route(
            "/v1/shared/note/ops",
            post(notes::write).layer(DefaultBodyLimit::max(notes::MAX_BODY_BYTES)),
        )
        .route("/v1/billing/checkout", post(billing::checkout))
        .route("/v1/billing/portal", post(billing::portal))
        .route("/v1/billing/begin", get(billing::begin))
        .route("/v1/billing/offer", get(billing::offer))
        .route("/v1/billing/done", get(billing::done))
        .route("/v1/billing/webhook", post(billing::webhook))
        .route("/v1/credit", get(llm::credit))
        .route("/v1/credit/offer", get(llm::offer))
        .route("/v1/llm/token", post(llm::token))
        .route(
            "/v1/llm/anthropic/v1/messages",
            post(llm::messages).layer(DefaultBodyLimit::max(llm::MAX_BODY_BYTES)),
        )
        .route("/v1/agent", get(agent::hosted))
        .route(
            "/v1/agent/run",
            post(agent::run).layer(DefaultBodyLimit::max(agent::MAX_TASK_BYTES + 16 * 1024)),
        )
        .route(
            "/v1/agent/model",
            post(decide::route_model)
                .layer(DefaultBodyLimit::max(decide::MAX_GOAL_BYTES + 8 * 1024)),
        )
        .route(
            "/v1/agent/compact",
            post(decide::route_compact)
                .layer(DefaultBodyLimit::max(decide::MAX_GOAL_BYTES + 8 * 1024)),
        )
        .route(
            "/v1/decisions",
            get(decide::offered)
                .post(decide::decide)
                .layer(DefaultBodyLimit::max(decide::MAX_GOAL_BYTES + 32 * 1024)),
        )
        .route("/v1/sandbox", get(sandbox::status))
        .route("/v1/sandbox/start", post(sandbox::start))
        .route("/v1/sandbox/stop", post(sandbox::stop))
        .route("/v1/remote/hosts", get(remote::hosts))
        .route("/v1/remote/listen", get(remote::listen))
        .route("/v1/remote/dial", get(remote::dial))
        .route("/v1/remote/accept", get(remote::accept))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            ratelimit::middleware,
        ));
    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .merge(limited);
    // One service for all of Astra: everything that isn't the relay's is the web app.
    let app = match &state.config.web_dir {
        Some(dir) => app.fallback_service(web::router(dir)),
        None => app,
    };
    app.layer(cors(&state.config))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// Serve on `listener` until `shutdown` flips to true; open WebSockets get a normal close frame.
pub async fn serve(
    listener: tokio::net::TcpListener,
    state: AppState,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    if state.config.stripe.checkout_ready() {
        tokio::spawn(billing::check_prices(state.clone()));
    }
    let app = router(state).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            while !*shutdown.borrow() {
                if shutdown.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jwt_secrets_must_be_long_and_not_the_dev_secret() {
        let strong = "k".repeat(MIN_JWT_SECRET_BYTES);
        assert_eq!(jwt_secret(Some(&strong), false).ok(), Some(strong.clone()));
        let short = "k".repeat(MIN_JWT_SECRET_BYTES - 1);
        assert!(matches!(
            jwt_secret(Some(&short), false),
            Err(StartupError::WeakJwtSecret)
        ));
        assert!(matches!(
            jwt_secret(Some("x"), false),
            Err(StartupError::WeakJwtSecret)
        ));
        assert!(matches!(
            jwt_secret(Some(DEV_JWT_SECRET), false),
            Err(StartupError::DevJwtSecretInProduction)
        ));
        assert!(matches!(
            jwt_secret(None, false),
            Err(StartupError::MissingJwtSecret)
        ));
        assert!(matches!(
            jwt_secret(Some(""), false),
            Err(StartupError::MissingJwtSecret)
        ));
        // Dev auth (refused in production by `check_dev_auth`) takes any secret, or falls back to the public one.
        assert_eq!(jwt_secret(Some("x"), true).ok().as_deref(), Some("x"));
        assert_eq!(jwt_secret(None, true).ok().as_deref(), Some(DEV_JWT_SECRET));
    }

    #[test]
    fn dev_auth_is_refused_in_production() {
        assert!(check_dev_auth(false, Some("postgres://x"), Some("astra-relay")).is_ok());
        assert!(check_dev_auth(true, None, None).is_ok());
        assert!(check_dev_auth(true, Some(""), Some("")).is_ok());
        assert!(matches!(
            check_dev_auth(true, None, Some("astra-relay")),
            Err(StartupError::DevAuthInProduction(_))
        ));
        assert!(matches!(
            check_dev_auth(true, Some("postgres://x"), None),
            Err(StartupError::DevAuthInProduction(_))
        ));
    }
}
