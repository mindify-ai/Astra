//! Astra Agent on Astra Cloud: the relay runs the hosted agent with its own key, for Astra Members (the trial
//! included), so the runner node sends only the task. The session token goes to the relay alone, with redirects
//! off, and is never logged.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

/// Astra Agent: nobody is signed in to a sync server.
pub const AGENT_SIGN_IN: &str =
    "Sign in to Astra to use Astra Agent. It comes with Astra Member and its free trial.";
/// Astra Agent: the relay no longer accepts the session.
pub const AGENT_SESSION_ENDED: &str =
    "Your Astra session has ended. Sign in again to use Astra Agent.";
/// Astra Agent: the person is not an Astra Member.
pub const AGENT_MEMBERS: &str =
    "Astra Agent comes with Astra Member. Start the free trial in Settings to use it.";
/// Astra Agent: the relay does not run it.
pub const AGENT_NOT_OFFERED: &str = "This sync server does not offer Astra Agent.";
/// Astra Agent: too many runs at once, or in a minute.
pub const AGENT_BUSY: &str = "Astra Agent is busy with your other runs. Try again in a minute.";
/// Astra Agent: the day's runs are spent.
pub const AGENT_DAILY_LIMIT: &str =
    "Astra Agent has reached today's limit. Try again tomorrow (UTC).";
/// Astra Agent: the run took too long.
pub const AGENT_TIMEOUT: &str = "Astra Agent took too long to answer.";
/// Astra Agent: the relay or the agent could not be reached.
pub const AGENT_UNREACHABLE: &str = "Could not reach Astra Agent. Check your connection.";

/// The relay's Astra Agent, as the runtime sees it.
#[async_trait::async_trait]
pub trait LlmGateway: Send + Sync {
    /// Runs one task on Astra Agent on Astra Cloud. Ok: the agent's reply body, as the relay passed it on.
    /// Err is a plain sentence for the person.
    async fn agent_run(&self, _task: &str) -> Result<String, String> {
        Err(AGENT_NOT_OFFERED.into())
    }
    /// Whether Astra Agent could run right now (signed in, offered here, a member). Starts no run.
    async fn agent_check(&self) -> Result<(), String> {
        Err(AGENT_NOT_OFFERED.into())
    }
}

/// The relay session of this node right now: its HTTP base (no trailing slash) and the session token, or
/// `None` when nobody is signed in. Asked every time, so signing in or out needs no restart.
pub type RelaySession = Arc<dyn Fn() -> Option<(String, String)> + Send + Sync>;

/// How long the relay may take to answer.
const TIMEOUT: Duration = Duration::from_secs(20);
/// How long one Astra Agent run may take: a little longer than the relay gives it.
const AGENT_RUN_TIMEOUT: Duration = Duration::from_secs(16 * 60);

/// The gateway of the relay this node is signed in to.
pub struct RelayGateway {
    session: RelaySession,
    /// `None` when no HTTP client could be built; every call then says the relay is unreachable.
    http: Option<reqwest::Client>,
    /// For Astra Agent runs, which take minutes.
    run_http: Option<reqwest::Client>,
}

impl RelayGateway {
    /// A gateway that asks `session` for the relay and the token on every call.
    pub fn new(session: RelaySession) -> Self {
        // No redirects: one could take the session token to another host.
        let client = |timeout| {
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(timeout)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .ok()
        };
        RelayGateway {
            session,
            http: client(TIMEOUT),
            run_http: client(AGENT_RUN_TIMEOUT),
        }
    }

    /// The relay's base and the session, for Astra Agent.
    fn agent_parts(&self) -> Result<(String, String), String> {
        (self.session)()
            .filter(|(base, token)| !base.trim().is_empty() && !token.trim().is_empty())
            .map(|(base, token)| (base.trim().trim_end_matches('/').to_string(), token))
            .ok_or_else(|| AGENT_SIGN_IN.to_string())
    }
}

/// The sentence for an Astra Agent answer that is not a `200`.
fn agent_refusal(status: reqwest::StatusCode, body: &str) -> String {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    match (status.as_u16(), v["error"].as_str().unwrap_or_default()) {
        (401, _) => AGENT_SESSION_ENDED.into(),
        (403, _) => AGENT_MEMBERS.into(),
        // `404`: a relay from before Astra Agent was hosted.
        (404 | 503, _) => AGENT_NOT_OFFERED.into(),
        (429, "dailyLimit") => AGENT_DAILY_LIMIT.into(),
        (429, _) => AGENT_BUSY.into(),
        (504, _) => AGENT_TIMEOUT.into(),
        (502, "upstream") => {
            let code = v["status"].as_u64().unwrap_or(0);
            match v["detail"]
                .as_str()
                .map(str::trim)
                .filter(|d| !d.is_empty())
            {
                Some(detail) => format!("Astra Agent failed: HTTP {code}: {detail}"),
                None => format!("Astra Agent failed: HTTP {code}"),
            }
        }
        _ => AGENT_UNREACHABLE.into(),
    }
}

