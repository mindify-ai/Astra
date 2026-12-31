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

use astra_protocol::{Op, OpBody, Plan, PlanLevel, PlanTier};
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

/// The free trial a new account gets unless `STRIPE_TRIAL_DAYS` says otherwise.
pub const DEFAULT_TRIAL_DAYS: u32 = 7;

/// The membership the free trial is of: Sync, which has every feature (the levels above it only add credit),
/// spent from the account's one-time credit grant.
pub const TRIAL_LEVEL: PlanLevel = PlanLevel::Sync;

/// How far ahead Stripe Checkout needs a subscription's `trial_end` to be.
const MIN_CHECKOUT_TRIAL_SECS: i64 = 48 * 60 * 60 + 5 * 60;

/// Every membership, cheapest first.
pub const LEVELS: [PlanLevel; 3] = [PlanLevel::Sync, PlanLevel::Pro, PlanLevel::Max];

/// The wire name of a level (`sync`, `pro`, `max`).
pub fn level_str(level: PlanLevel) -> &'static str {
    match level {
        PlanLevel::Sync => "sync",
        PlanLevel::Pro => "pro",
        PlanLevel::Max => "max",
    }
}

/// A level from its wire name.
pub fn parse_level(s: &str) -> Option<PlanLevel> {
    LEVELS.into_iter().find(|l| level_str(*l) == s)
}

/// A level's name, as the apps and Stripe's pages show it.
pub fn level_name(level: PlanLevel) -> &'static str {
    match level {
        PlanLevel::Sync => "Sync",
        PlanLevel::Pro => "Pro",
        PlanLevel::Max => "Max",
    }
}

/// A plan's full name, "Astra Member Pro": the Stripe product's name and the apps' (`fixtures/member-plans.json`).
pub fn plan_name(level: PlanLevel) -> String {
    format!("Astra Member {}", level_name(level))
}

/// A plan's price as the apps show it, "$20 a month (USD)" (`fixtures/member-plans.json`).
pub fn plan_price(level: PlanLevel) -> String {
    format!("${} a month (USD)", level_cents(level) / 100)
}

/// What a membership costs, in US cents a month. The apps show these prices (`packages/client/src/billing.ts`),
/// so the relay sells a level only when its Stripe price is exactly this ([`check_price`]).
pub fn level_cents(level: PlanLevel) -> i64 {
    match level {
        PlanLevel::Sync => 1_000,
        PlanLevel::Pro => 2_000,
        PlanLevel::Max => 10_000,
    }
}

/// Checks a Stripe price object against the level it is set for: active, in US dollars, charged every month per
/// membership, at [`level_cents`]. `Err` says what is wrong, for the log.
pub fn check_price(level: PlanLevel, price: &Value) -> Result<(), String> {
    let id = price["id"].as_str().unwrap_or("?");
    let name = level_name(level);
    let want = level_cents(level);
    if price["active"].as_bool() != Some(true) {
        return Err(format!("{id} ({name}) is archived on Stripe"));
    }
    if price["currency"].as_str() != Some("usd") {
        return Err(format!("{id} ({name}) is not in US dollars"));
    }
    let recurring = &price["recurring"];
    if price["type"].as_str() != Some("recurring")
        || recurring["interval"].as_str() != Some("month")
        || recurring["interval_count"].as_i64() != Some(1)
        || recurring["usage_type"]
            .as_str()
            .is_some_and(|u| u != "licensed")
    {
        return Err(format!("{id} ({name}) is not charged every month"));
    }
    if price["billing_scheme"]
        .as_str()
        .is_some_and(|b| b != "per_unit")
    {
        return Err(format!("{id} ({name}) is not a flat price"));
    }
    match price["unit_amount"].as_i64() {
        Some(cents) if cents == want => Ok(()),
        other => Err(format!(
            "{id} ({name}) costs {} US cents a month on Stripe, not {want}",
            other.map_or("an unknown number of".to_string(), |c| c.to_string())
        )),
    }
}

/// How long a price's check is trusted before Stripe is asked again.
pub const PRICE_CHECK_TTL: Duration = Duration::from_secs(10 * 60);

