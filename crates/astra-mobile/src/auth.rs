//! Signing in (docs/PROTOCOL.md, "Auth").

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{AstraError, Result};

/// Where the browser returns to; the relay accepts exactly this address (`astra-server`, `APP_CALLBACK`).
const CALLBACK: &str = "ai.mindify.astra:/signin";
const CALLBACK_SCHEME: &str = "ai.mindify.astra";

/// Who is signed in, and where. Holds the token: keep it in the Keychain or Keystore, never in a log.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct Session {
    pub server: String,
    pub token: String,
    pub workspace_id: String,
    pub person_id: String,
    pub person_name: String,
    /// RFC 3339.
    pub expires_at: String,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("server", &self.server)
            .field("workspace_id", &self.workspace_id)
            .field("person_id", &self.person_id)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl Session {
    pub(crate) fn expired(&self) -> bool {
        chrono::DateTime::parse_from_rfc3339(&self.expires_at)
            .is_ok_and(|at| at <= chrono::Utc::now())
    }
}

/// A sign-in under way in the browser. `verifier` proves that this app started it: keep it on the device.
#[derive(Clone, uniffi::Record)]
pub struct BrowserSignIn {
    pub url: String,
    pub callback_scheme: String,
    pub server: String,
    pub verifier: String,
}

/// A sign-in under way with a code.
#[derive(Clone, uniffi::Record)]
pub struct CodeSignIn {
    /// What the person types.
    pub user_code: String,
    /// Where they type it.
    pub url: String,
    pub interval_seconds: u32,
    pub server: String,
    pub device_code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum CodeProgress {
    Waiting,
    /// Asked too often: wait this long between calls from now on.
    SlowDown {
        interval_seconds: u32,
    },
    SignedIn {
        session: Session,
    },
}

/// HTTPS checked against Mozilla's roots, as the sync connection is. The platform's own verifier would need the
/// app's Java context on Android.
pub(crate) fn http_client() -> Result<reqwest::Client> {
    let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|der| reqwest::Certificate::from_der(der).ok());
    reqwest::Client::builder()
        .tls_certs_only(roots)
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AstraError::Server {
            detail: e.to_string(),
        })
}

/// A server address as typed, as its base URL. Hosts without a scheme get https, except this machine.
pub(crate) fn server_url(input: &str) -> Result<String> {
    let raw = input.trim();
    let local = ["localhost", "127.", "[::1]"]
        .iter()
        .any(|p| raw.starts_with(p));
    let text = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("{}://{raw}", if local { "http" } else { "https" })
    };
    let url = url::Url::parse(&text).map_err(|_| AstraError::BadServer)?;
    let plain = matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none();
    if !plain {
        return Err(AstraError::BadServer);
    }
    Ok(format!(
        "{}{}",
        url.origin().ascii_serialization(),
        url.path().trim_end_matches('/')
    ))
}

pub(crate) fn begin(server: &str) -> Result<BrowserSignIn> {
    let server = server_url(server)?;
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|e| AstraError::Server {
        detail: e.to_string(),
    })?;
    let verifier = URL_SAFE_NO_PAD.encode(random);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let url = url::Url::parse_with_params(
        &format!("{server}/v1/auth/clerk/begin"),
        [("redirect", CALLBACK), ("challenge", &challenge)],
    )
    .map_err(|_| AstraError::BadServer)?;
    Ok(BrowserSignIn {
        url: url.into(),
        callback_scheme: CALLBACK_SCHEME.into(),
        server,
        verifier,
    })
}

pub(crate) async fn finish(
    http: &reqwest::Client,
    sign_in: &BrowserSignIn,
    callback: &str,
) -> Result<Session> {
    let url = url::Url::parse(callback).map_err(|_| AstraError::Expired)?;
    if url.scheme() != CALLBACK_SCHEME {
        return Err(AstraError::Expired);
    }
    let param = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    if let Some(error) = param("authError") {
        return Err(named_error(&error));
    }
    let code = param("astraCode").ok_or(AstraError::Expired)?;
    let answer = post(
        http,
        &sign_in.server,
        "/v1/auth/redirect/exchange",
        json!({"code": code, "verifier": sign_in.verifier}),
    )
    .await?;
    session(&sign_in.server, &answer)
}

pub(crate) async fn begin_code(http: &reqwest::Client, server: &str) -> Result<CodeSignIn> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Started {
        device_code: String,
        user_code: String,
        verification_uri: String,
        verification_uri_complete: Option<String>,
        interval: u32,
    }
    let server = server_url(server)?;
    let answer = post(
        http,
        &server,
        "/v1/auth/device/start",
        json!({"provider": "github"}),
    )
    .await?;
    let started: Started = serde_json::from_value(answer).map_err(unexpected)?;
    let url = started
        .verification_uri_complete
        .unwrap_or(started.verification_uri);
    // The app opens this address: only a web page, whatever the server says.
    if !url.starts_with("https://") {
        return Err(unexpected("a sign-in page that is not https"));
    }
    Ok(CodeSignIn {
        user_code: started.user_code,
        url,
        interval_seconds: started.interval.max(1),
        server,
        device_code: started.device_code,
    })
}

