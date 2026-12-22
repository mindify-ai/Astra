//! Astra membership through Clerk. The web app signs people up and in with Clerk; the relay trades a Clerk
//! session token for its own session, so sync, workspaces and op authorship work exactly as with GitHub sign-in.
//!
//! The token is checked against the instance's public keys (`<issuer>/.well-known/jwks.json`): RS256, issuer,
//! expiry, not-before, an active session, and `azp` among the allowed origins. No Clerk secret is needed for that.
//! With `CLERK_SECRET_KEY` (server-side only) the relay also reads the Clerk user once, for their name and a
//! verified GitHub account: someone who signed in with GitHub before keeps their person and workspace.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use astra_protocol::Person;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::auth::{Session, initials, sign_in};

/// How long fetched keys are trusted before they are fetched again.
const KEYS_TTL: Duration = Duration::from_secs(3600);
/// An unknown `kid` refetches the keys (Clerk rotated them), at most this often.
const KEYS_REFETCH: Duration = Duration::from_secs(30);

/// Clerk settings, from the environment.
#[derive(Clone)]
pub struct ClerkConfig {
    /// The instance's Frontend API URL (`ASTRA_CLERK_ISSUER`, or derived from `CLERK_PUBLISHABLE_KEY`).
    pub issuer: Option<String>,
    /// `CLERK_SECRET_KEY`: optional, server-side only; enables names and GitHub linking.
    pub secret_key: Option<String>,
    /// `https://api.clerk.com` (override: `ASTRA_CLERK_API_BASE`).
    pub api_base: String,
}

impl Default for ClerkConfig {
    fn default() -> Self {
        ClerkConfig {
            issuer: None,
            secret_key: None,
            api_base: "https://api.clerk.com".into(),
        }
    }
}

impl std::fmt::Debug for ClerkConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClerkConfig")
            .field("issuer", &self.issuer)
            .field(
                "secret_key",
                &self.secret_key.as_ref().map(|_| "<redacted>"),
            )
            .field("api_base", &self.api_base)
            .finish()
    }
}

impl ClerkConfig {
    /// The issuer, normalised (no trailing slash), when Clerk sign-in is configured.
    pub fn issuer(&self) -> Option<String> {
        self.issuer
            .as_deref()
            .map(|s| s.trim().trim_end_matches('/'))
            .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
            .map(str::to_string)
    }

    fn secret(&self) -> Option<&str> {
        self.secret_key.as_deref().filter(|s| !s.trim().is_empty())
    }
}

/// The Frontend API URL inside a publishable key (`pk_test_<base64("clerk.example.com$")>`).
pub fn issuer_from_publishable_key(key: &str) -> Option<String> {
    use base64::Engine;
    let encoded = key
        .trim()
        .strip_prefix("pk_live_")
        .or_else(|| key.trim().strip_prefix("pk_test_"))?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(encoded))
        .ok()?;
    let host = String::from_utf8(decoded).ok()?;
    let host = host.strip_suffix('$')?;
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
    {
        return None;
    }
    Some(format!("https://{host}"))
}

/// The claims the relay reads from a Clerk session token. `name` and `username` are optional custom claims
/// (Clerk Dashboard → Sessions → Customize session token), used when there is no secret key.
#[derive(Debug, Clone, Deserialize)]
pub struct ClerkClaims {
    pub sub: String,
    #[serde(default)]
    pub azp: Option<String>,
    /// Session status in v2 tokens: `active`, or `pending` while the person still has tasks to finish.
    #[serde(default)]
    pub sts: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
}

/// Why a Clerk token was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClerkError {
    NotConfigured,
    InvalidToken(String),
    /// The keys (or the Backend API) could not be reached.
    Provider(String),
}

/// The instance's public keys, cached.
#[derive(Default)]
pub struct ClerkKeys {
    cached: Mutex<Option<(JwkSet, Instant)>>,
}

impl ClerkKeys {
    /// Seeds the cache (tests).
    pub fn with(set: JwkSet) -> Self {
        ClerkKeys {
            cached: Mutex::new(Some((set, Instant::now()))),
        }
    }

