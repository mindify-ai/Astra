//! Astra Member (US$10 a month: syncing through the relay, remote access and monitoring) through Stripe. The wire tier is still `pro`.
//!
//! - `POST /v1/billing/checkout` starts a Stripe Checkout session for the signed-in person (subscription mode,
//!   the membership price; it asks for their billing name, address and phone, an optional tax ID, and takes a
//!   promotion code); a first-time subscriber starts with a free trial, `STRIPE_TRIAL_DAYS` long (7 by default),
//!   and `POST /v1/billing/portal` opens Stripe's billing portal for someone who has subscribed.
//! - `POST /v1/billing/webhook` receives Stripe's events. Each one is checked against `STRIPE_WEBHOOK_SECRET`
//!   (the `Stripe-Signature` HMAC, within five minutes), and the subscription's state is kept per person. Only
//!   an event newer than the stored state changes it.
//! - Stripe is the source of truth, and a webhook can be late, lost or refused (a wrong signing secret). So the
//!   relay also asks Stripe itself ([`reconcile`]: the subscriptions tagged with the person) when someone who is
//!   not a member on record tries to sync or starts Checkout, and when a member's period ended without news.
//!   Someone who paid, or is on the free trial, syncs whether or not the webhook arrived.
//! - When a person's tier changes, the relay puts their `plan` entity (actor `server`) into every workspace they
//!   belong to; remote access is open to `pro`. Signing in puts it again, into that
//!   workspace. Pushed ops that write a plan are rejected by the hub, so the relay is the only writer.
//!
//! The relay never sees card details, and `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` stay server-side.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use astra_protocol::{Op, OpBody, Plan, PlanTier};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;

use crate::AppState;

/// How far a webhook's signed timestamp may be from now (Stripe's default tolerance).
pub const SIGNATURE_TOLERANCE_SECS: i64 = 300;

/// Subscription statuses that keep Astra Member on. `past_due` keeps it while Stripe retries the payment.
const PRO_STATUSES: [&str; 3] = ["active", "trialing", "past_due"];

/// The free trial a first-time member gets unless `STRIPE_TRIAL_DAYS` says otherwise.
pub const DEFAULT_TRIAL_DAYS: u32 = 7;

/// The longest trial Stripe accepts (`subscription_data[trial_period_days]`).
pub const MAX_TRIAL_DAYS: u32 = 730;

/// Stripe settings, from the environment.
#[derive(Clone)]
pub struct StripeConfig {
    /// `STRIPE_SECRET_KEY`: server-side only. Unset: checkout and the portal answer `notConfigured`.
    pub secret_key: Option<String>,
    /// `STRIPE_WEBHOOK_SECRET` (`whsec_…`): verifies webhook events. Unset: the webhook answers `notConfigured`.
    pub webhook_secret: Option<String>,
    /// `STRIPE_PRO_PRICE_ID`: the Astra Member price (US$10 a month, recurring).
    pub pro_price_id: Option<String>,
    /// `STRIPE_AUTOMATIC_TAX`: Stripe Tax calculates tax in Checkout and on every renewal invoice. Turn it on only
    /// once the account's tax settings are complete (head office and registrations), or Checkout fails.
    pub automatic_tax: bool,
    /// `STRIPE_TRIAL_DAYS`: the free trial Checkout gives someone who has never subscribed (7 by default). Stripe
    /// takes the card up front and charges it when the trial ends; `0` turns the trial off.
    pub trial_days: u32,
    /// `STRIPE_PORTAL_CONFIGURATION_ID` (`bpc_…`): the billing portal settings for Astra Member. Unset: Stripe's
    /// default portal, which on an account that sells other products may offer their plans too.
    pub portal_configuration: Option<String>,
    /// `https://api.stripe.com` (override: `ASTRA_STRIPE_API_BASE`).
    pub api_base: String,
}

impl Default for StripeConfig {
    fn default() -> Self {
        StripeConfig {
            secret_key: None,
            webhook_secret: None,
            pro_price_id: None,
            automatic_tax: false,
            trial_days: DEFAULT_TRIAL_DAYS,
            portal_configuration: None,
            api_base: "https://api.stripe.com".into(),
        }
    }
}

impl std::fmt::Debug for StripeConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let redacted = |s: &Option<String>| s.as_ref().map(|_| "<redacted>");
        f.debug_struct("StripeConfig")
            .field("secret_key", &redacted(&self.secret_key))
            .field("webhook_secret", &redacted(&self.webhook_secret))
            .field("pro_price_id", &self.pro_price_id)
            .field("automatic_tax", &self.automatic_tax)
            .field("trial_days", &self.trial_days)
            .field("portal_configuration", &self.portal_configuration)
            .field("api_base", &self.api_base)
            .finish()
    }
}

fn set(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

impl StripeConfig {
    fn secret(&self) -> Option<&str> {
        set(&self.secret_key)
    }
    fn webhook(&self) -> Option<&str> {
        set(&self.webhook_secret)
    }
    fn price(&self) -> Option<&str> {
        set(&self.pro_price_id)
    }
    fn portal_configuration(&self) -> Option<&str> {
        set(&self.portal_configuration)
    }
    /// The trial to offer, within what Stripe accepts; `None` when it is off.
    fn trial(&self) -> Option<u32> {
        (self.trial_days > 0).then(|| self.trial_days.min(MAX_TRIAL_DAYS))
    }
    /// True when people can subscribe (a secret key and the Pro price).
    pub fn checkout_ready(&self) -> bool {
        self.secret().is_some() && self.price().is_some()
    }
}

/// A person's subscription state as the relay last saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subscription {
    pub person_id: String,
    pub customer_id: Option<String>,
    pub subscription_id: Option<String>,
    pub tier: PlanTier,
    pub renews_at: Option<String>,
    pub cancel_at_period_end: bool,
    /// The Stripe event time (unix seconds) this state came from.
    pub event_at: i64,
}

impl Subscription {
    fn free(person_id: &str) -> Self {
        Subscription {
            person_id: person_id.into(),
            customer_id: None,
            subscription_id: None,
            tier: PlanTier::Free,
            renews_at: None,
            cancel_at_period_end: false,
            event_at: 0,
        }
    }

