//! What the two REST providers share: an HTTP client that may carry a key, and parsing that puts up with a
//! field of the wrong type.

use std::time::Duration;

use crate::GpuError;

/// An HTTP client that may carry a provider key: no redirects (one could take the key to another host), and
/// bounded waits. `https_only` is off only for tests against a mock server.
pub(crate) fn client(https_only: bool) -> Result<reqwest::Client, GpuError> {
    reqwest::Client::builder()
        .user_agent("astra-gpu")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .https_only(https_only)
        .build()
        .map_err(|e| GpuError::Http(format!("Could not set up HTTPS: {e}")))
}

/// `<base><path>?<query>`, with the query values encoded.
pub(crate) fn url(
    base: &str,
    path: &str,
    query: &[(&str, &str)],
) -> Result<reqwest::Url, GpuError> {
    let mut url = reqwest::Url::parse(&format!("{base}{path}"))
        .map_err(|_| GpuError::Http("Not a provider address.".into()))?;
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    Ok(url)
}

/// A request that got no answer, in words. The address is left out: it says nothing a person needs.
pub(crate) fn unreachable(who: &str, e: &reqwest::Error) -> GpuError {
    GpuError::Http(if e.is_timeout() {
        format!("{who} did not answer in time.")
    } else if e.is_connect() {
        format!("Could not reach {who}. Check your network connection.")
    } else {
        format!("The request to {who} failed.")
    })
}

/// An answer that is not the JSON the provider documents.
pub(crate) fn unreadable(who: &str) -> GpuError {
    GpuError::Http(format!("{who} sent an answer Astra could not read."))
}

/// Longest provider message shown to people.
const MESSAGE_CHARS: usize = 400;

pub(crate) fn truncate(s: &str) -> String {
    let s = s.trim();
    match s.char_indices().nth(MESSAGE_CHARS) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

/// Field readers for an API that could not be tried against a live account: a `null`, a number sent as a
/// string or a string sent as a number reads as the nearest value instead of failing the whole answer.
pub(crate) mod lenient {
    use serde::{Deserialize, Deserializer};
    use serde_json::Value;

    fn as_f64(v: &Value) -> Option<f64> {
        match v {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse().ok(),
            _ => None,
        }
        .filter(|n| n.is_finite())
    }

    pub(crate) fn string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::String(s) => s,
            Value::Number(n) => n.to_string(),
            _ => String::new(),
        })
    }

    /// A whole number, rounded; 0 when it is missing, negative or not a number.
    pub(crate) fn u32<'de, D: Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
        Ok(opt_u32(d)?.unwrap_or(0))
    }

    pub(crate) fn opt_u32<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
        Ok(as_f64(&Value::deserialize(d)?)
            .filter(|n| *n >= 0.0 && *n <= f64::from(u32::MAX))
            .map(|n| n.round() as u32))
    }

    pub(crate) fn opt_f64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
        Ok(as_f64(&Value::deserialize(d)?))
    }

    pub(crate) fn i64<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        Ok(as_f64(&Value::deserialize(d)?).map_or(0, |n| n.round() as i64))
    }

    pub(crate) fn opt_bool<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::Bool(b) => Some(b),
            Value::Number(n) => n.as_f64().map(|n| n != 0.0),
            Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" => Some(true),
                "false" | "0" => Some(false),
                _ => None,
            },
            _ => None,
        })
    }

    /// `null` reads as the default (an empty list, an empty object).
    pub(crate) fn or_default<'de, D, T>(d: D) -> Result<T, D::Error>
    where
        D: Deserializer<'de>,
        T: Deserialize<'de> + Default,
    {
        Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
    }
}