/// The membership prices as Stripe last described them: checked at startup and before each Checkout, so a level
/// whose price is wrong (another amount, currency or interval, or archived) is neither offered nor sold. When
/// Stripe cannot be asked, nothing is decided and the price is sold as configured.
#[derive(Default)]
pub struct PriceChecks {
    known: Mutex<HashMap<String, PriceCheck>>,
}

/// When a price was checked, and what was wrong with it.
type PriceCheck = (Instant, Result<(), String>);

impl PriceChecks {
    /// True when Stripe has said, recently, that `price` is wrong for its level.
    pub fn refused(&self, price: &str) -> bool {
        self.known.lock().ok().is_some_and(|known| {
            known
                .get(price)
                .is_some_and(|(at, r)| r.is_err() && at.elapsed() < PRICE_CHECK_TTL)
        })
    }
    fn fresh(&self, price: &str) -> Option<bool> {
        let known = self.known.lock().ok()?;
        let (at, r) = known.get(price)?;
        (at.elapsed() < PRICE_CHECK_TTL).then_some(r.is_ok())
    }
    fn record(&self, price: &str, result: Result<(), String>) {
        if let Ok(mut known) = self.known.lock() {
            known.insert(price.to_string(), (Instant::now(), result));
        }
    }
}

/// True unless Stripe says `price` is wrong for `level`; asks Stripe when the last answer is old.
pub async fn price_ok(state: &AppState, level: PlanLevel, price: &str) -> bool {
    if let Some(ok) = state.prices.fresh(price) {
        return ok;
    }
    match stripe_get(
        state,
        &format!("/v1/prices/{price}"),
        &[("expand[]", "product")],
    )
    .await
    {
        Ok(v) => {
            // A product named otherwise still sells, but the checkout page and invoices would not match the apps.
            if let Some(name) = v["product"]["name"].as_str()
                && name != plan_name(level)
            {
                tracing::warn!(
                    price,
                    "the Stripe product for Astra Member {} is named {name:?}; name it {:?} so Checkout, invoices \
                     and the apps agree",
                    level_name(level),
                    plan_name(level)
                );
            }
            let result = check_price(level, &v);
            if let Err(e) = &result {
                tracing::error!(
                    level = level_str(level),
                    "Astra Member {} is not sold: {e}",
                    level_name(level)
                );
            }
            let ok = result.is_ok();
            state.prices.record(price, result);
            ok
        }
        Err(e) => {
            tracing::warn!(error = %e, price, "could not check the membership price on Stripe");
            true
        }
    }
}

/// Checks every membership price once, at startup, so a wrong one is out of the offer before anyone asks.
pub async fn check_prices(state: AppState) {
    for level in state.config.stripe.shared_prices() {
        tracing::error!(
            level = level_str(level),
            "Astra Member {} is not sold: its Stripe price is also set for a cheaper membership",
            level_name(level)
        );
    }
    let prices: Vec<(PlanLevel, String)> = state
        .config
        .stripe
        .prices()
        .into_iter()
        .map(|(l, p)| (l, p.to_string()))
        .collect();
    for (level, price) in prices {
        price_ok(&state, level, &price).await;
    }
}

/// The longest trial Stripe accepts (`subscription_data[trial_period_days]`).
pub const MAX_TRIAL_DAYS: u32 = 730;