    /// The `plan` entity for this state.
    pub fn plan(&self) -> Plan {
        Plan {
            id: self.person_id.clone(),
            person_id: self.person_id.clone(),
            tier: self.tier,
            renews_at: self.renews_at.clone(),
            cancel_at_period_end: self.cancel_at_period_end,
        }
    }
}

/// True when `stored` and `incoming` come from the same second and `incoming` would end a membership `stored`
/// has. A subscription paid at Checkout is `incomplete` and then `active` within a second, and its `created`
/// event can arrive after its `updated` one: the stale `incomplete` must not undo the payment.
fn outranks(stored: &Subscription, incoming: &Subscription) -> bool {
    stored.event_at == incoming.event_at
        && stored.tier == PlanTier::Pro
        && incoming.tier == PlanTier::Free
}

fn tier_str(t: PlanTier) -> &'static str {
    match t {
        PlanTier::Free => "free",
        PlanTier::Pro => "pro",
    }
}

/// Where subscription state is kept.
pub enum BillingStore {
    Memory(Mutex<HashMap<String, Subscription>>),
    Postgres(sqlx::PgPool),
}

type Row = (
    String,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    bool,
    i64,
);

fn from_row(r: Row) -> Subscription {
    Subscription {
        person_id: r.0,
        customer_id: r.1,
        subscription_id: r.2,
        tier: if r.3 == "pro" {
            PlanTier::Pro
        } else {
            PlanTier::Free
        },
        renews_at: r.4,
        cancel_at_period_end: r.5,
        event_at: r.6,
    }
}

impl BillingStore {
    /// A person's subscription, if they ever started one.
    pub async fn get(&self, person_id: &str) -> Result<Option<Subscription>, String> {
        match self {
            BillingStore::Memory(m) => Ok(m
                .lock()
                .map_err(|_| "poisoned".to_string())?
                .get(person_id)
                .cloned()),
            BillingStore::Postgres(pool) => {
                sqlx::query_as::<_, Row>(
                    "SELECT person_id, customer_id, subscription_id, tier, renews_at, cancel_at_period_end,
                         event_at
                     FROM subscriptions WHERE person_id = $1",
                )
                .bind(person_id)
                .fetch_optional(pool)
                .await
                .map(|r| r.map(from_row))
                .map_err(|e| e.to_string())
            }
        }
    }

    /// The person a Stripe customer belongs to.
    pub async fn person_of(&self, customer_id: &str) -> Result<Option<String>, String> {
        match self {
            BillingStore::Memory(m) => Ok(m
                .lock()
                .map_err(|_| "poisoned".to_string())?
                .values()
                .find(|s| s.customer_id.as_deref() == Some(customer_id))
                .map(|s| s.person_id.clone())),
            BillingStore::Postgres(pool) => sqlx::query_as::<_, (String,)>(
                "SELECT person_id FROM subscriptions WHERE customer_id = $1",
            )
            .bind(customer_id)
            .fetch_optional(pool)
            .await
            .map(|r| r.map(|(p,)| p))
            .map_err(|e| e.to_string()),
        }
    }

    /// Remembers which Stripe customer a person is, without touching their tier.
    pub async fn link_customer(&self, person_id: &str, customer_id: &str) -> Result<(), String> {
        match self {
            BillingStore::Memory(m) => {
                let mut m = m.lock().map_err(|_| "poisoned".to_string())?;
                m.entry(person_id.to_string())
                    .or_insert_with(|| Subscription::free(person_id))
                    .customer_id = Some(customer_id.to_string());
                Ok(())
            }
            BillingStore::Postgres(pool) => sqlx::query(
                "INSERT INTO subscriptions (person_id, customer_id) VALUES ($1, $2)
                 ON CONFLICT (person_id) DO UPDATE SET customer_id = excluded.customer_id, updated_at = now()",
            )
            .bind(person_id)
            .bind(customer_id)
            .execute(pool)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string()),
        }
    }

    /// Stores `sub` unless a newer event already set this person's state; true when it was stored. Stripe's
    /// event times are whole seconds and events arrive in any order, so of two states from the same second the
    /// member one stays (see [`outranks`]).
    pub async fn record(&self, sub: &Subscription) -> Result<bool, String> {
        match self {
            BillingStore::Memory(m) => {
                let mut m = m.lock().map_err(|_| "poisoned".to_string())?;
                let current = m.get(&sub.person_id);
                if current.is_some_and(|c| c.event_at > sub.event_at || outranks(c, sub)) {
                    return Ok(false);
                }
                let mut next = sub.clone();
                if next.customer_id.is_none() {
                    next.customer_id = current.and_then(|c| c.customer_id.clone());
                }
                m.insert(sub.person_id.clone(), next);
                Ok(true)
            }
            BillingStore::Postgres(pool) => sqlx::query(
                "INSERT INTO subscriptions (person_id, customer_id, subscription_id, tier, renews_at,
                     cancel_at_period_end, event_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (person_id) DO UPDATE SET
                     customer_id = COALESCE(excluded.customer_id, subscriptions.customer_id),
                     subscription_id = excluded.subscription_id,
                     tier = excluded.tier,
                     renews_at = excluded.renews_at,
                     cancel_at_period_end = excluded.cancel_at_period_end,
                     event_at = excluded.event_at,
                     updated_at = now()
                 WHERE subscriptions.event_at < excluded.event_at
                    OR (subscriptions.event_at = excluded.event_at
                        AND NOT (subscriptions.tier = 'pro' AND excluded.tier = 'free'))",
            )
            .bind(&sub.person_id)
            .bind(&sub.customer_id)
            .bind(&sub.subscription_id)
            .bind(tier_str(sub.tier))
            .bind(&sub.renews_at)
            .bind(sub.cancel_at_period_end)
            .bind(sub.event_at)
            .execute(pool)
            .await
            .map(|r| r.rows_affected() == 1)
            .map_err(|e| e.to_string()),
        }
    }
}

// ------------------------------------------------------------------------------------------ signatures

