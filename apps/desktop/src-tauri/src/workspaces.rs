//! Shared workspaces on the sync server this app is signed in to (docs/PROTOCOL.md "Shared workspaces"): list
//! them, make an invite link, switch, and join with an invite. The relay's session token stays in this shell's
//! settings; the webview only ever sees the results.

use serde_json::Value;

/// Error codes the relay answers with that the app explains (shared workspaces, then Astra Member, whose calls
/// go through here too); anything else is `server`.
const KNOWN: [&str; 15] = [
    "unauthorized",
    "notMember",
    "ownerRequired",
    "invitesDisabled",
    "invalidInvite",
    "badAccess",
    "notConfigured",
    "badRedirect",
    "alreadyPro",
    "noSubscription",
    // The cloud sandbox.
    "proRequired",
    "dailyLimit",
    "unavailable",
    "elsewhere",
    "rateLimited",
];

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("Astra desktop")
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "network".to_string())
}

/// Calls the relay at `server` (its HTTP base) with the session `token`. Errors are the codes above, `network`
/// or `server`.
pub async fn call(
    server: &str,
    token: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let url = format!("{}{path}", server.trim_end_matches('/'));
    let mut req = client()?.request(method, url).bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.map_err(|_| "network".to_string())?;
    let status = resp.status();
    let json: Value = resp.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(json);
    }
    let code = json["error"].as_str().unwrap_or_default();
    Err(KNOWN
        .iter()
        .find(|k| **k == code)
        .map_or("server", |k| k)
        .to_string())
}

/// The invite code in a pasted join link (`…#astraInvite=<code>`, `astra://join?invite=<code>`) or the code itself.
pub fn invite_code(input: &str) -> Option<String> {
    let raw = input.trim();
    let is_code = |s: &str| {
        let parts: Vec<&str> = s.split('.').collect();
        parts.len() == 3
            && parts.iter().all(|p| {
                !p.is_empty()
                    && p.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
    };
    if is_code(raw) {
        return Some(raw.to_string());
    }
    let (base, fragment) = raw.split_once('#').unwrap_or((raw, ""));
    let query = base.split_once('?').map_or("", |(_, q)| q);
    fragment
        .split('&')
        .chain(query.split('&'))
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, _)| *k == "astraInvite" || *k == "invite")
        .map(|(_, v)| v.to_string())
        .filter(|v| is_code(v))
}

#[cfg(test)]
mod tests {
    #[test]
    fn invite_codes_from_links() {
        let code = "aaa.bbb-_.ccc";
        assert_eq!(super::invite_code(code).as_deref(), Some(code));
        assert_eq!(
            super::invite_code(&format!("https://app.astra.dev/#astraInvite={code}")).as_deref(),
            Some(code)
        );
        assert_eq!(
            super::invite_code(&format!(" https://app.astra.dev/?astraInvite={code}\n")).as_deref(),
            Some(code)
        );
        assert_eq!(
            super::invite_code(&format!("astra://join?invite={code}")).as_deref(),
            Some(code)
        );
        assert_eq!(super::invite_code("https://app.astra.dev/settings"), None);
        assert_eq!(super::invite_code("a.b"), None);
        assert_eq!(
            super::invite_code("https://x/?astraInvite=a.b.c/../d"),
            None
        );
    }
}