/// Stripe settings, from the environment.
#[derive(Clone)]
pub struct StripeConfig {
    /// `STRIPE_SECRET_KEY`: server-side only. Unset: checkout and the portal answer `notConfigured`.
    pub secret_key: Option<String>,
    /// `STRIPE_WEBHOOK_SECRET` (`whsec_…`): verifies webhook events. Unset: the webhook answers `notConfigured`.
    pub webhook_secret: Option<String>,
    /// `STRIPE_PRO_PRICE_ID`: the Astra Member Sync price (US$10 a month, recurring). The name predates the
    /// levels; it is the base membership, and the one that must be set for the relay to sell memberships.
    pub pro_price_id: Option<String>,
    /// `STRIPE_MEMBER_PRO_PRICE_ID`: the Astra Member Pro price (US$20 a month). Unset: Pro is not sold.
    pub member_pro_price_id: Option<String>,
    /// `STRIPE_MEMBER_MAX_PRICE_ID`: the Astra Member Max price (US$100 a month). Unset: Max is not sold.
    pub member_max_price_id: Option<String>,
    /// `STRIPE_AUTOMATIC_TAX`: Stripe Tax calculates tax in Checkout and on every renewal invoice. Turn it on only
    /// once the account's tax settings are complete (head office and registrations), or Checkout fails.
    pub automatic_tax: bool,
    /// `STRIPE_TRIAL_DAYS`: the free trial a new account starts with, without a card (7 by default; `0` turns
    /// it off). Someone who subscribes during it pays from the day it ends.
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
            member_pro_price_id: None,
            member_max_price_id: None,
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
            .field("member_pro_price_id", &self.member_pro_price_id)
            .field("member_max_price_id", &self.member_max_price_id)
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
    fn configured(&self, level: PlanLevel) -> Option<&str> {
        match level {
            PlanLevel::Sync => self.price(),
            PlanLevel::Pro => set(&self.member_pro_price_id),
            PlanLevel::Max => set(&self.member_max_price_id),
        }
    }
    /// The Stripe price of a membership, when this relay sells it. A price set for two levels is a mistake that
    /// would sell one level at the other's price, and leave a subscription's level unknowable: only the cheaper
    /// level keeps it (see [`StripeConfig::shared_prices`]).
    pub fn price_for(&self, level: PlanLevel) -> Option<&str> {
        let price = self.configured(level)?;
        LEVELS
            .into_iter()
            .take_while(|l| *l != level)
            .all(|l| self.configured(l) != Some(price))
            .then_some(price)
    }
    /// The levels not sold because their price is also set for a cheaper level, to report at startup.
    pub fn shared_prices(&self) -> Vec<PlanLevel> {
        LEVELS
            .into_iter()
            .filter(|l| self.configured(*l).is_some() && self.price_for(*l).is_none())
            .collect()
    }
    /// Every membership price this relay knows, with its level.
    pub fn prices(&self) -> Vec<(PlanLevel, &str)> {
        LEVELS
            .into_iter()
            .filter_map(|l| self.price_for(l).map(|p| (l, p)))
            .collect()
    }
    /// The memberships people can buy here, cheapest first; empty when the relay sells none.
    pub fn levels(&self) -> Vec<PlanLevel> {
        if !self.checkout_ready() {
            return Vec::new();
        }
        self.prices().into_iter().map(|(l, _)| l).collect()
    }
    /// The no-card trial new accounts start with, in days; `None` when the relay sells no membership or it is off.
    pub fn signup_trial_days(&self) -> Option<u32> {
        self.trial().filter(|_| self.checkout_ready())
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
    /// Which membership a `pro` tier is; `None` on the free tier.
    pub level: Option<PlanLevel>,
    /// When the no-card trial ends (or ended): kept for good once set, so a trial is once per person.
    pub trial_ends_at: Option<String>,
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
            level: None,
            trial_ends_at: None,
            event_at: 0,
        }
    }

    /// The no-card trial, `days` long from `now` (unix seconds): everything in [`TRIAL_LEVEL`], ending by itself.
    pub fn trial(person_id: &str, now: i64, days: u32) -> Self {
        let ends = rfc3339(now + i64::from(days) * 86_400);
        Subscription {
            person_id: person_id.into(),
            customer_id: None,
            subscription_id: None,
            tier: PlanTier::Pro,
            renews_at: ends.clone(),
            // A trial ends rather than renews: subscribing is what carries it on.
            cancel_at_period_end: true,
            level: Some(TRIAL_LEVEL),
            trial_ends_at: ends,
            event_at: now,
        }
    }

    /// True while this state is the no-card trial (no Stripe subscription behind it).
    pub fn on_trial(&self) -> bool {
        self.tier == PlanTier::Pro && self.subscription_id.is_none() && self.trial_ends_at.is_some()
    }

    /// When the trial ends, in unix seconds.
    fn trial_end(&self) -> Option<i64> {
        self.trial_ends_at
            .as_deref()
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
            .map(|t| t.timestamp())
    }

    /// True when this is a trial whose time is up at `now` (unix seconds).
    pub fn trial_over(&self, now: i64) -> bool {
        self.on_trial() && self.trial_end().is_none_or(|end| end <= now)
    }

    /// The membership in force at `now` (unix seconds): its level (a plan from before levels is Sync) and whether
    /// it is the trial. `None` on the free tier and once a trial is over.
    pub fn membership(&self, now: i64) -> Option<Membership> {
        (self.tier == PlanTier::Pro && !self.trial_over(now)).then(|| Membership {
            level: self.level.unwrap_or(PlanLevel::Sync),
            trial: self.on_trial(),
        })
    }

    /// True when this person may start the no-card trial: no subscription ever, and no trial before.
    pub fn may_start_trial(&self) -> bool {
        self.tier == PlanTier::Free
            && self.subscription_id.is_none()
            && self.trial_ends_at.is_none()
    }

    /// The `plan` entity for this state.
    pub fn plan(&self) -> Plan {
        Plan {
            id: self.person_id.clone(),
            person_id: self.person_id.clone(),
            tier: self.tier,
            renews_at: self.renews_at.clone(),
            cancel_at_period_end: self.cancel_at_period_end,
            level: if self.tier == PlanTier::Pro {
                Some(self.level.unwrap_or(PlanLevel::Sync))
            } else {
                None
            },
            trial_ends_at: self.trial_ends_at.clone(),
        }
    }
}