/// Checks a `Stripe-Signature` header (`t=<unix>,v1=<hex hmac>[,v1=…]`) over the raw body: HMAC-SHA256 of
/// `"<t>.<body>"` with the endpoint's signing secret, compared in constant time, with `t` within
/// `tolerance` seconds of `now`.
pub fn verify_signature(secret: &str, header: &str, body: &[u8], now: i64, tolerance: i64) -> bool {
    let mut t: Option<i64> = None;
    let mut sigs = Vec::new();
    for part in header.split(',') {
        match part.trim().split_once('=') {
            Some(("t", v)) => t = v.parse().ok(),
            Some(("v1", v)) => sigs.push(v),
            _ => {}
        }
    }
    let Some(t) = t else { return false };
    if (now - t).abs() > tolerance {
        return false;
    }
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(t.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    sigs.iter()
        .any(|s| hex::decode(s).is_ok_and(|bytes| mac.clone().verify_slice(&bytes).is_ok()))
}

/// A `Stripe-Signature` header for `body` (tests, and replaying events by hand).
pub fn sign(secret: &str, body: &[u8], t: i64) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(t.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    format!("t={t},v1={}", hex::encode(mac.finalize().into_bytes()))
}

// ------------------------------------------------------------------------------------------- handlers

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

/// The signed-in person (the Astra session token in `Authorization: Bearer`).
fn person(state: &AppState, headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .and_then(|t| state.jwt.verify(t).ok())
        .map(|c| c.sub)
}

/// `url` with `astraBilling=<value>` added to its query.
fn with_result(url: &str, value: &str) -> Option<String> {
    let mut u = url::Url::parse(url).ok()?;
    u.query_pairs_mut().append_pair("astraBilling", value);
    Some(u.into())
}

async fn stripe_post(
    state: &AppState,
    path: &str,
    form: &[(&str, String)],
) -> Result<Value, String> {
    let secret = state.config.stripe.secret().ok_or("not configured")?;
    let res = state
        .http
        .post(format!("{}{path}", state.config.stripe.api_base))
        .bearer_auth(secret)
        .form(form)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!(
            "Stripe answered {status}: {}",
            body["error"]["message"].as_str().unwrap_or("")
        ));
    }
    Ok(body)
}

async fn stripe_get(state: &AppState, path: &str, query: &[(&str, &str)]) -> Result<Value, String> {
    let secret = state.config.stripe.secret().ok_or("not configured")?;
    let url = format!("{}{path}", state.config.stripe.api_base);
    let url = url::Url::parse_with_params(&url, query).map_err(|e| e.to_string())?;
    let res = state
        .http
        .get(url)
        .bearer_auth(secret)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("Stripe answered {status}"));
    }
    Ok(body)
}

/// The path of this relay's own page for Stripe to come back to (`done`).
const DONE_PATH: &str = "/v1/billing/done";

/// `host[:port]` of `url`, without a default port; `None` for anything but a plain `http(s)` address.
fn authority(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    if !matches!(u.scheme(), "http" | "https") || !u.username().is_empty() || u.password().is_some()
    {
        return None;
    }
    let host = u.host_str()?;
    Some(match u.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    })
}

/// True when `url` is this relay's own `done` page: on the host the request came to, or on the relay's public
/// address (`ASTRA_PUBLIC_URL`, for a proxy in front that rewrites `Host`), so not a redirect anywhere else. The
/// desktop and phone apps return there, whatever the web app's origins are.
fn is_done_page(public_url: Option<&str>, headers: &HeaderMap, url: &str) -> bool {
    let Some(asked) = authority(url) else {
        return false;
    };
    if url::Url::parse(url).map_or(true, |u| u.path() != DONE_PATH) {
        return false;
    }
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .filter(|h| !h.is_empty());
    let public = public_url.and_then(authority);
    host.is_some_and(|h| asked.eq_ignore_ascii_case(h))
        || public.is_some_and(|p| asked.eq_ignore_ascii_case(&p))
}

