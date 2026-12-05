//! The web app's static files (`ASTRA_WEB_DIR`), served by the relay itself at its own origin.
//!
//! Used when one Cloud Run service is all of Astra: a `*.cloud.run` custom URL maps to exactly one service, so the
//! relay serves the web app at `/` and keeps `/v1/*`, `/healthz` and `/readyz` for itself. Mirrors
//! `apps/web/nginx.conf.template`: hashed assets under `/assets/` are immutable and a missing one is a 404, every
//! other path revalidates, and client-side routes (`/missions/m-014`) fall back to the app shell. `/v1/*` never
//! falls back: an unknown API path is a 404, not HTML.

use std::path::Path;

use axum::Router;
use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};

/// Headers on every web response: the same as the CDN's and nginx's.
const SECURITY_HEADERS: [(HeaderName, &str); 6] = [
    (
        header::STRICT_TRANSPORT_SECURITY,
        "max-age=31536000; includeSubDomains",
    ),
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (header::REFERRER_POLICY, "strict-origin-when-cross-origin"),
    (
        HeaderName::from_static("permissions-policy"),
        "camera=(), microphone=(), geolocation=()",
    ),
    // No other site may frame the app (clickjacking).
    (header::X_FRAME_OPTIONS, "DENY"),
    (header::CONTENT_SECURITY_POLICY, "frame-ancestors 'none'"),
];

/// Hashed build assets never change.
const IMMUTABLE: &str = "public, max-age=31536000, immutable";

/// The web app in `dir` (a Vite build: `index.html`, `sw.js`, `assets/…`), for the router's fallback.
pub fn router(dir: &Path) -> Router {
    let shell = ServeFile::new(dir.join("index.html"));
    Router::new()
        // An unknown API path is the API's 404, never the app shell.
        .route("/v1", any(not_found))
        .route("/v1/{*rest}", any(not_found))
        // A missing asset is a 404, not the app shell (a stale page asking for an old bundle).
        .nest_service("/assets", ServeDir::new(dir.join("assets")))
        .fallback_service(
            ServeDir::new(dir)
                .append_index_html_on_directories(true)
                .fallback(shell),
        )
        .layer(middleware::from_fn(headers))
        .layer(CompressionLayer::new())
}

async fn not_found() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({"error": "notFound"})),
    )
}

async fn headers(req: Request, next: Next) -> Response {
    let asset = req.uri().path().starts_with("/assets/");
    let mut res = next.run(req).await;
    let cache = if asset && res.status().is_success() {
        IMMUTABLE
    } else {
        "no-cache"
    };
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    for (name, value) in SECURITY_HEADERS {
        h.insert(name, HeaderValue::from_static(value));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    fn site() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.html"), "<!doctype html>shell").unwrap();
        std::fs::write(
            dir.path().join("sw.js"),
            "self.addEventListener('fetch', () => {})",
        )
        .unwrap();
        std::fs::write(dir.path().join("manifest.webmanifest"), "{}").unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/index-abc123.js"), "console.log(1)").unwrap();
        dir
    }

    async fn get(app: &Router, path: &str) -> (StatusCode, axum::http::HeaderMap, String) {
        let res = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, headers, String::from_utf8_lossy(&body).into_owned())
    }

    #[tokio::test]
    async fn serves_the_shell_assets_and_client_routes() {
        let dir = site();
        let app = router(dir.path());

        let (status, h, body) = get(&app, "/").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("shell"));
        assert_eq!(h[header::CACHE_CONTROL], "no-cache");
        assert_eq!(h[header::X_FRAME_OPTIONS], "DENY");
        assert_eq!(
            h[header::STRICT_TRANSPORT_SECURITY],
            "max-age=31536000; includeSubDomains"
        );

        // A client-side route is the app shell.
        let (status, h, body) = get(&app, "/missions/m-014").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("shell"));
        assert_eq!(h[header::CACHE_CONTROL], "no-cache");

        // Hashed assets are immutable; a missing one is a 404, not the shell.
        let (status, h, body) = get(&app, "/assets/index-abc123.js").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, "console.log(1)");
        assert_eq!(h[header::CACHE_CONTROL], IMMUTABLE);
        let (status, h, _) = get(&app, "/assets/index-old.js").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(h[header::CACHE_CONTROL], "no-cache");

        // The service worker and manifest always revalidate.
        let (status, h, _) = get(&app, "/sw.js").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(h[header::CACHE_CONTROL], "no-cache");
        let (_, h, _) = get(&app, "/manifest.webmanifest").await;
        assert_eq!(h[header::CONTENT_TYPE], "application/manifest+json");
    }

    #[tokio::test]
    async fn unknown_api_paths_are_not_the_shell() {
        let dir = site();
        let app = router(dir.path());
        for path in ["/v1", "/v1/nope", "/v1/auth/whatever"] {
            let (status, h, body) = get(&app, path).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
            assert!(body.contains("notFound"), "{path}");
            assert!(
                h[header::CONTENT_TYPE]
                    .to_str()
                    .unwrap()
                    .starts_with("application/json")
            );
        }
    }
}