pub(crate) async fn check_code(
    http: &reqwest::Client,
    sign_in: &CodeSignIn,
) -> Result<CodeProgress> {
    let answer = post(
        http,
        &sign_in.server,
        "/v1/auth/device/poll",
        json!({"provider": "github", "deviceCode": sign_in.device_code}),
    )
    .await?;
    match answer["status"].as_str() {
        Some("pending") => Ok(CodeProgress::Waiting),
        Some("slowDown") => Ok(CodeProgress::SlowDown {
            interval_seconds: answer["interval"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .unwrap_or(0)
                .max(sign_in.interval_seconds + 5),
        }),
        Some("complete") => Ok(CodeProgress::SignedIn {
            session: session(&sign_in.server, &answer)?,
        }),
        Some("denied") => Err(AstraError::Denied),
        Some("expired") => Err(AstraError::Expired),
        _ => Err(unexpected("an unknown sign-in status")),
    }
}

pub(crate) async fn developer(http: &reqwest::Client, server: &str, name: &str) -> Result<Session> {
    let server = server_url(server)?;
    let answer = post(
        http,
        &server,
        "/v1/auth/dev-token",
        json!({"name": name.trim()}),
    )
    .await?;
    session(&server, &answer)
}

fn session(server: &str, answer: &Value) -> Result<Session> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Issued {
        token: String,
        workspace_id: String,
        person: astra_protocol::Person,
        expires_at: String,
    }
    let issued: Issued = serde_json::from_value(answer["session"].clone()).map_err(unexpected)?;
    Ok(Session {
        server: server.into(),
        token: issued.token,
        workspace_id: issued.workspace_id,
        person_id: issued.person.id,
        person_name: issued.person.name,
        expires_at: issued.expires_at,
    })
}

fn unexpected(e: impl std::fmt::Display) -> AstraError {
    AstraError::Server {
        detail: e.to_string(),
    }
}

/// The relay's error names, as what the person can do about them.
fn named_error(name: &str) -> AstraError {
    match name {
        "denied" => AstraError::Denied,
        "expired" | "invalidCode" => AstraError::Expired,
        "network" => AstraError::Network,
        "notConfigured"
        | "deviceFlowDisabled"
        | "badClientId"
        | "badProvider"
        | "redirectNotConfigured"
        | "badRedirect"
        | "notFound" => AstraError::NotOffered,
        other => unexpected(other),
    }
}

async fn post(http: &reqwest::Client, server: &str, path: &str, body: Value) -> Result<Value> {
    let response = http
        .post(format!("{server}{path}"))
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            tracing::info!(error = %e, "sign-in request failed");
            AstraError::Network
        })?;
    let status = response.status();
    let answer: Value = response.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(answer);
    }
    Err(match answer["error"].as_str() {
        Some(name) => named_error(name),
        None => unexpected(status),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_addresses_as_typed() {
        let ok = |s: &str| server_url(s).expect(s);
        assert_eq!(ok(" sync.example.com/ "), "https://sync.example.com");
        assert_eq!(ok("127.0.0.1:8787"), "http://127.0.0.1:8787");
        assert_eq!(ok("http://192.168.1.4:8787"), "http://192.168.1.4:8787");
        assert_eq!(ok("https://x.dev/astra/"), "https://x.dev/astra");
        for bad in ["", "   ", "ftp://x.dev", "https://me:pw@x.dev", "http://"] {
            assert_eq!(server_url(bad), Err(AstraError::BadServer), "{bad:?}");
        }
    }

    #[test]
    fn begins_with_a_challenge_and_keeps_the_verifier() {
        let a = begin("sync.example.com").expect("begin");
        let url = url::Url::parse(&a.url).expect("url");
        assert_eq!(url.path(), "/v1/auth/clerk/begin");
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["redirect"], CALLBACK);
        assert_eq!(
            q["challenge"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(&a.verifier))
        );
        assert!(!a.url.contains(&a.verifier));
        assert_ne!(
            a.verifier,
            begin("sync.example.com").expect("begin").verifier
        );
    }

    #[test]
    fn a_session_never_prints_its_token() {
        let s = Session {
            server: "https://x.dev".into(),
            token: "secret-token".into(),
            workspace_id: "ws".into(),
            person_id: "p".into(),
            person_name: "Lin".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
        };
        assert!(!format!("{s:?}").contains("secret-token"));
        assert_eq!(
            crate::decode_session(crate::encode_session(s.clone())),
            Some(s.clone())
        );
        let old = Session {
            expires_at: "2020-01-01T00:00:00Z".into(),
            ..s
        };
        assert_eq!(crate::decode_session(crate::encode_session(old)), None);
        assert_eq!(crate::decode_session("{".into()), None);
    }
}
