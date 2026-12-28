//! What the trackers share: an HTTP client that may carry a key, and answers put into words.

use std::time::Duration;

use serde_json::Value;

use crate::{IssuesError, Tracker};

/// An HTTP client that may carry a key: no redirects (one could take the key to another host), and bounded waits.
/// `https_only` is off only for tests against a mock server.
pub(crate) fn client(https_only: bool) -> Result<reqwest::Client, IssuesError> {
    reqwest::Client::builder()
        .user_agent("astra-issues")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .https_only(https_only)
        .build()
        .map_err(|e| IssuesError::Http(format!("Could not set up HTTPS: {e}")))
}

/// Sends a request and reads its JSON (`Null` for an empty answer). A refusal becomes an error in the tracker's
/// own words where it gives any.
pub(crate) async fn send(
    tracker: Tracker,
    request: reqwest::RequestBuilder,
) -> Result<Value, IssuesError> {
    let who = tracker.name();
    let answer = request.send().await.map_err(|e| {
        // The address is left out: it says nothing a person needs.
        IssuesError::Http(if e.is_timeout() {
            format!("{who} did not answer in time.")
        } else if e.is_connect() {
            format!("Could not reach {who}. Check your network connection.")
        } else {
            format!("The request to {who} failed.")
        })
    })?;
    let status = answer.status().as_u16();
    let text = answer
        .text()
        .await
        .map_err(|_| IssuesError::Http(format!("{who} stopped answering.")))?;
    let json: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    match status {
        200..=299 if json.is_null() && !text.trim().is_empty() => Err(unreadable(tracker)),
        200..=299 => Ok(json),
        401 => Err(IssuesError::BadKey(tracker)),
        429 => Err(IssuesError::Http(format!(
            "{who} is limiting requests. Try again in a few minutes."
        ))),
        _ if tracker == Tracker::Linear && json["errors"].is_array() => Ok(json),
        _ => Err(IssuesError::Http(match reason(&json) {
            Some(reason) => format!("{who}: {reason}"),
            None if status == 404 => format!("{who} has no such issue, or the key cannot see it."),
            None => format!("{who} answered with an error ({status})."),
        })),
    }
}

/// The tracker's own explanation: GitHub's `message`, Jira's `errorMessages` and `errors`, Asana's `errors`.
fn reason(v: &Value) -> Option<String> {
    let text = v["message"]
        .as_str()
        .or_else(|| v["errorMessages"][0].as_str())
        .or_else(|| v["errors"][0]["message"].as_str())
        .or_else(|| v["errors"].as_object()?.values().next()?.as_str())?
        .trim();
    (!text.is_empty() && text != "Not Found").then(|| text.chars().take(300).collect())
}

pub(crate) fn unreadable(tracker: Tracker) -> IssuesError {
    IssuesError::Http(format!(
        "{} sent an answer Astra could not read.",
        tracker.name()
    ))
}

pub(crate) fn text(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The `name` of each item of a list; plain strings count as names.
pub(crate) fn names(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| text(&l["name"]).or_else(|| text(l)))
        .collect()
}