    fn lookup(&self, kid: &str) -> (Option<DecodingKey>, Option<Instant>) {
        let Ok(c) = self.cached.lock() else {
            return (None, None);
        };
        match c.as_ref() {
            Some((set, at)) if at.elapsed() < KEYS_TTL => (
                set.find(kid).and_then(|j| DecodingKey::from_jwk(j).ok()),
                Some(*at),
            ),
            Some(_) => (None, None),
            None => (None, None),
        }
    }

    async fn key(
        &self,
        http: &reqwest::Client,
        issuer: &str,
        kid: &str,
    ) -> Result<DecodingKey, ClerkError> {
        let (found, fetched_at) = self.lookup(kid);
        if let Some(k) = found {
            return Ok(k);
        }
        if fetched_at.is_some_and(|at| at.elapsed() < KEYS_REFETCH) {
            return Err(ClerkError::InvalidToken("unknown key".into()));
        }
        let res = http
            .get(format!("{issuer}/.well-known/jwks.json"))
            .send()
            .await
            .map_err(|e| ClerkError::Provider(e.to_string()))?;
        if !res.status().is_success() {
            return Err(ClerkError::Provider(format!("jwks {}", res.status())));
        }
        let set: JwkSet = res
            .json()
            .await
            .map_err(|e| ClerkError::Provider(e.to_string()))?;
        let key = set.find(kid).and_then(|j| DecodingKey::from_jwk(j).ok());
        if let Ok(mut c) = self.cached.lock() {
            *c = Some((set, Instant::now()));
        }
        key.ok_or_else(|| ClerkError::InvalidToken("unknown key".into()))
    }
}

/// Is `azp` one of the web app's origins? Any origin in dev auth mode without `ASTRA_ALLOWED_ORIGINS`.
fn azp_allowed(config: &crate::ServerConfig, azp: Option<&str>) -> bool {
    let Some(azp) = azp.map(|a| a.trim_end_matches('/')) else {
        // Tokens minted outside a browser (Backend API, native SDKs) carry no azp.
        return true;
    };
    match &config.allowed_origins {
        Some(list) => list.iter().any(|o| o.trim().trim_end_matches('/') == azp),
        None => config.dev_auth,
    }
}

/// Verifies a Clerk session token: signature (RS256, the instance's keys), issuer, expiry, not-before, an
/// active session and an allowed `azp`.
pub async fn verify(state: &AppState, token: &str) -> Result<ClerkClaims, ClerkError> {
    let Some(issuer) = state.config.clerk.issuer() else {
        return Err(ClerkError::NotConfigured);
    };
    let header =
        jsonwebtoken::decode_header(token).map_err(|e| ClerkError::InvalidToken(e.to_string()))?;
    if header.alg != Algorithm::RS256 {
        return Err(ClerkError::InvalidToken("algorithm".into()));
    }
    let kid = header
        .kid
        .ok_or_else(|| ClerkError::InvalidToken("no kid".into()))?;
    let key = state.clerk_keys.key(&state.http, &issuer, &kid).await?;
    let mut v = Validation::new(Algorithm::RS256);
    v.leeway = 5;
    v.validate_nbf = true;
    v.set_issuer(&[issuer.as_str()]);
    v.set_required_spec_claims(&["exp", "sub", "iss"]);
    let claims = jsonwebtoken::decode::<ClerkClaims>(token, &key, &v)
        .map_err(|e| ClerkError::InvalidToken(e.to_string()))?
        .claims;
    if claims.sts.as_deref().is_some_and(|s| s != "active") {
        return Err(ClerkError::InvalidToken("session not active".into()));
    }
    if !azp_allowed(&state.config, claims.azp.as_deref()) {
        return Err(ClerkError::InvalidToken("azp".into()));
    }
    if claims.sub.is_empty()
        || claims.sub.len() > 64
        || !claims
            .sub
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(ClerkError::InvalidToken("sub".into()));
    }
    Ok(claims)
}

/// What the Backend API says about a user: a display name and a verified GitHub login.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClerkProfile {
    pub name: Option<String>,
    pub username: Option<String>,
    pub github_login: Option<String>,
}

