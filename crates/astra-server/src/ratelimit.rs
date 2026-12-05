//! Per-client token-bucket rate limiting.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Mutex;
use std::time::Instant;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::AppState;

/// A token bucket per client key.
pub struct Limiter {
    per_min: f64,
    burst: f64,
    buckets: Mutex<HashMap<String, (f64, Instant)>>,
}

impl Limiter {
    /// `per_min` requests per minute, bursting up to `per_min / 4` (at least 10).
    pub fn new(per_min: u32) -> Self {
        let per_min = f64::from(per_min.max(1));
        Limiter {
            per_min,
            burst: (per_min / 4.0).max(10.0),
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Take one token for `key`.
    pub fn check(&self, key: &str) -> bool {
        let now = Instant::now();
        let Ok(mut b) = self.buckets.lock() else {
            return true;
        };
        if b.len() > 50_000 {
            let per_sec = self.per_min / 60.0;
            let burst = self.burst;
            b.retain(|_, (tokens, at)| {
                *tokens + now.duration_since(*at).as_secs_f64() * per_sec < burst
            });
        }
        let (tokens, at) = b.entry(key.to_string()).or_insert((self.burst, now));
        *tokens =
            (*tokens + now.duration_since(*at).as_secs_f64() * self.per_min / 60.0).min(self.burst);
        *at = now;
        if *tokens >= 1.0 {
            *tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

/// Client key: the `X-Forwarded-For` address `proxy_hops` from the end, else the peer address.
///
/// Each proxy in front of the relay appends the address it saw the request come from, so only the last
/// `proxy_hops` entries are trustworthy; anything before them is whatever the client sent, and keying on the first
/// entry would let every request pick a fresh bucket. Cloud Run's own front end is one hop (`ASTRA_PROXY_HOPS=1`,
/// the default); a Google load balancer in front of Cloud Run adds its own address after the client's, so two.
pub fn client_key(req: &Request, proxy_hops: usize) -> String {
    if let Some(xff) = req
        .headers()
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
    {
        let hops: Vec<&str> = xff
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        // Fewer entries than proxies: the request skipped one of them; the first entry is the best there is.
        if let Some(addr) = hops
            .len()
            .checked_sub(proxy_hops.max(1))
            .map(|i| hops[i])
            .or(hops.first().copied())
        {
            return addr.to_string();
        }
    }
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip().to_string())
        .unwrap_or_default()
}

/// Axum middleware.
pub async fn middleware(State(state): State<AppState>, req: Request, next: Next) -> Response {
    if !state
        .limiter
        .check(&client_key(&req, state.config.proxy_hops))
    {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            axum::Json(serde_json::json!({"error": "rateLimited"})),
        )
            .into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(xff: Option<&str>) -> Request {
        let mut b = Request::builder().uri("/v1/me");
        if let Some(v) = xff {
            b = b.header("x-forwarded-for", v);
        }
        b.body(axum::body::Body::empty()).unwrap()
    }

    #[test]
    fn keys_on_the_address_the_proxy_saw() {
        // Cloud Run directly: the client may prepend anything; Google appends the real address last.
        assert_eq!(client_key(&req(Some("203.0.113.9")), 1), "203.0.113.9");
        assert_eq!(
            client_key(&req(Some("6.6.6.6, 203.0.113.9")), 1),
            "203.0.113.9"
        );
        // Behind a load balancer: <client-sent…>, <client>, <load balancer>.
        assert_eq!(
            client_key(&req(Some("6.6.6.6, 203.0.113.9, 34.1.2.3")), 2),
            "203.0.113.9"
        );
        assert_eq!(
            client_key(&req(Some("203.0.113.9, 34.1.2.3")), 2),
            "203.0.113.9"
        );
        // Fewer entries than hops, or none: the best there is.
        assert_eq!(client_key(&req(Some("203.0.113.9")), 2), "203.0.113.9");
        assert_eq!(client_key(&req(None), 1), "");
    }

    #[test]
    fn bucket_limits() {
        let l = Limiter::new(60);
        let ok = (0..20).filter(|_| l.check("a")).count();
        assert_eq!(ok, 15);
        assert!(l.check("b"));
    }
}