/// A membership in force.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Membership {
    pub level: PlanLevel,
    /// The no-card trial, which spends the one-time grant and has no monthly allowance.
    pub trial: bool,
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

pub(crate) type Row = (
    String,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    bool,
    Option<String>,
    Option<String>,
    i64,
);

/// A subscription from the columns of its row, in the order the store selects them.
pub(crate) fn subscription_from_row(r: Row) -> Subscription {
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
        level: r.6.as_deref().and_then(parse_level),
        trial_ends_at: r.7,
        event_at: r.8,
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
                         level, trial_ends_at, event_at
                     FROM subscriptions WHERE person_id = $1",
                )
                .bind(person_id)
                .fetch_optional(pool)
                .await
                .map(|r| r.map(subscription_from_row))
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
                if next.trial_ends_at.is_none() {
                    next.trial_ends_at = current.and_then(|c| c.trial_ends_at.clone());
                }
                m.insert(sub.person_id.clone(), next);
                Ok(true)
            }
            BillingStore::Postgres(pool) => sqlx::query(
                "INSERT INTO subscriptions (person_id, customer_id, subscription_id, tier, renews_at,
                     cancel_at_period_end, level, trial_ends_at, event_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 ON CONFLICT (person_id) DO UPDATE SET
                     customer_id = COALESCE(excluded.customer_id, subscriptions.customer_id),
                     subscription_id = excluded.subscription_id,
                     tier = excluded.tier,
                     renews_at = excluded.renews_at,
                     cancel_at_period_end = excluded.cancel_at_period_end,
                     level = excluded.level,
                     trial_ends_at = COALESCE(excluded.trial_ends_at, subscriptions.trial_ends_at),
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
            .bind(sub.level.map(level_str))
            .bind(&sub.trial_ends_at)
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
    /// Which membership (`sync`, `pro` or `max`): the one to buy at Checkout (Sync when absent), or to switch to
    /// in the portal.
    #[serde(default)]
    pub level: Option<String>,
}

/// `GET /v1/billing/offer` (no sign-in): what this relay sells, so an app can show the plans and the free trial
/// before anyone signs in. `{enabled, levels, trialDays}`; `trialDays` is 0 when there is no trial.
pub async fn offer(State(state): State<AppState>) -> Response {
    let stripe = &state.config.stripe;
    let levels: Vec<&str> = stripe
        .levels()
        .into_iter()
        .filter(|l| {
            stripe
                .price_for(*l)
                .is_some_and(|p| !state.prices.refused(p))
        })
        .map(level_str)
        .collect();
    Json(json!({
        "enabled": !levels.is_empty(),
        "levels": levels,
        "trialDays": stripe.signup_trial_days().unwrap_or(0),
        "trialLevel": level_str(TRIAL_LEVEL),
    }))
    .into_response()
}

