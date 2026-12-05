//! Astra Member from this app (docs/PROTOCOL.md "Billing"): the shell asks the sync server it is signed in to
//! for Stripe's page, with the session token it keeps, and the app opens that page in the system browser. Stripe
//! sends the browser back to the relay's own page (`/v1/billing/done`), so nobody signs in to the web app on the
//! way. The Stripe keys stay on the relay. Std and serde only, so it is tested without the Tauri toolchain.

use serde_json::{Value, json};

/// The relay call for `action` (`upgrade`: Stripe Checkout; `manage`: Stripe's billing portal) on the sync server
/// at `server` (its HTTP base): the path, and the body with the address Stripe comes back to.
pub fn request(server: &str, action: &str) -> Option<(&'static str, Value)> {
    let path = match action {
        "upgrade" => "/v1/billing/checkout",
        "manage" => "/v1/billing/portal",
        _ => return None,
    };
    let back = format!("{}/v1/billing/done", server.trim_end_matches('/'));
    Some((path, json!({ "returnUrl": back })))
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
        let (path, body) = request("https://sync.example.com/", "upgrade").expect("upgrade");
        assert_eq!(path, "/v1/billing/checkout");
        assert_eq!(
            body["returnUrl"],
            "https://sync.example.com/v1/billing/done"
        );
        let (path, body) = request("http://127.0.0.1:8080", "manage").expect("manage");
        assert_eq!(path, "/v1/billing/portal");
        assert_eq!(body["returnUrl"], "http://127.0.0.1:8080/v1/billing/done");
        assert!(request("https://sync.example.com", "refund").is_none());
    }

    /// The webview may only open addresses its capability lists, and it refuses the rest without a word.
    #[test]
    fn the_webview_may_open_stripes_pages() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).expect("json");
        let allowed: Vec<&str> = capability["permissions"]
            .as_array()
            .expect("permissions")
            .iter()
            .filter(|p| p["identifier"] == "opener:allow-open-url")
            .flat_map(|p| p["allow"].as_array().expect("allow"))
            .filter_map(|a| a["url"].as_str())
            .collect();
        // Checkout to become a member, the billing portal to manage it.
        assert!(allowed.contains(&"https://checkout.stripe.com/*"));
        assert!(allowed.contains(&"https://billing.stripe.com/*"));
    }

    #[test]
    fn opens_only_an_https_page() {
        let stripe = json!({"url": "https://checkout.stripe.com/c/pay/cs_1"});
        assert_eq!(
            page(&stripe).as_deref(),
            Some("https://checkout.stripe.com/c/pay/cs_1")
        );
        assert_eq!(page(&json!({"url": "file:///etc/passwd"})), None);
        assert_eq!(page(&json!({"url": "http://checkout.example.com/"})), None);
        assert_eq!(page(&json!({})), None);
    }
}