/// Reads the profile from a `GET /v1/users/{id}` body.
pub fn profile_from_user(user: &Value) -> ClerkProfile {
    let s = |v: &Value| {
        v.as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let name = [s(&user["first_name"]), s(&user["last_name"])]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" ");
    let github_login = user["external_accounts"].as_array().and_then(|accounts| {
        accounts.iter().find_map(|a| {
            let github = matches!(a["provider"].as_str(), Some("oauth_github" | "github"));
            let verified = a["verification"]["status"].as_str() == Some("verified");
            if !(github && verified) {
                return None;
            }
            s(&a["username"]).filter(|l| l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        })
    });
    ClerkProfile {
        name: Some(name).filter(|n| !n.is_empty()),
        username: s(&user["username"]),
        github_login: github_login.map(|l| l.to_lowercase()),
    }
}

async fn fetch_profile(state: &AppState, user_id: &str) -> Result<ClerkProfile, ClerkError> {
    let clerk = &state.config.clerk;
    let Some(secret) = clerk.secret() else {
        return Ok(ClerkProfile::default());
    };
    let res = state
        .http
        .get(format!(
            "{}/v1/users/{user_id}",
            clerk.api_base.trim_end_matches('/')
        ))
        .bearer_auth(secret)
        .send()
        .await
        .map_err(|e| ClerkError::Provider(e.to_string()))?;
    if !res.status().is_success() {
        return Err(ClerkError::Provider(format!("users {}", res.status())));
    }
    let v: Value = res
        .json()
        .await
        .map_err(|e| ClerkError::Provider(e.to_string()))?;
    Ok(profile_from_user(&v))
}

/// The person and workspace a Clerk user signs in as: their GitHub person when Clerk vouches for a verified
/// GitHub account, else one keyed by their Clerk user id.
pub fn person_for(
    claims: &ClerkClaims,
    profile: &ClerkProfile,
) -> (Person, String, &'static str, String) {
    let name = profile
        .name
        .clone()
        .or_else(|| claims.name.clone().filter(|n| !n.trim().is_empty()))
        .or_else(|| profile.username.clone())
        .or_else(|| claims.username.clone().filter(|u| !u.trim().is_empty()));
    if let Some(login) = &profile.github_login {
        let name = name.unwrap_or_else(|| login.clone());
        let person = Person {
            id: format!("p-gh-{login}"),
            initials: initials(&name, login),
            name,
        };
        return (person, format!("ws-gh-{login}"), "gh", login.clone());
    }
    let id = &claims.sub;
    let name = name.unwrap_or_else(|| "Astra member".into());
    let person = Person {
        id: format!("p-ck-{id}"),
        initials: initials(&name, "AM"),
        name,
    };
    (person, format!("ws-ck-{id}"), "clerk", id.clone())
}

/// The error is a ready-made HTTP refusal, boxed because a `Response` is large.
async fn session_for_clerk_token(state: &AppState, token: &str) -> Result<Session, Box<Response>> {
    let refuse = |e| Box::new(refusal(e));
    let claims = verify(state, token).await.map_err(refuse)?;
    let profile = fetch_profile(state, &claims.sub).await.map_err(refuse)?;
    let (person, workspace, provider, login) = person_for(&claims, &profile);
    sign_in(state, person, provider, &login, &workspace)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "Clerk sign-in failed");
            Box::new(error(StatusCode::INTERNAL_SERVER_ERROR, "internal"))
        })
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

fn refusal(e: ClerkError) -> Response {
    match e {
        ClerkError::NotConfigured => error(StatusCode::SERVICE_UNAVAILABLE, "notConfigured"),
        ClerkError::InvalidToken(why) => {
            tracing::warn!(reason = %why, "refused a Clerk token");
            error(StatusCode::UNAUTHORIZED, "invalidToken")
        }
        ClerkError::Provider(why) => {
            tracing::warn!(reason = %why, "could not reach Clerk");
            error(StatusCode::BAD_GATEWAY, "providerError")
        }
    }
}

#[derive(Deserialize)]
pub struct ExchangeRequest {
    pub token: String,
}