/// Where Stripe may send the browser back to: the web app's origins or loopback (`redirect_allowed`), or this
/// relay's own `done` page.
fn return_allowed(state: &AppState, headers: &HeaderMap, url: &str) -> bool {
    crate::auth::redirect_allowed(&state.config, url)
        || is_done_page(state.config.public_url.as_deref(), headers, url)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnRequest {
    /// Where Stripe sends the browser afterwards: an allowed origin, loopback, or this relay's `done` page.
    pub return_url: String,
}

/// `POST /v1/billing/checkout` `{returnUrl}` → `{url}` (Stripe Checkout for Astra Member).
pub async fn checkout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ReturnRequest>,
) -> Response {
    let Some(me) = person(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let stripe = &state.config.stripe;
    let Some(price) = stripe.price().filter(|_| stripe.checkout_ready()) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    if !return_allowed(&state, &headers, &req.return_url) {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    }
    let mut current = match state.billing.get(&me).await {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    // Not a member on record: ask Stripe before selling a second subscription. Someone whose payment the relay
    // never heard of (a missed webhook) becomes a member here instead of paying again.
    if !current.as_ref().is_some_and(|c| c.tier == PlanTier::Pro) {
        match reconcile(&state, &me).await {
            Ok(c) => current = c,
            Err(e) => tracing::warn!(error = %e, "could not check Stripe before checkout"),
        }
    }
    if current.as_ref().is_some_and(|c| c.tier == PlanTier::Pro) {
        return error(StatusCode::CONFLICT, "alreadyPro");
    }
    let (Some(success), Some(cancel)) = (
        with_result(&req.return_url, "success"),
        with_result(&req.return_url, "cancelled"),
    ) else {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    };
    let mut form: Vec<(&str, String)> = vec![
        ("mode", "subscription".into()),
        ("line_items[0][price]", price.into()),
        ("line_items[0][quantity]", "1".into()),
        ("client_reference_id", me.clone()),
        ("metadata[astra_person]", me.clone()),
        ("subscription_data[metadata][astra_person]", me.clone()),
        ("success_url", success),
        ("cancel_url", cancel),
        // Stripe emails an invoice and receipt for every payment (Dashboard → Settings → Customer emails), so
        // collect what an invoice needs: the billing address, and a tax ID for people who buy as a business.
        ("billing_address_collection", "required".into()),
        ("tax_id_collection[enabled]", "true".into()),
        // A contact phone number for the customer, saved on the Stripe customer (prefilled when it has one).
        ("phone_number_collection[enabled]", "true".into()),
        // An "Add promotion code" field: people type a code made under Product catalog → Coupons (each coupon's
        // promotion codes), and Stripe checks it and takes the discount off. No code, no change to the price.
        ("allow_promotion_codes", "true".into()),
        // The card is taken up front, also during a free trial or with a promotion code, so the membership
        // carries on by itself when the trial ends.
        ("payment_method_collection", "always".into()),
    ];
    // A free trial for someone who has never subscribed: Checkout shows "N days free", then the price. Someone
    // who has had a subscription (even a cancelled one) pays from the first day, so a trial is once per person.
    let first_time = current.as_ref().is_none_or(|c| c.subscription_id.is_none());
    if let Some(days) = stripe.trial().filter(|_| first_time) {
        form.push(("subscription_data[trial_period_days]", days.to_string()));
    }
    if stripe.automatic_tax {
        // Tax from the billing address; the subscription keeps it on for renewals.
        form.push(("automatic_tax[enabled]", "true".into()));
    }
    if let Some(customer) = current.and_then(|c| c.customer_id) {
        form.push(("customer", customer));
        // A returning customer: save what Checkout collects on them, so later invoices carry it too. Stripe
        // needs `name` saved to collect a tax ID from an existing customer.
        form.push(("customer_update[address]", "auto".into()));
        form.push(("customer_update[name]", "auto".into()));
    }
    match stripe_post(&state, "/v1/checkout/sessions", &form).await {
        Ok(v) => match v["url"].as_str() {
            Some(url) => {
                // They are about to pay: look for the subscription often, in case the webhook doesn't come.
                state.reconciler.expect(&me);
                Json(json!({"url": url})).into_response()
            }
            None => error(StatusCode::BAD_GATEWAY, "providerError"),
        },
        Err(e) => {
            tracing::warn!(error = %e, "Stripe checkout failed");
            error(StatusCode::BAD_GATEWAY, "providerError")
        }
    }
}

/// `POST /v1/billing/portal` `{returnUrl}` → `{url}` (Stripe's billing portal: card, invoices, cancel).
pub async fn portal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ReturnRequest>,
) -> Response {
    let Some(me) = person(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if state.config.stripe.secret().is_none() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    if !return_allowed(&state, &headers, &req.return_url) {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    }
    let customer = match state.billing.get(&me).await {
        Ok(c) => c.and_then(|c| c.customer_id),
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    let Some(customer) = customer else {
        return error(StatusCode::NOT_FOUND, "noSubscription");
    };
    let mut form = vec![("customer", customer), ("return_url", req.return_url)];
    if let Some(configuration) = state.config.stripe.portal_configuration() {
        form.push(("configuration", configuration.to_string()));
    }
    match stripe_post(&state, "/v1/billing_portal/sessions", &form).await {
        Ok(v) => match v["url"].as_str() {
            Some(url) => Json(json!({"url": url})).into_response(),
            None => error(StatusCode::BAD_GATEWAY, "providerError"),
        },
        Err(e) => {
            tracing::warn!(error = %e, "Stripe portal failed");
            error(StatusCode::BAD_GATEWAY, "providerError")
        }
    }
}

#[derive(Deserialize)]
pub struct BeginQuery {
    pub action: Option<String>,
}

/// `GET /v1/billing/begin?action=upgrade|manage`: the desktop app opens this in the system browser; it sends
/// the browser to the web app's Settings, which signs in and continues to Stripe.
pub async fn begin(State(state): State<AppState>, Query(q): Query<BeginQuery>) -> Response {
    let action = match q.action.as_deref() {
        Some(a @ ("upgrade" | "manage")) => a,
        _ => return error(StatusCode::BAD_REQUEST, "badAction"),
    };
    if state.config.stripe.secret().is_none() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    let Some(web) = crate::clerk::web_url(&state.config) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    let Some(target) = with_result(&format!("{web}/settings"), action) else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
    };
    let mut r = axum::response::Redirect::to(&target).into_response();
    r.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    r
}

#[derive(Deserialize)]
pub struct DoneQuery {
    #[serde(rename = "astraBilling")]
    pub result: Option<String>,
}

/// `GET /v1/billing/done`: where Stripe sends the browser back when the desktop or phone app opened its page.
/// Those apps ask for Stripe's page with their own session, so nobody signs in to the web app on the way; this
/// page only says to go back to Astra, which turns sync on by itself once the webhook has arrived.
pub async fn done(Query(q): Query<DoneQuery>) -> Response {
    let (title, text) = match q.result.as_deref() {
        Some("success") => (
            "Thank you",
            "Your Astra membership turns on as soon as Stripe confirms it, usually within a minute. \
             Go back to Astra: sync starts by itself. You can close this tab.",
        ),
        Some("cancelled") => (
            "Checkout cancelled",
            "Nothing was charged. Go back to Astra to try again. You can close this tab.",
        ),
        _ => ("All done", "Go back to Astra. You can close this tab."),
    };
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">\
         <title>Astra · {title}</title>\
         <body style=\"font:16px/1.6 system-ui,sans-serif;background:#000;color:#fff;padding:48px\">\
         <p style=\"letter-spacing:.22em;font-size:13px\">ASTRA</p><h1 style=\"font-size:22px\">{title}</h1>\
         <p style=\"color:#a3a3a3;max-width:520px\">{text}</p></body>"
    );
    (
        [
            (axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (axum::http::header::CACHE_CONTROL, "no-store"),
            (axum::http::header::REFERRER_POLICY, "no-referrer"),
        ],
        html,
    )
        .into_response()
}

/// `POST /v1/billing/webhook`: Stripe events, signed with `STRIPE_WEBHOOK_SECRET`.
pub async fn webhook(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(secret) = state.config.stripe.webhook() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    let signature = headers
        .get("stripe-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let now = chrono::Utc::now().timestamp();
    if !verify_signature(secret, signature, &body, now, SIGNATURE_TOLERANCE_SECS) {
        return error(StatusCode::BAD_REQUEST, "badSignature");
    }
    let Ok(event) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "badEvent");
    };
    match handle_event(&state, &event).await {
        Ok(()) => Json(json!({"received": true})).into_response(),
        Err(e) => {
            // A 5xx makes Stripe retry the event later.
            tracing::error!(error = %e, event = %event["id"], "Stripe event failed");
            error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
        }
    }
}

async fn handle_event(state: &AppState, event: &Value) -> Result<(), String> {
    let at = event["created"].as_i64().unwrap_or(0);
    let object = &event["data"]["object"];
    match event["type"].as_str().unwrap_or("") {
        "checkout.session.completed" => {
            // The Stripe account may sell other products too: only sessions the relay started carry `astra_person`.
            let (Some(person), Some(customer)) = (
                object["metadata"]["astra_person"].as_str(),
                object["customer"].as_str(),
            ) else {
                return Ok(());
            };
            state.billing.link_customer(person, customer).await?;
            // The subscription events may arrive first or not at all yet: read it now to be sure.
            if let Some(sub) = object["subscription"].as_str() {
                let sub = stripe_get(state, &format!("/v1/subscriptions/{sub}"), &[]).await?;
                apply_subscription(state, &sub, at).await?;
            }
            Ok(())
        }
        "customer.subscription.created"
        | "customer.subscription.updated"
        | "customer.subscription.deleted"
        | "customer.subscription.paused"
        | "customer.subscription.resumed" => apply_subscription(state, object, at).await,
        _ => Ok(()),
    }
}

fn rfc3339(secs: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(secs, 0)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// True when the subscription is for the Astra Member price (any price when none is configured).
fn has_pro_price(sub: &Value, price: Option<&str>) -> bool {
    let Some(price) = price else { return true };
    sub["items"]["data"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|i| i["price"]["id"].as_str() == Some(price))
    })
}