#[async_trait::async_trait]
impl LlmGateway for RelayGateway {
    async fn agent_run(&self, task: &str) -> Result<String, String> {
        let (base, session) = self.agent_parts()?;
        let http = self
            .run_http
            .as_ref()
            .ok_or_else(|| AGENT_UNREACHABLE.to_string())?;
        let response = http
            .post(format!("{base}/v1/agent/run"))
            .bearer_auth(session)
            .json(&json!({ "task": task }))
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    AGENT_TIMEOUT
                } else {
                    AGENT_UNREACHABLE
                }
                .to_string()
            })?;
        let status = response.status();
        let body = response
            .text()
            .await
            .map_err(|_| AGENT_UNREACHABLE.to_string())?;
        if status != reqwest::StatusCode::OK {
            return Err(agent_refusal(status, &body));
        }
        Ok(body)
    }

    async fn agent_check(&self) -> Result<(), String> {
        let (base, session) = self.agent_parts()?;
        let http = self
            .http
            .as_ref()
            .ok_or_else(|| AGENT_UNREACHABLE.to_string())?;
        let response = http
            .get(format!("{base}/v1/agent"))
            .bearer_auth(session)
            .send()
            .await
            .map_err(|_| AGENT_UNREACHABLE.to_string())?;
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if status != reqwest::StatusCode::OK {
            return Err(agent_refusal(status, &body));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use wiremock::matchers::{body_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;

    fn gateway(base: &str) -> RelayGateway {
        let base = base.to_string();
        RelayGateway::new(Arc::new(move || Some((base.clone(), "session-1".into()))))
    }

    async fn relay(verb: &str, at: &str, response: ResponseTemplate) -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method(verb))
            .and(path(at))
            .and(header("authorization", "Bearer session-1"))
            .respond_with(response)
            .mount(&server)
            .await;
        server
    }

    #[tokio::test]
    async fn agent_run_sends_only_the_task_and_returns_the_reply() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/agent/run"))
            .and(header("authorization", "Bearer session-1"))
            .and(body_json(json!({"task": "Benchmark routing"})))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"outputs": {"result": "done"}})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let body = gateway(&server.uri())
            .agent_run("Benchmark routing")
            .await
            .expect("run");
        assert_eq!(
            serde_json::from_str::<Value>(&body).expect("json"),
            json!({"outputs": {"result": "done"}})
        );
    }

    #[tokio::test]
    async fn agent_refusals_are_sentences_for_the_person() {
        for (status, body, sentence) in [
            (
                401,
                json!({"error": "unauthorized"}),
                AGENT_SESSION_ENDED.to_string(),
            ),
            (
                403,
                json!({"error": "proRequired"}),
                AGENT_MEMBERS.to_string(),
            ),
            (
                503,
                json!({"error": "notConfigured"}),
                AGENT_NOT_OFFERED.to_string(),
            ),
            (404, json!({}), AGENT_NOT_OFFERED.to_string()),
            (429, json!({"error": "tooMany"}), AGENT_BUSY.to_string()),
            (
                429,
                json!({"error": "dailyLimit"}),
                AGENT_DAILY_LIMIT.to_string(),
            ),
            (504, json!({"error": "timeout"}), AGENT_TIMEOUT.to_string()),
            (
                502,
                json!({"error": "upstream", "status": 500, "detail": "boom"}),
                "Astra Agent failed: HTTP 500: boom".to_string(),
            ),
            (
                502,
                json!({"error": "unreachable"}),
                AGENT_UNREACHABLE.to_string(),
            ),
        ] {
            let server = relay(
                "POST",
                "/v1/agent/run",
                ResponseTemplate::new(status).set_body_json(body.clone()),
            )
            .await;
            let e = gateway(&server.uri()).agent_run("go").await.unwrap_err();
            assert_eq!(e, sentence, "run, HTTP {status} {body}");
            let server = relay(
                "GET",
                "/v1/agent",
                ResponseTemplate::new(status).set_body_json(body.clone()),
            )
            .await;
            let e = gateway(&server.uri()).agent_check().await.unwrap_err();
            assert_eq!(e, sentence, "check, HTTP {status} {body}");
        }
        let server = relay(
            "GET",
            "/v1/agent",
            ResponseTemplate::new(200).set_body_json(json!({"enabled": true})),
        )
        .await;
        assert_eq!(gateway(&server.uri()).agent_check().await, Ok(()));
        let none = RelayGateway::new(Arc::new(|| None));
        assert_eq!(none.agent_run("go").await.unwrap_err(), AGENT_SIGN_IN);
        assert_eq!(none.agent_check().await.unwrap_err(), AGENT_SIGN_IN);
    }

    #[tokio::test]
    async fn the_session_token_never_follows_a_redirect() {
        let elsewhere = MockServer::start().await;
        Mock::given(wiremock::matchers::any())
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"enabled": true})))
            .expect(0)
            .mount(&elsewhere)
            .await;
        let server = MockServer::start().await;
        Mock::given(wiremock::matchers::any())
            .respond_with(
                ResponseTemplate::new(307)
                    .insert_header("location", format!("{}/v1/agent", elsewhere.uri())),
            )
            .mount(&server)
            .await;
        assert_eq!(
            gateway(&server.uri()).agent_run("go").await.unwrap_err(),
            AGENT_UNREACHABLE
        );
        assert_eq!(
            gateway(&server.uri()).agent_check().await.unwrap_err(),
            AGENT_UNREACHABLE
        );
    }
}