/// `POST /v1/auth/clerk/exchange`: a Clerk session token for an Astra session.
pub async fn exchange(State(state): State<AppState>, Json(req): Json<ExchangeRequest>) -> Response {
    match session_for_clerk_token(&state, &req.token).await {
        Ok(session) => Json(json!({"session": session})).into_response(),
        Err(r) => *r,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRequest {
    pub token: String,
    pub redirect: String,
    pub challenge: String,
}

/// `POST /v1/auth/clerk/handoff`: a desktop or phone app's sign-in, finished in the browser. The web app, signed in
/// with Clerk, asks for a one-time code for the app's own address; the app trades it in with its PKCE verifier at
/// `/v1/auth/redirect/exchange`. Only [`crate::auth::is_app_redirect`] addresses are accepted.
pub async fn handoff(State(state): State<AppState>, Json(req): Json<HandoffRequest>) -> Response {
    if !crate::auth::is_app_redirect(&req.redirect) {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    }
    if !crate::auth::is_pkce_value(&req.challenge, 43) {
        return error(StatusCode::BAD_REQUEST, "badChallenge");
    }
    let session = match session_for_clerk_token(&state, &req.token).await {
        Ok(s) => s,
        Err(r) => return *r,
    };
    let code = state.oauth.insert(session, req.challenge);
    let Ok(mut u) = url::Url::parse(&req.redirect) else {
        return error(StatusCode::BAD_REQUEST, "badRedirect");
    };
    u.query_pairs_mut().append_pair("astraCode", &code);
    Json(json!({"url": u.as_str()})).into_response()
}

#[derive(Deserialize)]
pub struct BeginQuery {
    pub redirect: Option<String>,
    pub challenge: Option<String>,
}

/// The web app the desktop handoff sends the browser to: `ASTRA_WEB_URL`, else the first allowed origin.
pub fn web_url(config: &crate::ServerConfig) -> Option<String> {
    config
        .web_url
        .as_deref()
        .or_else(|| config.allowed_origins.as_ref()?.first().map(String::as_str))
        .map(|u| u.trim().trim_end_matches('/'))
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .map(str::to_string)
}

fn page(status: StatusCode, message: &str) -> Response {
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>Astra</title>\
         <body style=\"font:16px system-ui;background:#000;color:#fff;padding:48px\"><p>{message}</p></body>"
    );
    (
        status,
        [
            (axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (axum::http::header::CACHE_CONTROL, "no-store"),
        ],
        html,
    )
        .into_response()
}

/// `GET /v1/auth/clerk/begin?redirect&challenge`: where the desktop and phone apps open the system browser. Sends it on
/// to this relay's web app, which signs in with Clerk and finishes through `handoff`. The desktop app only ever
/// opens this one path, whatever the web app's domain.
pub async fn begin(
    State(state): State<AppState>,
    axum::extract::Query(q): axum::extract::Query<BeginQuery>,
) -> Response {
    if state.config.clerk.issuer().is_none() {
        return page(
            StatusCode::SERVICE_UNAVAILABLE,
            "Astra accounts are not set up on this sync server.",
        );
    }
    let (Some(redirect), Some(challenge)) = (q.redirect, q.challenge) else {
        return page(StatusCode::BAD_REQUEST, "This sign-in link is not valid.");
    };
    if !crate::auth::is_app_redirect(&redirect) || !crate::auth::is_pkce_value(&challenge, 43) {
        return page(StatusCode::BAD_REQUEST, "This sign-in link is not valid.");
    }
    let Some(web) = web_url(&state.config) else {
        tracing::error!("Clerk handoff needs ASTRA_WEB_URL or ASTRA_ALLOWED_ORIGINS");
        return page(
            StatusCode::SERVICE_UNAVAILABLE,
            "This sync server does not know its web app's address.",
        );
    };
    let Ok(mut u) = url::Url::parse(&format!("{web}/")) else {
        return page(
            StatusCode::INTERNAL_SERVER_ERROR,
            "This sign-in link is not valid.",
        );
    };
    u.query_pairs_mut()
        .append_pair("astraHandoff", &redirect)
        .append_pair("astraChallenge", &challenge);
    let mut r = axum::response::Redirect::to(u.as_str()).into_response();
    r.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issuer_from_keys() {
        use base64::Engine;
        let enc = |s: &str| base64::engine::general_purpose::STANDARD.encode(s);
        assert_eq!(
            issuer_from_publishable_key(&format!(
                "pk_test_{}",
                enc("fine-cat-12.clerk.accounts.dev$")
            )),
            Some("https://fine-cat-12.clerk.accounts.dev".into())
        );
        assert_eq!(
            issuer_from_publishable_key(&format!("pk_live_{}", enc("clerk.astra.example$"))),
            Some("https://clerk.astra.example".into())
        );
        assert_eq!(
            issuer_from_publishable_key(&format!("pk_test_{}", enc("no-dollar"))),
            None
        );
        assert_eq!(
            issuer_from_publishable_key(&format!("pk_test_{}", enc("evil.com/x$"))),
            None
        );
        assert_eq!(issuer_from_publishable_key("sk_test_abc"), None);
    }

    #[test]
    fn config_debug_hides_the_secret() {
        let c = ClerkConfig {
            secret_key: Some("sk_live_very_secret".into()),
            ..ClerkConfig::default()
        };
        assert!(!format!("{c:?}").contains("very_secret"));
    }

    #[test]
    fn profiles_link_only_verified_github_accounts() {
        let user = json!({
            "first_name": "Mark", "last_name": "Chen", "username": "mark",
            "external_accounts": [
                {"provider": "oauth_google", "username": "x", "verification": {"status": "verified"}},
                {"provider": "oauth_github", "username": "MarkC", "verification": {"status": "verified"}}
            ]
        });
        assert_eq!(
            profile_from_user(&user),
            ClerkProfile {
                name: Some("Mark Chen".into()),
                username: Some("mark".into()),
                github_login: Some("markc".into())
            }
        );
        let unverified = json!({"external_accounts": [
            {"provider": "oauth_github", "username": "markc", "verification": {"status": "unverified"}}
        ]});
        assert_eq!(profile_from_user(&unverified).github_login, None);
        let bad = json!({"external_accounts": [
            {"provider": "oauth_github", "username": "../x", "verification": {"status": "verified"}}
        ]});
        assert_eq!(profile_from_user(&bad).github_login, None);
    }

    #[test]
    fn people_from_clerk() {
        let claims = ClerkClaims {
            sub: "user_2abcXYZ".into(),
            azp: None,
            sts: None,
            name: Some("Lin Park".into()),
            username: None,
        };
        let (p, ws, provider, login) = person_for(&claims, &ClerkProfile::default());
        assert_eq!(
            (p.id.as_str(), p.name.as_str(), p.initials.as_str()),
            ("p-ck-user_2abcXYZ", "Lin Park", "LP")
        );
        assert_eq!(
            (ws.as_str(), provider, login.as_str()),
            ("ws-ck-user_2abcXYZ", "clerk", "user_2abcXYZ")
        );
        let linked = ClerkProfile {
            github_login: Some("octocat".into()),
            ..ClerkProfile::default()
        };
        let (p, ws, provider, _) = person_for(&claims, &linked);
        assert_eq!(
            (p.id.as_str(), ws.as_str(), provider),
            ("p-gh-octocat", "ws-gh-octocat", "gh")
        );
        let anon = ClerkClaims {
            name: None,
            ..claims
        };
        assert_eq!(
            person_for(&anon, &ClerkProfile::default()).0.name,
            "Astra member"
        );
    }

    #[test]
    fn azp_must_be_an_allowed_origin() {
        let mut c = crate::ServerConfig {
            allowed_origins: Some(vec!["https://app.example.com".into()]),
            ..crate::ServerConfig::default()
        };
        assert!(azp_allowed(&c, Some("https://app.example.com")));
        assert!(!azp_allowed(&c, Some("https://evil.example.com")));
        assert!(azp_allowed(&c, None));
        c.allowed_origins = None;
        assert!(!azp_allowed(&c, Some("https://app.example.com")));
        c.dev_auth = true;
        assert!(azp_allowed(&c, Some("http://127.0.0.1:5173")));
    }
}
