//! Astra Member from this app (docs/PROTOCOL.md "Billing"): the shell asks the sync server it is signed in to
//! for Stripe's page, with the session token it keeps, and opens that page in the default browser itself
//! (`billing_open`), whatever domain Stripe serves it from. Stripe sends the browser back to the relay's own page
//! (`/v1/billing/done`), so nobody signs in to the web app on the way. The Stripe keys stay on the relay. Std and
//! serde only, so it is tested without the Tauri toolchain.

use serde_json::{Value, json};

/// The relay call for `action` (`upgrade`: Stripe Checkout; `manage`: Stripe's billing portal) on the sync server
/// at `server` (its HTTP base): the path, and the body with the address Stripe comes back to. `level` is the
/// membership to buy with `upgrade` (`sync`, `pro`, `max`; Sync when `None`), or with `manage` the one to switch a
/// paid plan to (the portal's home when `None`); anything else is refused.
pub fn request(server: &str, action: &str, level: Option<&str>) -> Option<(&'static str, Value)> {
    let back = format!("{}/v1/billing/done", server.trim_end_matches('/'));
    let level = match level {
        None => None,
        Some(l @ ("sync" | "pro" | "max")) => Some(l),
        Some(_) => return None,
    };
    match action {
        "upgrade" => Some((
            "/v1/billing/checkout",
            json!({ "returnUrl": back, "level": level.unwrap_or("sync") }),
        )),
        "manage" => Some((
            "/v1/billing/portal",
            match level {
                Some(level) => json!({ "returnUrl": back, "level": level }),
                None => json!({ "returnUrl": back }),
            },
        )),
        _ => None,
    }
}

/// The page to open from the relay's answer (`{url}`). Only an `https` address is opened: the answer is another
/// machine's, and the system browser is not the place for any other scheme it might name.
pub fn page(answer: &Value) -> Option<String> {
    answer["url"]
        .as_str()
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_for_checkout_or_the_portal_and_comes_back_to_the_relay() {
        let (path, body) = request("https://sync.example.com/", "upgrade", None).expect("upgrade");
        assert_eq!(path, "/v1/billing/checkout");
        assert_eq!(
            body["returnUrl"],
            "https://sync.example.com/v1/billing/done"
        );
        assert_eq!(body["level"], "sync");
        let (_, body) =
            request("https://sync.example.com", "upgrade", Some("max")).expect("upgrade");
        assert_eq!(body["level"], "max");
        assert!(request("https://sync.example.com", "upgrade", Some("ultra")).is_none());
        let (path, body) = request("http://127.0.0.1:8080", "manage", None).expect("manage");
        assert_eq!(path, "/v1/billing/portal");
        assert_eq!(body["returnUrl"], "http://127.0.0.1:8080/v1/billing/done");
        assert!(body.get("level").is_none());
        let (path, body) =
            request("https://sync.example.com", "manage", Some("pro")).expect("switch");
        assert_eq!(path, "/v1/billing/portal");
        assert_eq!(body["level"], "pro");
        assert!(request("https://sync.example.com", "manage", Some("ultra")).is_none());
        assert!(request("https://sync.example.com", "refund", None).is_none());
    }

    #[test]
    fn opens_only_an_https_page() {
        let stripe = json!({"url": "https://checkout.stripe.com/c/pay/cs_1"});
        assert_eq!(
            page(&stripe).as_deref(),
            Some("https://checkout.stripe.com/c/pay/cs_1")
        );
        // Stripe serves Checkout from the account's own domain when one is set up.
        let custom = json!({"url": "https://pay.example.com/c/pay/cs_1"});
        assert_eq!(
            page(&custom).as_deref(),
            Some("https://pay.example.com/c/pay/cs_1")
        );
        assert_eq!(page(&json!({"url": "file:///etc/passwd"})), None);
        assert_eq!(page(&json!({"url": "http://checkout.example.com/"})), None);
        assert_eq!(page(&json!({})), None);
    }
}