/// The subscription's state for its person, from a Stripe subscription object.
pub fn subscription_state(
    person_id: &str,
    sub: &Value,
    price: Option<&str>,
    at: i64,
) -> Subscription {
    let status = sub["status"].as_str().unwrap_or("");
    let pro = PRO_STATUSES.contains(&status) && has_pro_price(sub, price);
    // Newer Stripe API versions keep the period on each item.
    let period_end = sub["current_period_end"]
        .as_i64()
        .or_else(|| sub["items"]["data"][0]["current_period_end"].as_i64());
    Subscription {
        person_id: person_id.into(),
        customer_id: sub["customer"].as_str().map(str::to_string),
        subscription_id: sub["id"].as_str().map(str::to_string),
        tier: if pro { PlanTier::Pro } else { PlanTier::Free },
        renews_at: if pro {
            period_end.and_then(rfc3339)
        } else {
            None
        },
        cancel_at_period_end: pro
            && (sub["cancel_at_period_end"].as_bool().unwrap_or(false)
                || sub["cancel_at"].as_i64().is_some()),
        event_at: at,
    }
}

async fn apply_subscription(state: &AppState, sub: &Value, at: i64) -> Result<(), String> {
    let person = match sub["metadata"]["astra_person"].as_str() {
        Some(p) => Some(p.to_string()),
        None => match sub["customer"].as_str() {
            Some(c) => state.billing.person_of(c).await?,
            None => None,
        },
    };
    let Some(person) = person else {
        tracing::warn!(subscription = %sub["id"], "Stripe subscription for no known person");
        return Ok(());
    };
    let next = subscription_state(&person, sub, state.config.stripe.price(), at);
    let current = state.billing.get(&person).await?;
    // Someone with two subscriptions: one ending doesn't end Pro while the other is still on.
    if let Some(c) = &current
        && c.tier == PlanTier::Pro
        && next.tier == PlanTier::Free
        && c.subscription_id.is_some()
        && c.subscription_id != next.subscription_id
    {
        return Ok(());
    }
    apply_state(state, current, &next).await
}

/// Stores `next` as the person's state (unless something newer is stored) and tells their workspaces and
/// connections. `current` is what was stored before.
async fn apply_state(
    state: &AppState,
    current: Option<Subscription>,
    next: &Subscription,
) -> Result<(), String> {
    let person = &next.person_id;
    if !state.billing.record(next).await? {
        return Ok(());
    }
    if next.tier == PlanTier::Pro {
        state.reconciler.settled(person);
    }
    let changed = current.is_none_or(|c| c.plan() != next.plan());
    if changed {
        publish_plan(state, next, None).await?;
    }
    // Syncing is part of the membership: when it ends, so do the person's open sync connections (their apps and
    // runner nodes), after the plan above has reached them. New ones are refused at `hello`.
    if next.tier == PlanTier::Free && state.config.stripe.checkout_ready() {
        let closed = state.hub.disconnect_person(person, "proRequired");
        if closed > 0 {
            tracing::info!(
                closed,
                "membership ended: closed the person's sync connections"
            );
        }
    }
    Ok(())
}

// ------------------------------------------------------------------------------------- asking Stripe

/// How often the relay asks Stripe about someone who has just been sent to Checkout.
pub const EAGER_INTERVAL: Duration = Duration::from_secs(10);
/// How long after Checkout was opened the relay keeps asking that often.
pub const EAGER_WINDOW: Duration = Duration::from_secs(30 * 60);
/// The first wait between asks for anyone else; it doubles each time, up to [`MAX_INTERVAL`].
pub const MIN_INTERVAL: Duration = Duration::from_secs(60);
/// The longest wait between asks about one person.
pub const MAX_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// How long past the end of a member's period the relay waits for Stripe's renewal event before it asks.
pub const RENEWAL_GRACE_SECS: i64 = 60 * 60;
/// How long a sync `hello` waits for Stripe's answer; past it, the stored state decides.
pub const RECONCILE_TIMEOUT: Duration = Duration::from_secs(5);

struct Pace {
    next: Instant,
    wait: Duration,
    eager_until: Option<Instant>,
}

