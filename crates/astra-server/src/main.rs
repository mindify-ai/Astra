//! `astra-server`: the Astra SaaS backend. Configuration comes from the environment (see the crate docs).

use std::net::SocketAddr;
use std::time::Duration;

use anyhow::Context;
use astra_server::ServerConfig;
use astra_server::agent::AgentConfig;
use astra_server::auth::Providers;
use astra_server::billing::StripeConfig;
use astra_server::clerk::{ClerkConfig, issuer_from_publishable_key};
use astra_server::decide::{self, DecideConfig};
use astra_server::llm::{self, LlmConfig};
use astra_server::sandbox::{self, SandboxConfig};
use clap::{ArgAction, Parser};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(
    name = "astra-server",
    version,
    about = "Astra sync relay and identity server"
)]
struct Cli {
    /// Full bind address (overrides PORT).
    #[arg(long, env = "ASTRA_BIND")]
    bind: Option<SocketAddr>,
    /// Port to listen on, on 0.0.0.0.
    #[arg(long, env = "PORT", default_value_t = 8080)]
    port: u16,
    /// Postgres URL; unset uses the in-memory backend.
    #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
    database_url: Option<String>,
    #[arg(long, env = "ASTRA_DB_MAX_CONNECTIONS", default_value_t = 10)]
    db_max_connections: u32,
    #[arg(long, env = "ASTRA_JWT_SECRET", hide_env_values = true)]
    jwt_secret: Option<String>,
    /// Enable `POST /v1/auth/dev-token` and permissive CORS.
    /// Accepts `1`/`0`, `true`/`false`, `yes`/`no`, `on`/`off` from the environment.
    #[arg(long, env = "ASTRA_DEV_AUTH", action = ArgAction::SetTrue, value_parser = clap::builder::BoolishValueParser::new())]
    dev_auth: bool,
    #[arg(long, env = "GITHUB_CLIENT_ID")]
    github_client_id: Option<String>,
    /// The GitHub OAuth app's client secret: enables one-click sign-in (the redirect flow). Without it the apps
    /// use the device flow.
    #[arg(long, env = "GITHUB_CLIENT_SECRET", hide_env_values = true)]
    github_client_secret: Option<String>,
    #[arg(long, env = "GITLAB_CLIENT_ID")]
    gitlab_client_id: Option<String>,
    #[arg(
        long,
        env = "ASTRA_GITHUB_OAUTH_BASE",
        default_value = "https://github.com"
    )]
    github_oauth_base: String,
    #[arg(
        long,
        env = "ASTRA_GITHUB_API_BASE",
        default_value = "https://api.github.com"
    )]
    github_api_base: String,
    #[arg(long, env = "ASTRA_GITLAB_BASE", default_value = "https://gitlab.com")]
    gitlab_base: String,
    /// Clerk sign-in: the instance's Frontend API URL (`https://clerk.example.com`). Unset: derived from
    /// `CLERK_PUBLISHABLE_KEY`; neither set: `/v1/auth/clerk/*` answers `notConfigured`.
    #[arg(long, env = "ASTRA_CLERK_ISSUER")]
    clerk_issuer: Option<String>,
    /// The Clerk publishable key (public), to derive the issuer from.
    #[arg(long, env = "CLERK_PUBLISHABLE_KEY")]
    clerk_publishable_key: Option<String>,
    /// The Clerk secret key (server-side only): reads each person's name and verified GitHub account.
    #[arg(long, env = "CLERK_SECRET_KEY", hide_env_values = true)]
    clerk_secret_key: Option<String>,
    #[arg(
        long,
        env = "ASTRA_CLERK_API_BASE",
        default_value = "https://api.clerk.com"
    )]
    clerk_api_base: String,
    /// Astra Member: the Stripe secret key (server-side only). Unset: `/v1/billing/*` answers `notConfigured`.
    #[arg(long, env = "STRIPE_SECRET_KEY", hide_env_values = true)]
    stripe_secret_key: Option<String>,
    /// The Stripe webhook endpoint's signing secret (`whsec_…`) for `/v1/billing/webhook`.
    #[arg(long, env = "STRIPE_WEBHOOK_SECRET", hide_env_values = true)]
    stripe_webhook_secret: Option<String>,
    /// The Astra Member price (`price_…`, US$10 a month, recurring).
    #[arg(long, env = "STRIPE_PRO_PRICE_ID")]
    stripe_pro_price_id: Option<String>,

    /// The Astra Member Pro price (US$20 a month). Unset: Pro is not sold.
    #[arg(long, env = "STRIPE_MEMBER_PRO_PRICE_ID")]
    stripe_member_pro_price_id: Option<String>,

    /// The Astra Member Max price (US$100 a month). Unset: Max is not sold.
    #[arg(long, env = "STRIPE_MEMBER_MAX_PRICE_ID")]
    stripe_member_max_price_id: Option<String>,
    /// Stripe Tax on Astra Member (Checkout and renewals). Only once the Stripe account's tax settings are complete.
    /// Accepts `1`/`0`, `true`/`false`, `yes`/`no`, `on`/`off` from the environment.
    #[arg(long, env = "STRIPE_AUTOMATIC_TAX", action = ArgAction::SetTrue, value_parser = clap::builder::BoolishValueParser::new())]
    stripe_automatic_tax: bool,
    /// The free trial, in days, that Checkout gives someone who has never subscribed. `0` turns it off.
    #[arg(long, env = "STRIPE_TRIAL_DAYS", default_value_t = astra_server::billing::DEFAULT_TRIAL_DAYS)]
    stripe_trial_days: u32,
    /// The billing portal settings for Astra Member (`bpc_…`). Unset: the Stripe account's default portal.
    #[arg(long, env = "STRIPE_PORTAL_CONFIGURATION_ID")]
    stripe_portal_configuration_id: Option<String>,
    #[arg(
        long,
        env = "ASTRA_STRIPE_API_BASE",
        default_value = "https://api.stripe.com"
    )]
    stripe_api_base: String,
    /// Astra credit: Astra's own Anthropic API key (server-side only), which pays for the requests an agent
    /// makes on Astra credit. Unset: `/v1/credit` and `/v1/llm/*` answer `notConfigured`.
    #[arg(long, env = "ASTRA_ANTHROPIC_API_KEY", hide_env_values = true)]
    anthropic_api_key: Option<String>,
    #[arg(
        long,
        env = "ASTRA_ANTHROPIC_API_BASE",
        default_value = "https://api.anthropic.com"
    )]
    anthropic_api_base: String,
    /// US dollars of credit a new account gets, once. `0` gives none.
    #[arg(long, env = "ASTRA_CREDIT_GRANT_USD", default_value_t = llm::DEFAULT_GRANT_USD)]
    credit_grant_usd: f64,
    /// US dollars of credit an Astra Member gets each calendar month (UTC). `0` gives none.
    #[arg(long, env = "ASTRA_CREDIT_MEMBER_MONTHLY_USD", default_value_t = llm::DEFAULT_MEMBER_MONTHLY_USD)]
    credit_member_monthly_usd: f64,
    /// US dollars of credit an Astra Member on Pro gets each calendar month (UTC). `0` gives none.
    #[arg(long, env = "ASTRA_CREDIT_PRO_MONTHLY_USD", default_value_t = llm::DEFAULT_PRO_MONTHLY_USD)]
    credit_pro_monthly_usd: f64,
    /// US dollars of credit an Astra Member on Max gets each calendar month (UTC). `0` gives none.
    #[arg(long, env = "ASTRA_CREDIT_MAX_MONTHLY_USD", default_value_t = llm::DEFAULT_MAX_MONTHLY_USD)]
    credit_max_monthly_usd: f64,
    /// The most all one-time grants together may spend in a day (UTC), in US dollars. Past it only a member's
    /// allowance pays, until the next day. `0` stops grants being spent at all. Unset: no limit.
    #[arg(long, env = "ASTRA_CREDIT_DAILY_BUDGET_USD")]
    credit_daily_budget_usd: Option<f64>,
    /// Astra Agent on Astra Cloud: Astra's own Viorant run key (server-side only), for the hosted agent at the
    /// fixed `agent::ENDPOINT`. Unset: `/v1/agent/*` answer `notConfigured`.
    #[arg(long, env = "ASTRA_VIORANT_RUN_KEY", hide_env_values = true)]
    viorant_run_key: Option<String>,
    /// The most Astra Agent runs all people together may start in a day (UTC). Unset: no cap.
    #[arg(long, env = "ASTRA_AGENT_DAILY_RUNS")]
    agent_daily_runs: Option<u32>,
    /// Topology decisions: Astra's own TypeSafe key (server-side only), for the decision model at the fixed
    /// `decide::ENDPOINT`. Unset: `/v1/decisions` answers `notConfigured` and runner nodes decide by their rules.
    #[arg(long, env = "ASTRA_TYPESAFE_API_KEY", hide_env_values = true)]
    typesafe_api_key: Option<String>,
    /// The decision model to ask.
    #[arg(long, env = "ASTRA_DECISIONS_MODEL", default_value = decide::MODEL)]
    decisions_model: String,
    /// The most topology decisions all people together may ask for in a day (UTC). Unset: no cap.
    #[arg(long, env = "ASTRA_DECISIONS_DAILY")]
    decisions_daily: Option<u32>,
    /// The cloud sandbox: the Cloud Run job that runs `astrad` for one person
    /// (`projects/<project>/locations/<region>/jobs/<job>`). Unset: no cloud sandbox here.
    #[arg(long, env = "ASTRA_SANDBOX_JOB")]
    sandbox_job: Option<String>,
    /// The relay's address as a sandbox reaches it (`https://sync.example.com`). Unset: `ASTRA_PUBLIC_URL`.
    #[arg(long, env = "ASTRA_SANDBOX_RELAY_URL")]
    sandbox_relay_url: Option<String>,
    /// The lowest Astra Member plan that includes the sandbox: `sync`, `pro` or `max`.
    #[arg(long, env = "ASTRA_SANDBOX_MIN_LEVEL", default_value = "sync")]
    sandbox_min_level: String,
    /// A sandbox stops itself after this many minutes with nothing working.
    #[arg(long, env = "ASTRA_SANDBOX_IDLE_MINS", default_value_t = 15)]
    sandbox_idle_mins: u32,
    /// The longest one sandbox run lasts, in minutes.
    #[arg(long, env = "ASTRA_SANDBOX_SESSION_MINS", default_value_t = 240)]
    sandbox_session_mins: u32,
    /// Sandbox minutes a day (UTC) for Sync, Pro and Max.
    #[arg(long, env = "ASTRA_SANDBOX_DAILY_MINS", default_value = "60,180,720")]
    sandbox_daily_mins: String,
    /// Sandbox minutes a day on the no-card trial; 0 leaves the trial out.
    #[arg(long, env = "ASTRA_SANDBOX_TRIAL_DAILY_MINS", default_value_t = 30)]
    sandbox_trial_daily_mins: u32,
    /// Comma-separated CORS origins.
    #[arg(long, env = "ASTRA_ALLOWED_ORIGINS")]
    allowed_origins: Option<String>,
    /// The relay's public URL (`https://sync.example.com`), for the GitHub callback
    /// (`<url>/v1/auth/redirect/callback`). Unset: taken from each request's host.
    #[arg(long, env = "ASTRA_PUBLIC_URL")]
    public_url: Option<String>,
    /// The web app's URL (`https://app.example.com`), where the desktop app's Clerk sign-in finishes. Unset:
    /// the first of `ASTRA_ALLOWED_ORIGINS`.
    #[arg(long, env = "ASTRA_WEB_URL")]
    web_url: Option<String>,
    /// The built web app (`apps/web/dist`) to serve at `/`, when this one service is all of Astra (a
    /// `*.cloud.run` custom URL). Unset: the relay's API only.
    #[arg(long, env = "ASTRA_WEB_DIR")]
    web_dir: Option<std::path::PathBuf>,
    #[arg(long, env = "ASTRA_RATE_LIMIT_PER_MIN", default_value_t = 600)]
    rate_limit_per_min: u32,
    /// Proxies that append to `X-Forwarded-For`: 1 for Cloud Run directly, 2 behind a Google load balancer.
    #[arg(long, env = "ASTRA_PROXY_HOPS", default_value_t = 1)]
    proxy_hops: usize,
    /// Blocks invite creation, preview and acceptance with 403 `invitesDisabled`. Owners can still revoke links.
    /// Existing members keep syncing. Accepts `1`/`0`, `true`/`false`, `yes`/`no`, `on`/`off`.
    #[arg(long, env = "ASTRA_DISABLE_INVITES", action = ArgAction::SetTrue, value_parser = clap::builder::BoolishValueParser::new())]
    disable_invites: bool,
    /// Comma-separated person ids (`p-gh-<login>`, `p-ck-<id>`) who may read how Astra is used
    /// (`/v1/admin/usage`, the web app's Usage screen). Unset: nobody.
    #[arg(long, env = "ASTRA_ADMINS", value_delimiter = ',')]
    admins: Vec<String>,
    /// `json` for JSON logs (Cloud Logging).
    #[arg(long, env = "ASTRA_LOG_FORMAT")]
    log_format: Option<String>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,tower_http=info"));
    if cli.log_format.as_deref() == Some("json") {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .with_current_span(false)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }

    astra_server::check_dev_auth(
        cli.dev_auth,
        cli.database_url.as_deref(),
        std::env::var("K_SERVICE").ok().as_deref(),
    )
    .context("startup refused")?;
    let config = ServerConfig {
        bind: cli
            .bind
            .unwrap_or_else(|| SocketAddr::from(([0, 0, 0, 0], cli.port))),
        database_url: cli.database_url,
        db_max_connections: cli.db_max_connections,
        jwt_secret: cli.jwt_secret,
        dev_auth: cli.dev_auth,
        providers: Providers {
            github_client_id: cli.github_client_id,
            github_client_secret: cli.github_client_secret,
            gitlab_client_id: cli.gitlab_client_id,
            github_oauth_base: cli.github_oauth_base.trim_end_matches('/').into(),
            github_api_base: cli.github_api_base.trim_end_matches('/').into(),
            gitlab_base: cli.gitlab_base.trim_end_matches('/').into(),
        },
        clerk: ClerkConfig {
            issuer: cli.clerk_issuer.filter(|s| !s.is_empty()).or_else(|| {
                cli.clerk_publishable_key
                    .as_deref()
                    .and_then(issuer_from_publishable_key)
            }),
            secret_key: cli.clerk_secret_key,
            api_base: cli.clerk_api_base.trim_end_matches('/').into(),
        },
        stripe: StripeConfig {
            secret_key: cli.stripe_secret_key,
            webhook_secret: cli.stripe_webhook_secret,
            pro_price_id: cli.stripe_pro_price_id,
            member_pro_price_id: cli.stripe_member_pro_price_id,
            member_max_price_id: cli.stripe_member_max_price_id,
            automatic_tax: cli.stripe_automatic_tax,
            trial_days: cli.stripe_trial_days,
            portal_configuration: cli.stripe_portal_configuration_id,
            api_base: cli.stripe_api_base.trim_end_matches('/').into(),
        },
        llm: LlmConfig {
            api_key: cli.anthropic_api_key,
            api_base: cli.anthropic_api_base.trim_end_matches('/').into(),
            grant_micros: llm::usd_to_micros(cli.credit_grant_usd),
            member_monthly_micros: llm::usd_to_micros(cli.credit_member_monthly_usd),
            pro_monthly_micros: llm::usd_to_micros(cli.credit_pro_monthly_usd),
            max_monthly_micros: llm::usd_to_micros(cli.credit_max_monthly_usd),
            daily_budget_micros: cli.credit_daily_budget_usd.map(llm::usd_to_micros),
        },
        agent: AgentConfig {
            run_key: cli.viorant_run_key,
            daily_runs: cli.agent_daily_runs,
            ..AgentConfig::default()
        },
        decide: DecideConfig {
            api_key: cli.typesafe_api_key,
            model: match cli.decisions_model.trim() {
                "" => decide::MODEL.into(),
                m => m.into(),
            },
            daily: cli.decisions_daily,
            ..DecideConfig::default()
        },
        sandbox: {
            let defaults = SandboxConfig::default();
            let job = cli.sandbox_job.filter(|j| !j.trim().is_empty());
            if let Some(j) = job.as_deref().filter(|j| !sandbox::job_name_ok(j.trim())) {
                anyhow::bail!(
                    "ASTRA_SANDBOX_JOB must be projects/<project>/locations/<region>/jobs/<job>, not {j}"
                );
            }
            SandboxConfig {
                job,
                relay_url: cli.sandbox_relay_url.filter(|u| !u.trim().is_empty()),
                min_level: match cli.sandbox_min_level.trim() {
                    "" | "sync" => astra_protocol::PlanLevel::Sync,
                    "pro" => astra_protocol::PlanLevel::Pro,
                    "max" => astra_protocol::PlanLevel::Max,
                    other => anyhow::bail!("ASTRA_SANDBOX_MIN_LEVEL must be sync, pro or max, not {other}"),
                },
                idle_mins: cli.sandbox_idle_mins,
                session_mins: cli.sandbox_session_mins,
                daily_mins: sandbox::parse_daily_mins(&cli.sandbox_daily_mins).ok_or_else(|| {
                    anyhow::anyhow!(
                        "ASTRA_SANDBOX_DAILY_MINS must be three numbers that never go down, like 60,180,720"
                    )
                })?,
                trial_daily_mins: cli.sandbox_trial_daily_mins,
                ..defaults
            }
        },
        allowed_origins: cli.allowed_origins.map(|s| {
            s.split(',')
                .map(|o| o.trim().to_string())
                .filter(|o| !o.is_empty())
                .collect()
        }),
        rate_limit_per_min: cli.rate_limit_per_min,
        proxy_hops: cli.proxy_hops,
        public_url: cli.public_url,
        web_url: cli.web_url.filter(|s| !s.is_empty()),
        web_dir: cli.web_dir.filter(|d| !d.as_os_str().is_empty()),
        disable_invites: cli.disable_invites,
        admins: cli
            .admins
            .iter()
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
            .collect(),
        ..ServerConfig::default()
    };
    let bind = config.bind;
    let (tx, rx) = tokio::sync::watch::channel(false);
    let state = astra_server::build_state(config, rx.clone())
        .await
        .context("startup failed")?;
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .with_context(|| format!("bind {bind}"))?;
    tracing::info!(%bind, "astra-server listening");

    tokio::spawn(async move {
        shutdown_signal().await;
        tracing::info!("shutting down");
        let _ = tx.send(true);
        // Cloud Run allows ~10 s after SIGTERM.
        tokio::time::sleep(Duration::from_secs(9)).await;
        tracing::warn!("forcing exit after grace period");
        std::process::exit(0);
    });
    astra_server::serve(listener, state, rx).await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
}