/// `POST /v1/billing/checkout` `{returnUrl, level}` → `{url}` (Stripe Checkout for that Astra Member level).
pub async fn checkout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ReturnRequest>,
) -> Response {
    let Some(me) = person(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let stripe = &state.config.stripe;
    let level = match req.level.as_deref() {
        None => PlanLevel::Sync,
        Some(l) => match parse_level(l) {
            Some(l) => l,
            None => return error(StatusCode::BAD_REQUEST, "badLevel"),
        },
    };
    let Some(price) = stripe.price_for(level).filter(|_| stripe.checkout_ready()) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    };
    if !return_allowed(&state, &headers, &req.return_url) {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    }
    // Never a Checkout page at a price other than the one the apps show for this level.
    if !price_ok(&state, level, price).await {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    let mut current = match state.billing.get(&me).await {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    // Not a paying member on record: ask Stripe before selling a second subscription. Someone whose payment the
    // relay never heard of (a missed webhook) becomes a member here instead of paying again.
    let paying = |c: &Option<Subscription>| {
        c.as_ref()
            .is_some_and(|c| c.tier == PlanTier::Pro && c.subscription_id.is_some())
    };
    if !paying(&current) {
        match reconcile(&state, &me).await {
            Ok(c) => current = c,
            Err(e) => tracing::warn!(error = %e, "could not check Stripe before checkout"),
        }
    }
    // A subscription already: changing its level is the billing portal's job, so nobody pays twice.
    if paying(&current) {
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
        // The card is taken up front, also when the first payment is later or discounted, so the membership
        // carries on by itself.
        ("payment_method_collection", "always".into()),
        (
            "subscription_data[metadata][astra_level]",
            level_str(level).into(),
        ),
        ("metadata[astra_level]", level_str(level).into()),
        // The page names the plan, whatever the Stripe product behind the price is called.
        (
            "custom_text[submit][message]",
            format!(
                "{} · {}. Change plan or cancel any time in Astra's Settings.",
                plan_name(level),
                plan_price(level)
            ),
        ),
    ];
    // Someone subscribing during the no-card trial keeps the days they have left: the first payment is taken
    // when the trial ends. Stripe needs that to be two days off at least; nearer than that, it starts today.
    let now = chrono::Utc::now().timestamp();
    if let Some(end) = current
        .as_ref()
        .filter(|c| c.on_trial())
        .and_then(Subscription::trial_end)
        .filter(|end| *end >= now + MIN_CHECKOUT_TRIAL_SECS)
    {
        form.push(("subscription_data[trial_end]", end.to_string()));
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

/// `POST /v1/billing/portal` `{returnUrl, level?}` → `{url}`: Stripe's billing portal (card, invoices, cancel).
/// With `level`, a member who pays for another level gets the portal's page to switch to that one, with what
/// changes on the next invoice; already on it, or where the portal does not allow switching, the portal's home.
pub async fn portal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ReturnRequest>,
) -> Response {
    let Some(me) = person(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let stripe = &state.config.stripe;
    if stripe.secret().is_none() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured");
    }
    let level = match req.level.as_deref() {
        None => None,
        Some(l) => match parse_level(l) {
            Some(l) => Some(l),
            None => return error(StatusCode::BAD_REQUEST, "badLevel"),
        },
    };
    if !return_allowed(&state, &headers, &req.return_url) {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    }
    let current = match state.billing.get(&me).await {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    };
    let Some(customer) = current.as_ref().and_then(|c| c.customer_id.clone()) else {
        return error(StatusCode::NOT_FOUND, "noSubscription");
    };
    let mut form = vec![
        ("customer", customer),
        ("return_url", req.return_url.clone()),
    ];
    if let Some(configuration) = stripe.portal_configuration() {
        form.push(("configuration", configuration.to_string()));
    }
    let subscription = current
        .as_ref()
        .filter(|c| c.tier == PlanTier::Pro)
        .and_then(|c| c.subscription_id.clone());
    if let (Some(level), Some(subscription)) = (level, subscription)
        && let Some(flow) = switch_flow(&state, &subscription, level, &req.return_url).await
    {
        let mut switch = form.clone();
        switch.extend(flow);
        match stripe_post(&state, "/v1/billing_portal/sessions", &switch).await {
            Ok(v) if v["url"].as_str().is_some() => return portal_answer(&v),
            Ok(_) => {}
            // Most often the portal's settings don't allow switching plans: its home still manages the rest.
            Err(e) => tracing::warn!(
                error = %e,
                level = level_str(level),
                "Stripe refused the plan switch page; check that the billing portal configuration lets members \
                 update their subscription to every membership price"
            ),
        }
    }
    match stripe_post(&state, "/v1/billing_portal/sessions", &form).await {
        Ok(v) => portal_answer(&v),
        Err(e) => {
            tracing::warn!(error = %e, "Stripe portal failed");
            error(StatusCode::BAD_GATEWAY, "providerError")
        }
    }
}

fn portal_answer(v: &Value) -> Response {
    match v["url"].as_str() {
        Some(url) => Json(json!({"url": url})).into_response(),
        None => error(StatusCode::BAD_GATEWAY, "providerError"),
    }
}

/// The portal flow that switches `subscription` to `level`'s price and comes back to `back`; `None` when it is
/// already on that level, the level is not sold here, or Stripe cannot be read.
async fn switch_flow(
    state: &AppState,
    subscription: &str,
    level: PlanLevel,
    back: &str,
) -> Option<Vec<(&'static str, String)>> {
    let stripe = &state.config.stripe;
    let price = stripe.price_for(level)?;
    if !price_ok(state, level, price).await {
        return None;
    }
    let sub = match stripe_get(state, &format!("/v1/subscriptions/{subscription}"), &[]).await {
        Ok(sub) => sub,
        Err(e) => {
            tracing::warn!(error = %e, "could not read the subscription to switch its plan");
            return None;
        }
    };
    let prices = stripe.prices();
    let item = sub["items"]["data"].as_array()?.iter().find(|i| {
        i["price"]["id"]
            .as_str()
            .is_some_and(|id| prices.iter().any(|(_, p)| *p == id))
    })?;
    if item["price"]["id"].as_str() == Some(price) {
        return None;
    }
    Some(vec![
        ("flow_data[type]", "subscription_update_confirm".into()),
        (
            "flow_data[subscription_update_confirm][subscription]",
            subscription.to_string(),
        ),
        (
            "flow_data[subscription_update_confirm][items][0][id]",
            item["id"].as_str()?.to_string(),
        ),
        (
            "flow_data[subscription_update_confirm][items][0][price]",
            price.to_string(),
        ),
        (
            "flow_data[subscription_update_confirm][items][0][quantity]",
            "1".into(),
        ),
        ("flow_data[after_completion][type]", "redirect".into()),
        (
            "flow_data[after_completion][redirect][return_url]",
            back.to_string(),
        ),
    ])
}

#[derive(Deserialize)]
pub struct BeginQuery {
    pub action: Option<String>,
    /// With `upgrade`: the membership to buy (`sync`, `pro`, `max`).
    pub level: Option<String>,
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
    let Some(mut target) = with_result(&format!("{web}/settings"), action) else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
    };
    if let Some(level) = q
        .level
        .as_deref()
        .and_then(parse_level)
        .filter(|_| action == "upgrade")
    {
        target = format!("{target}&astraLevel={}", level_str(level));
    }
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

/// The highest membership the subscription's items are priced at; Sync for any price when none is configured,
/// and `None` when it is for none of them (another product on the same Stripe account).
fn level_of(sub: &Value, prices: &[(PlanLevel, &str)]) -> Option<PlanLevel> {
    if prices.is_empty() {
        return Some(PlanLevel::Sync);
    }
    let items = sub["items"]["data"].as_array()?;
    items
        .iter()
        .filter_map(|i| {
            let id = i["price"]["id"].as_str()?;
            prices.iter().find(|(_, p)| *p == id).map(|(l, _)| *l)
        })
        .max()
}

/// The subscription's state for its person, from a Stripe subscription object, given the membership prices.
pub fn subscription_state(
    person_id: &str,
    sub: &Value,
    prices: &[(PlanLevel, &str)],
    at: i64,
) -> Subscription {
    let status = sub["status"].as_str().unwrap_or("");
    let level = level_of(sub, prices).filter(|_| PRO_STATUSES.contains(&status));
    let pro = level.is_some();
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
        level,
        trial_ends_at: None,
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
    let next = subscription_state(&person, sub, &state.config.stripe.prices(), at);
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
    // The trial's end stays on record (and in the plan) once there was one: a trial is once per person.
    let mut next = next.clone();
    if next.trial_ends_at.is_none() {
        next.trial_ends_at = current.as_ref().and_then(|c| c.trial_ends_at.clone());
    }
    let next = &next;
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
    prices: &[(PlanLevel, &str)],
    at: i64,
) -> Option<Subscription> {
    subs.iter()
        // The search matches without regard to case; ids are exact.
        .filter(|s| s["metadata"]["astra_person"].as_str() == Some(person))
        .map(|s| {
            let state = subscription_state(person, s, prices, at);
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
    let Some(next) = best_state(person, subs, &state.config.stripe.prices(), now) else {
        return Ok(current);
    };
    if let Some(c) = &current {
        if c.tier == next.tier
            && c.level == next.level
            && c.renews_at == next.renews_at
            && c.cancel_at_period_end == next.cancel_at_period_end
            && c.subscription_id == next.subscription_id
        {
            return Ok(current);
        }
        // Nothing Stripe lists is live, and the trial is: the trial stands.
        if c.on_trial() && next.tier == PlanTier::Free {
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
        // The trial is the relay's own: nothing at Stripe to catch up with.
        Some(c) if c.on_trial() => false,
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
    Ok(membership(state, person).await?.is_some())
}

/// The membership `person` has now, as [`member`] decides it, with its level. A trial whose time is up ends
/// here (the plan is put as free into their workspaces), and someone who never had a subscription or a trial
/// starts the no-card trial.
pub async fn membership(state: &AppState, person: &str) -> Result<Option<Membership>, String> {
    let mut current = state.billing.get(person).await?;
    let now = chrono::Utc::now().timestamp();
    if !state.config.stripe.checkout_ready() {
        return Ok(current.and_then(|c| c.membership(now)));
    }
    if let Some(c) = current.as_ref().filter(|c| c.trial_over(now)) {
        let mut ended = Subscription::free(person);
        ended.customer_id = c.customer_id.clone();
        ended.trial_ends_at = c.trial_ends_at.clone();
        ended.event_at = now.max(c.event_at + 1);
        tracing::info!("billing: the free trial ended");
        apply_state(state, current.clone(), &ended).await?;
        current = state.billing.get(person).await?;
    }
    if may_be_stale(current.as_ref(), now) && state.reconciler.due(person) {
        match tokio::time::timeout(RECONCILE_TIMEOUT, reconcile(state, person)).await {
            Ok(Ok(c)) => current = c,
            Ok(Err(e)) => tracing::warn!(error = %e, "could not read subscriptions from Stripe"),
            Err(_) => tracing::warn!("Stripe did not answer in time"),
        }
    }
    if current.as_ref().is_none_or(Subscription::may_start_trial) {
        current = start_trial(state, person, current).await?;
    }
    Ok(current.and_then(|c| c.membership(now)))
}

/// Starts the no-card trial for someone who may have it (`current` is what is on record), and puts the plan
/// into their workspaces. Returns the state on record afterwards; nothing changes when the relay gives no trial.
pub async fn start_trial(
    state: &AppState,
    person: &str,
    current: Option<Subscription>,
) -> Result<Option<Subscription>, String> {
    let Some(days) = state.config.stripe.signup_trial_days() else {
        return Ok(current);
    };
    if !current.as_ref().is_none_or(Subscription::may_start_trial) {
        return Ok(current);
    }
    let now = chrono::Utc::now().timestamp();
    let mut trial = Subscription::trial(person, now, days);
    trial.customer_id = current.as_ref().and_then(|c| c.customer_id.clone());
    trial.event_at = now.max(current.as_ref().map_or(0, |c| c.event_at + 1));
    tracing::info!(days, "billing: started the free trial");
    apply_state(state, current, &trial).await?;
    state.billing.get(person).await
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

    fn stripe_price(id: &str, cents: i64) -> Value {
        json!({
            "id": id, "object": "price", "active": true, "currency": "usd", "type": "recurring",
            "billing_scheme": "per_unit", "unit_amount": cents,
            "recurring": {"interval": "month", "interval_count": 1, "usage_type": "licensed"}
        })
    }

    #[test]
    fn each_level_is_sold_only_at_its_own_monthly_price() {
        assert!(check_price(PlanLevel::Sync, &stripe_price("price_s", 1_000)).is_ok());
        assert!(check_price(PlanLevel::Pro, &stripe_price("price_p", 2_000)).is_ok());
        assert!(check_price(PlanLevel::Max, &stripe_price("price_m", 10_000)).is_ok());
        // The Sync price set for Pro: Pro would be sold for US$10.
        let e = check_price(PlanLevel::Pro, &stripe_price("price_s", 1_000)).unwrap_err();
        assert!(e.contains("1000 US cents") && e.contains("not 2000"), "{e}");
        let mut yearly = stripe_price("price_y", 10_000);
        yearly["recurring"]["interval"] = json!("year");
        assert!(check_price(PlanLevel::Max, &yearly).is_err());
        let mut euros = stripe_price("price_e", 2_000);
        euros["currency"] = json!("eur");
        assert!(check_price(PlanLevel::Pro, &euros).is_err());
        let mut archived = stripe_price("price_a", 1_000);
        archived["active"] = json!(false);
        assert!(check_price(PlanLevel::Sync, &archived).is_err());
        let mut one_off = stripe_price("price_o", 1_000);
        one_off["type"] = json!("one_time");
        one_off["recurring"] = Value::Null;
        assert!(check_price(PlanLevel::Sync, &one_off).is_err());
    }

    #[test]
    fn plans_are_named_and_priced_as_in_the_apps_and_stripe() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/member-plans.json"
        );
        let fixture: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("json");
        let plans = fixture["plans"].as_array().expect("plans");
        assert_eq!(plans.len(), LEVELS.len());
        for (plan, level) in plans.iter().zip(LEVELS) {
            assert_eq!(plan["level"], level_str(level));
            assert_eq!(plan["name"], plan_name(level));
            assert_eq!(plan["usd"].as_i64(), Some(level_cents(level) / 100));
            assert_eq!(plan["price"], plan_price(level));
            assert_eq!(
                plan["stripeNickname"],
                format!("{} · {}", plan_name(level), plan_price(level))
            );
        }
    }

    #[test]
    fn a_price_set_for_two_levels_stays_with_the_cheaper() {
        let stripe = StripeConfig {
            pro_price_id: Some("price_a".into()),
            member_pro_price_id: Some("price_a".into()),
            member_max_price_id: Some("price_m".into()),
            ..Default::default()
        };
        assert_eq!(stripe.price_for(PlanLevel::Sync), Some("price_a"));
        assert_eq!(stripe.price_for(PlanLevel::Pro), None);
        assert_eq!(stripe.price_for(PlanLevel::Max), Some("price_m"));
        assert_eq!(stripe.shared_prices(), vec![PlanLevel::Pro]);
        assert_eq!(
            stripe.prices(),
            vec![(PlanLevel::Sync, "price_a"), (PlanLevel::Max, "price_m")]
        );
    }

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
        let s = subscription_state("p-1", &sub, &[(PlanLevel::Sync, "price_pro")], 5);
        assert_eq!(s.tier, PlanTier::Pro);
        assert_eq!(s.renews_at.as_deref(), Some("2026-01-01T00:00:00Z"));
        assert!(!s.cancel_at_period_end);
        // Another product's subscription is not Astra Member.
        assert_eq!(
            subscription_state("p-1", &sub, &[(PlanLevel::Sync, "price_other")], 5).tier,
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
            let st = subscription_state("p-1", &s2, &[(PlanLevel::Sync, "price_pro")], 5);
            assert_eq!(st.tier, PlanTier::Free, "{status}");
            assert_eq!(st.renews_at, None);
        }
        let mut cancelling = sub.clone();
        cancelling["cancel_at_period_end"] = json!(true);
        assert!(
            subscription_state("p-1", &cancelling, &[(PlanLevel::Sync, "price_pro")], 5)
                .cancel_at_period_end
        );
        // On the free trial: a member already, until the trial ends and the first payment is taken.
        let mut trialing = sub.clone();
        trialing["status"] = json!("trialing");
        assert_eq!(
            subscription_state("p-1", &trialing, &[(PlanLevel::Sync, "price_pro")], 5).tier,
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
        let best = |subs: &[Value]| best_state("p-1", subs, &[(PlanLevel::Sync, "price_pro")], 7);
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