/// Paces [`reconcile`] per person, so apps that retry a refused `hello` don't turn into a stream of Stripe
/// requests: someone just sent to Checkout is looked up every [`EAGER_INTERVAL`], anyone else once and then at
/// doubling intervals. In process: after a restart everyone is looked up once more.
#[derive(Default)]
pub struct Reconciler {
    people: Mutex<HashMap<String, Pace>>,
}

impl Reconciler {
    /// The person was sent to Checkout: look them up at once, and often for a while.
    pub fn expect(&self, person: &str) {
        self.expect_at(person, Instant::now());
    }

    fn expect_at(&self, person: &str, now: Instant) {
        if let Ok(mut people) = self.people.lock() {
            people.insert(
                person.to_string(),
                Pace {
                    next: now,
                    wait: Duration::ZERO,
                    eager_until: Some(now + EAGER_WINDOW),
                },
            );
        }
    }

    /// The person is a member: nothing to pace until that ends.
    pub fn settled(&self, person: &str) {
        if let Ok(mut people) = self.people.lock() {
            people.remove(person);
        }
    }

    /// True when the person may be looked up now; the next time is then set.
    pub fn due(&self, person: &str) -> bool {
        self.due_at(person, Instant::now())
    }

    fn due_at(&self, person: &str, now: Instant) -> bool {
        let Ok(mut people) = self.people.lock() else {
            return false;
        };
        let pace = people.entry(person.to_string()).or_insert(Pace {
            next: now,
            wait: Duration::ZERO,
            eager_until: None,
        });
        if now < pace.next {
            return false;
        }
        pace.wait = if pace.eager_until.is_some_and(|until| now < until) {
            EAGER_INTERVAL
        } else {
            (pace.wait * 2).clamp(MIN_INTERVAL, MAX_INTERVAL)
        };
        pace.next = now + pace.wait;
        true
    }
}

/// The state to keep for `person` out of all their subscriptions: a live membership if there is one (one that
/// isn't ending first), otherwise the latest subscription, which is `free`. `None` when they have none.
pub fn best_state(
    person: &str,
    subs: &[Value],
    price: Option<&str>,
    at: i64,
) -> Option<Subscription> {
    subs.iter()
        // The search matches without regard to case; ids are exact.
        .filter(|s| s["metadata"]["astra_person"].as_str() == Some(person))
        .map(|s| {
            let state = subscription_state(person, s, price, at);
            let pro = state.tier == PlanTier::Pro;
            let key = (
                pro,
                pro && !state.cancel_at_period_end,
                s["created"].as_i64().unwrap_or(0),
            );
            (key, state)
        })
        .max_by_key(|(key, _)| *key)
        .map(|(_, state)| state)
}

/// Reads the person's subscriptions from Stripe (those Checkout tagged with `metadata.astra_person`) and brings
/// the stored state in line with them, as a webhook would have. Returns the state now on record.
///
/// Stripe's search can lag a new subscription by up to a minute, so a subscription it doesn't list never ends a
/// membership on record: only a listed one that has ended does.
pub async fn reconcile(state: &AppState, person: &str) -> Result<Option<Subscription>, String> {
    let current = state.billing.get(person).await?;
    let query = format!(
        "metadata[\"astra_person\"]:\"{}\"",
        person.replace('\\', "\\\\").replace('"', "\\\"")
    );
    let found = stripe_get(
        state,
        "/v1/subscriptions/search",
        &[("query", query.as_str()), ("limit", "100")],
    )
    .await?;
    let subs = found["data"]
        .as_array()
        .ok_or("Stripe's search answered without a list")?;
    let now = chrono::Utc::now().timestamp();
    let Some(next) = best_state(person, subs, state.config.stripe.price(), now) else {
        return Ok(current);
    };
    if let Some(c) = &current {
        if c.plan() == next.plan() && c.subscription_id == next.subscription_id {
            return Ok(current);
        }
        let listed = |id: &Option<String>| {
            id.as_deref()
                .is_some_and(|id| subs.iter().any(|s| s["id"].as_str() == Some(id)))
        };
        if c.tier == PlanTier::Pro && next.tier == PlanTier::Free && !listed(&c.subscription_id) {
            return Ok(current);
        }
    }
    tracing::info!(
        member = next.tier == PlanTier::Pro,
        "billing: state taken from Stripe (no webhook had set it)"
    );
    apply_state(state, current, &next).await?;
    state.billing.get(person).await
}

/// True when the stored state may be out of date: not a member (a payment the relay never heard of), or a
/// member whose period ended more than [`RENEWAL_GRACE_SECS`] ago with no renewal or cancellation event.
fn may_be_stale(current: Option<&Subscription>, now: i64) -> bool {
    match current {
        Some(c) if c.tier == PlanTier::Pro => c
            .renews_at
            .as_deref()
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
            .is_some_and(|t| t.timestamp() + RENEWAL_GRACE_SECS < now),
        _ => true,
    }
}

/// Whether `person` is an Astra Member now. When the stored answer may be out of date (`may_be_stale`) and the
/// person is due a look ([`Reconciler`]), Stripe is asked first; if it doesn't answer, the stored state decides.
pub async fn member(state: &AppState, person: &str) -> Result<bool, String> {
    let mut current = state.billing.get(person).await?;
    if state.config.stripe.checkout_ready()
        && may_be_stale(current.as_ref(), chrono::Utc::now().timestamp())
        && state.reconciler.due(person)
    {
        match tokio::time::timeout(RECONCILE_TIMEOUT, reconcile(state, person)).await {
            Ok(Ok(c)) => current = c,
            Ok(Err(e)) => tracing::warn!(error = %e, "could not read subscriptions from Stripe"),
            Err(_) => tracing::warn!("Stripe did not answer in time"),
        }
    }
    Ok(current.is_some_and(|c| c.tier == PlanTier::Pro))
}

/// Before a sync `hello` is authorized: makes sure the membership on record is Stripe's, for the person the
/// token names. The hub's authorizer then reads the store.
pub async fn refresh_before_sync(state: &AppState, token: Option<&str>) {
    if !state.config.stripe.checkout_ready() {
        return;
    }
    let Some(person) = token
        .and_then(|t| state.jwt.verify(t).ok())
        .map(|claims| claims.sub)
    else {
        return;
    };
    if let Err(e) = member(state, &person).await {
        tracing::error!(error = %e, "billing lookup failed");
    }
}

/// Puts the person's plan into `workspace`, or into every workspace they belong to.
pub async fn publish_plan(
    state: &AppState,
    sub: &Subscription,
    workspace: Option<&str>,
) -> Result<(), String> {
    let workspaces = match workspace {
        Some(w) => vec![w.to_string()],
        None => state.directory.workspaces(&sub.person_id).await?,
    };
    for ws in workspaces {
        let hlc = state
            .clock
            .lock()
            .map_err(|_| "poisoned".to_string())?
            .tick();
        let op = Op::new(hlc, "server", OpBody::put(sub.plan()));
        state
            .hub
            .append_server_ops(&ws, &[op])
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_relays_own_done_page_is_a_return_address() {
        let to = |host: &str| {
            let mut h = HeaderMap::new();
            h.insert(axum::http::header::HOST, host.parse().expect("host"));
            h
        };
        let here = to("sync.example.com");
        assert!(is_done_page(
            None,
            &here,
            "https://sync.example.com/v1/billing/done"
        ));
        assert!(is_done_page(
            None,
            &here,
            "https://SYNC.example.com/v1/billing/done"
        ));
        assert!(is_done_page(
            None,
            &to("127.0.0.1:8080"),
            "http://127.0.0.1:8080/v1/billing/done"
        ));
        // Another host, another page, a user in the address, or no Host header.
        assert!(!is_done_page(
            None,
            &here,
            "https://evil.example.com/v1/billing/done"
        ));
        assert!(!is_done_page(
            None,
            &here,
            "https://sync.example.com:8443/v1/billing/done"
        ));
        assert!(!is_done_page(
            None,
            &here,
            "https://sync.example.com/settings"
        ));
        assert!(!is_done_page(
            None,
            &here,
            "https://sync.example.com/v1/billing/done/../x"
        ));
        assert!(!is_done_page(
            None,
            &here,
            "https://u@sync.example.com/v1/billing/done"
        ));
        assert!(!is_done_page(
            None,
            &here,
            "javascript://sync.example.com/v1/billing/done"
        ));
        assert!(!is_done_page(
            None,
            &HeaderMap::new(),
            "https://sync.example.com/v1/billing/done"
        ));
        // Behind a proxy that rewrites `Host`, the relay's public address (`ASTRA_PUBLIC_URL`) still names it.
        let proxied = to("astra-relay-abc.a.run.app");
        let public = Some("https://sync.example.com/");
        assert!(is_done_page(
            public,
            &proxied,
            "https://sync.example.com/v1/billing/done"
        ));
        assert!(is_done_page(
            public,
            &HeaderMap::new(),
            "https://sync.example.com/v1/billing/done"
        ));
        assert!(!is_done_page(
            public,
            &proxied,
            "https://evil.example.com/v1/billing/done"
        ));
        assert!(!is_done_page(
            public,
            &proxied,
            "https://sync.example.com/settings"
        ));
    }

    #[test]
    fn signatures() {
        let body = br#"{"id":"evt_1"}"#;
        let header = sign("whsec_test", body, 1_000);
        assert!(verify_signature("whsec_test", &header, body, 1_100, 300));
        // Wrong secret, changed body, too old, or no timestamp.
        assert!(!verify_signature("whsec_other", &header, body, 1_100, 300));
        assert!(!verify_signature("whsec_test", &header, b"{}", 1_100, 300));
        assert!(!verify_signature("whsec_test", &header, body, 1_400, 300));
        let v1 = header.split(',').nth(1).expect("v1");
        assert!(!verify_signature("whsec_test", v1, body, 1_000, 300));
        // Several v1 signatures (a rolled secret): any one matching is enough.
        let rolled = format!("t=1000,v1=00ff,{v1}");
        assert!(verify_signature("whsec_test", &rolled, body, 1_000, 300));
    }

    #[test]
    fn subscription_states() {
        let sub = json!({
            "id": "sub_1", "customer": "cus_1", "status": "active", "cancel_at_period_end": false,
            "items": {"data": [{"price": {"id": "price_pro"}, "current_period_end": 1_767_225_600}]}
        });
        let s = subscription_state("p-1", &sub, Some("price_pro"), 5);
        assert_eq!(s.tier, PlanTier::Pro);
        assert_eq!(s.renews_at.as_deref(), Some("2026-01-01T00:00:00Z"));
        assert!(!s.cancel_at_period_end);
        // Another product's subscription is not Astra Member.
        assert_eq!(
            subscription_state("p-1", &sub, Some("price_other"), 5).tier,
            PlanTier::Free
        );
        // Ended, or never paid: free, with no renewal date.
        for status in [
            "canceled",
            "incomplete",
            "incomplete_expired",
            "unpaid",
            "paused",
        ] {
            let mut s2 = sub.clone();
            s2["status"] = json!(status);
            let st = subscription_state("p-1", &s2, Some("price_pro"), 5);
            assert_eq!(st.tier, PlanTier::Free, "{status}");
            assert_eq!(st.renews_at, None);
        }
        let mut cancelling = sub.clone();
        cancelling["cancel_at_period_end"] = json!(true);
        assert!(subscription_state("p-1", &cancelling, Some("price_pro"), 5).cancel_at_period_end);
        // On the free trial: a member already, until the trial ends and the first payment is taken.
        let mut trialing = sub.clone();
        trialing["status"] = json!("trialing");
        assert_eq!(
            subscription_state("p-1", &trialing, Some("price_pro"), 5).tier,
            PlanTier::Pro
        );
    }

    fn stored(tier: PlanTier, event_at: i64) -> Subscription {
        Subscription {
            subscription_id: Some("sub_1".into()),
            tier,
            event_at,
            ..Subscription::free("p-1")
        }
    }

    #[tokio::test]
    async fn a_stale_state_from_the_same_second_does_not_end_a_membership() {
        let store = BillingStore::Memory(Mutex::new(HashMap::new()));
        // Paid at Checkout: `updated` (active) arrives before `created` (incomplete), both from second 100.
        assert!(
            store
                .record(&stored(PlanTier::Pro, 100))
                .await
                .expect("record")
        );
        assert!(
            !store
                .record(&stored(PlanTier::Free, 100))
                .await
                .expect("record")
        );
        let tier = |s: Option<Subscription>| s.map(|s| s.tier);
        assert_eq!(
            tier(store.get("p-1").await.expect("get")),
            Some(PlanTier::Pro)
        );
        // The other order ends the same way, and a later second still ends the membership.
        assert!(
            store
                .record(&stored(PlanTier::Pro, 100))
                .await
                .expect("record")
        );
        assert!(
            !store
                .record(&stored(PlanTier::Free, 99))
                .await
                .expect("record")
        );
        assert!(
            store
                .record(&stored(PlanTier::Free, 101))
                .await
                .expect("record")
        );
        assert_eq!(
            tier(store.get("p-1").await.expect("get")),
            Some(PlanTier::Free)
        );
        assert!(
            store
                .record(&stored(PlanTier::Pro, 101))
                .await
                .expect("record")
        );
    }

    #[test]
    fn the_best_of_a_persons_subscriptions_is_a_live_one() {
        let sub = |id: &str, status: &str, created: i64, person: &str| {
            json!({
                "id": id, "customer": format!("cus_{id}"), "status": status, "created": created,
                "cancel_at_period_end": false, "metadata": {"astra_person": person},
                "items": {"data": [{"price": {"id": "price_pro"}, "current_period_end": 1_767_225_600}]}
            })
        };
        let best = |subs: &[Value]| best_state("p-1", subs, Some("price_pro"), 7);
        assert_eq!(best(&[]), None);
        // Three checkouts, one of them cancelled later: the trial still on is the membership.
        let subs = [
            sub("sub_a", "canceled", 30, "p-1"),
            sub("sub_b", "trialing", 20, "p-1"),
            sub("sub_c", "incomplete_expired", 10, "p-1"),
        ];
        let b = best(&subs).expect("state");
        assert_eq!(b.tier, PlanTier::Pro);
        assert_eq!(b.subscription_id.as_deref(), Some("sub_b"));
        assert_eq!(b.customer_id.as_deref(), Some("cus_sub_b"));
        assert_eq!(b.event_at, 7);
        // None live: free, and the latest one is on record (they have had their trial).
        let b = best(&[subs[2].clone(), subs[0].clone()]).expect("state");
        assert_eq!(b.tier, PlanTier::Free);
        assert_eq!(b.subscription_id.as_deref(), Some("sub_a"));
        // A membership that isn't ending comes before one that is.
        let mut ending = sub("sub_d", "active", 40, "p-1");
        ending["cancel_at_period_end"] = json!(true);
        let b = best(&[ending, subs[1].clone()]).expect("state");
        assert_eq!(b.subscription_id.as_deref(), Some("sub_b"));
        // Someone else's subscription (the search ignores case) is not this person's.
        assert_eq!(best(&[sub("sub_e", "active", 50, "P-1")]), None);
    }

    #[test]
    fn stripe_is_asked_often_after_checkout_and_rarely_otherwise() {
        let r = Reconciler::default();
        let t0 = Instant::now();
        let secs = Duration::from_secs;
        // Someone refused for the first time: looked up at once, then after 1, 2, 4… minutes.
        assert!(r.due_at("p-1", t0));
        assert!(!r.due_at("p-1", t0 + secs(59)));
        assert!(r.due_at("p-1", t0 + secs(60)));
        assert!(!r.due_at("p-1", t0 + secs(60 + 119)));
        assert!(r.due_at("p-1", t0 + secs(60 + 120)));
        // The wait never passes the longest one.
        let mut t = t0 + secs(180);
        for _ in 0..20 {
            t += MAX_INTERVAL;
            assert!(r.due_at("p-1", t));
        }
        assert!(!r.due_at("p-1", t + MAX_INTERVAL - secs(1)));
        // Sent to Checkout: at once, then every ten seconds for half an hour, then rarely again.
        r.expect_at("p-1", t);
        assert!(r.due_at("p-1", t));
        assert!(!r.due_at("p-1", t + secs(9)));
        assert!(r.due_at("p-1", t + secs(10)));
        assert!(r.due_at("p-1", t + secs(20)));
        let later = t + EAGER_WINDOW;
        assert!(r.due_at("p-1", later));
        assert!(!r.due_at("p-1", later + secs(59)));
        // Other people are paced on their own, and a member starts afresh.
        assert!(r.due_at("p-2", later));
        r.settled("p-1");
        assert!(r.due_at("p-1", later + secs(1)));
    }

    #[test]
    fn only_a_state_that_may_be_out_of_date_is_checked() {
        let now = 1_767_225_600; // 2026-01-01T00:00:00Z
        assert!(may_be_stale(None, now));
        assert!(may_be_stale(Some(&stored(PlanTier::Free, 5)), now));
        let member = |renews_at: Option<&str>| Subscription {
            renews_at: renews_at.map(str::to_string),
            ..stored(PlanTier::Pro, 5)
        };
        // A member within their period, or just past it while Stripe renews: the stored state stands.
        assert!(!may_be_stale(
            Some(&member(Some("2026-01-08T00:00:00Z"))),
            now
        ));
        assert!(!may_be_stale(
            Some(&member(Some("2025-12-31T23:30:00Z"))),
            now
        ));
        assert!(!may_be_stale(Some(&member(None)), now));
        // Their period ended hours ago and nothing came: ask.
        assert!(may_be_stale(
            Some(&member(Some("2025-12-31T22:00:00Z"))),
            now
        ));
    }

    #[test]
    fn the_trial_is_seven_days_unless_set_and_stays_within_stripes_limit() {
        let mut c = StripeConfig::default();
        assert_eq!(c.trial(), Some(7));
        c.trial_days = 14;
        assert_eq!(c.trial(), Some(14));
        c.trial_days = 10_000;
        assert_eq!(c.trial(), Some(MAX_TRIAL_DAYS));
        c.trial_days = 0;
        assert_eq!(c.trial(), None);
    }
}
