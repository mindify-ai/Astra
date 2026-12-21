//! What the relay this node is signed in to does for its agents: Astra credit for Astra Agent (a gateway token
//! for the relay's metered Claude gateway), the hosted run on Astra Cloud, and topology decisions. The session
//! token goes to the relay alone, with redirects off, and is never logged; an agent session only ever holds a
//! gateway token, which can spend that person's credit and do nothing else.

use std::sync::Arc;
use std::time::Duration;

use astra_protocol::{DecisionAnswer, DecisionInput};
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

/// Astra Agent: no key of the person's own on this node, and no Astra account to spend credit from.
pub const AGENT_NO_BACKEND: &str = "Astra Agent needs a model. Add your Anthropic or OpenAI API key in Connect, \
or sign in to Astra to use your Astra credit.";

/// Why the relay gave no gateway token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreditRefusal {
    /// Nobody is signed in on this node.
    SignIn,
    /// The relay gives no Astra credit (no key of Astra's own there, or a relay from before credit).
    NotOffered,
    /// Anything else, as a sentence for the person.
    Other(String),
}

/// A gateway token for Claude on Astra credit, and the relay's HTTP base (no trailing slash) it is good at.
#[derive(Clone, PartialEq, Eq)]
pub struct CreditToken {
    pub relay: String,
    pub token: String,
}

impl std::fmt::Debug for CreditToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreditToken")
            .field("relay", &self.relay)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// The decision model's choice of Claude model for one step of Astra Agent's work.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutedModel {
    pub model: String,
    /// Whole percent.
    pub confidence: u8,
    /// The decision model that chose (`jev-…`).
    pub decided_by: String,
}

/// What Astra Agent tells the decision model when it asks whether to compact.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactAsk {
    pub task: String,
    pub context_percent: u8,
    pub last_step: Option<String>,
    pub steps: u32,
}

/// Topology decisions: the relay does not ask a decision model, or this person may not use it.
pub const DECISION_NOT_OFFERED: &str = "the decision model is not offered here";
/// Topology decisions: the relay or the decision model could not be reached, or gave no decision.
pub const DECISION_UNREACHABLE: &str = "the decision model could not be reached";
/// The longest goal sent for a decision, in bytes (the relay's limit).
pub const DECISION_GOAL_BYTES: usize = 16 * 1024;
/// The most checks, and the most constraints, sent for a decision, and the longest of them in bytes.
pub const DECISION_ITEMS: usize = 24;
pub const DECISION_ITEM_BYTES: usize = 600;

/// `text` cut to at most `max` bytes, on a character boundary.
fn cut(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// `input` within what the relay accepts: a long prompt is cut rather than refused.
pub fn bounded(input: &DecisionInput) -> DecisionInput {
    let items = |list: &[String]| {
        list.iter()
            .take(DECISION_ITEMS)
            .map(|i| cut(i, DECISION_ITEM_BYTES).to_string())
            .collect()
    };
    DecisionInput {
        goal: cut(&input.goal, DECISION_GOAL_BYTES).to_string(),
        done_when: items(&input.done_when),
        constraints: items(&input.constraints),
        agents: input.agents,
    }
}

/// The relay's Astra Agent, as the runtime sees it.
#[async_trait::async_trait]
pub trait LlmGateway: Send + Sync {
    /// Runs one task on Astra Agent on Astra Cloud. Ok: the agent's reply body, as the relay passed it on.
    /// Err is a plain sentence for the person.
    async fn agent_run(&self, _task: &str) -> Result<String, String> {
        Err(AGENT_NOT_OFFERED.into())
    }
    /// A gateway token for Claude on the signed-in person's Astra credit (`POST /v1/llm/token`). Costs nothing:
    /// the balance is spent only by the requests made with it.
    async fn credit_token(&self) -> Result<CreditToken, CreditRefusal> {
        Err(CreditRefusal::NotOffered)
    }
    /// Whether Astra Agent could run right now (signed in, offered here, a member). Starts no run.
    async fn agent_check(&self) -> Result<(), String> {
        Err(AGENT_NOT_OFFERED.into())
    }
    /// Asks the relay's decision model (Jev) which Claude model Astra Agent should use for `task`. Err is a short
    /// reason for the log: the agent then keeps its default model.
    async fn route_model(&self, _task: &str) -> Result<RoutedModel, String> {
        Err(DECISION_NOT_OFFERED.into())
    }
    /// Asks the relay's decision model whether Astra Agent should compact its conversation now. Err: the agent
    /// waits for its hard limit instead.
    async fn route_compact(&self, _ask: &CompactAsk) -> Result<bool, String> {
        Err(DECISION_NOT_OFFERED.into())
    }
    /// Asks the relay's decision model how a mission's agents should be organised. Err is a short reason for the
    /// log: the runner then decides by its own rules, so nobody is shown it.
    async fn decide(&self, _input: &DecisionInput) -> Result<DecisionAnswer, String> {
        Err(DECISION_NOT_OFFERED.into())
    }
}

/// The relay session of this node right now: its HTTP base (no trailing slash) and the session token, or
/// `None` when nobody is signed in. Asked every time, so signing in or out needs no restart.
pub type RelaySession = Arc<dyn Fn() -> Option<(String, String)> + Send + Sync>;

/// How long the relay may take to answer.
const TIMEOUT: Duration = Duration::from_secs(20);
/// How long a topology decision may take: a little longer than the relay gives the decision model.
const DECISION_TIMEOUT: Duration = Duration::from_secs(18);
/// How long one Astra Agent run may take: a little longer than the relay gives it.
const AGENT_RUN_TIMEOUT: Duration = Duration::from_secs(16 * 60);

/// The gateway of the relay this node is signed in to.
pub struct RelayGateway {
    session: RelaySession,
    /// `None` when no HTTP client could be built; every call then says the relay is unreachable.
    http: Option<reqwest::Client>,
    /// For Astra Agent runs, which take minutes.
    run_http: Option<reqwest::Client>,
    /// For topology decisions.
    decide_http: Option<reqwest::Client>,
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
            decide_http: client(DECISION_TIMEOUT),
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

impl RelayGateway {
    /// One question to the relay's decision model about Astra Agent's work: the answer body, or a short reason.
    async fn ask_router(&self, at: &str, body: &Value) -> Result<Value, String> {
        let (base, session) = self
            .agent_parts()
            .map_err(|_| DECISION_NOT_OFFERED.to_string())?;
        let http = self
            .decide_http
            .as_ref()
            .ok_or_else(|| DECISION_UNREACHABLE.to_string())?;
        let response = http
            .post(format!("{base}{at}"))
            .bearer_auth(session)
            .json(body)
            .send()
            .await
            .map_err(|_| DECISION_UNREACHABLE.to_string())?;
        match response.status().as_u16() {
            200 => {}
            // `404`: a relay from before the router.
            401 | 403 | 404 | 503 => return Err(DECISION_NOT_OFFERED.into()),
            status => return Err(format!("{DECISION_UNREACHABLE} (HTTP {status})")),
        }
        response
            .json()
            .await
            .map_err(|_| DECISION_UNREACHABLE.to_string())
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

    async fn decide(&self, input: &DecisionInput) -> Result<DecisionAnswer, String> {
        let (base, session) = self
            .agent_parts()
            .map_err(|_| DECISION_NOT_OFFERED.to_string())?;
        let http = self
            .decide_http
            .as_ref()
            .ok_or_else(|| DECISION_UNREACHABLE.to_string())?;
        let response = http
            .post(format!("{base}/v1/decisions"))
            .bearer_auth(session)
            .json(&bounded(input))
            .send()
            .await
            .map_err(|_| DECISION_UNREACHABLE.to_string())?;
        match response.status().as_u16() {
            200 => {}
            // `404`: a relay from before topology decisions.
            401 | 403 | 404 | 503 => return Err(DECISION_NOT_OFFERED.into()),
            status => return Err(format!("{DECISION_UNREACHABLE} (HTTP {status})")),
        }
        // Typed: an answer that is not one of the five topologies, or lacks a field, is no answer.
        let answer: DecisionAnswer = response
            .json()
            .await
            .map_err(|_| DECISION_UNREACHABLE.to_string())?;
        let whole = answer.probabilities.iter().all(|o| o.p <= 100)
            && [
                answer.confidence,
                answer.size,
                answer.risk,
                answer.needs_tests,
            ]
            .iter()
            .all(|n| *n <= 100);
        if !whole {
            return Err(DECISION_UNREACHABLE.into());
        }
        Ok(answer)
    }

    async fn credit_token(&self) -> Result<CreditToken, CreditRefusal> {
        let (relay, session) = self.agent_parts().map_err(|_| CreditRefusal::SignIn)?;
        let unreachable = || CreditRefusal::Other(AGENT_UNREACHABLE.into());
        let http = self.http.as_ref().ok_or_else(unreachable)?;
        let response = http
            .post(format!("{relay}/v1/llm/token"))
            .bearer_auth(session)
            .json(&json!({}))
            .send()
            .await
            .map_err(|_| unreachable())?;
        match response.status().as_u16() {
            200 => {}
            401 => return Err(CreditRefusal::Other(AGENT_SESSION_ENDED.into())),
            // `404`: a relay from before Astra credit.
            404 | 503 => return Err(CreditRefusal::NotOffered),
            _ => return Err(unreachable()),
        }
        let body: Value = response.json().await.map_err(|_| unreachable())?;
        match body["token"].as_str().map(str::trim) {
            Some(token) if !token.is_empty() => Ok(CreditToken {
                relay,
                token: token.to_string(),
            }),
            _ => Err(unreachable()),
        }
    }

    async fn route_model(&self, task: &str) -> Result<RoutedModel, String> {
        let body = json!({ "task": cut(task, DECISION_GOAL_BYTES) });
        let v = self.ask_router("/v1/agent/model", &body).await?;
        serde_json::from_value(v).map_err(|_| DECISION_UNREACHABLE.to_string())
    }

    async fn route_compact(&self, ask: &CompactAsk) -> Result<bool, String> {
        let ask = CompactAsk {
            task: cut(&ask.task, DECISION_GOAL_BYTES).to_string(),
            last_step: ask
                .last_step
                .as_deref()
                .map(|s| cut(s, DECISION_ITEM_BYTES).to_string()),
            context_percent: ask.context_percent.min(100),
            steps: ask.steps,
        };
        let v = self
            .ask_router(
                "/v1/agent/compact",
                &serde_json::to_value(&ask).unwrap_or_default(),
            )
            .await?;
        v["compact"]
            .as_bool()
            .ok_or_else(|| DECISION_UNREACHABLE.to_string())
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
    async fn a_credit_token_is_traded_for_the_session() {
        let server = relay(
            "POST",
            "/v1/llm/token",
            ResponseTemplate::new(200)
                .set_body_json(json!({"token": "gw-1", "expiresAt": "2026-12-22T00:00:00Z"})),
        )
        .await;
        let t = gateway(&format!("{}/", server.uri()))
            .credit_token()
            .await
            .expect("token");
        assert_eq!(t.relay, server.uri());
        assert_eq!(t.token, "gw-1");
        assert!(!format!("{t:?}").contains("gw-1"));

        for (status, refusal) in [
            (503, CreditRefusal::NotOffered),
            (404, CreditRefusal::NotOffered),
            (401, CreditRefusal::Other(AGENT_SESSION_ENDED.into())),
            (500, CreditRefusal::Other(AGENT_UNREACHABLE.into())),
        ] {
            let server = relay("POST", "/v1/llm/token", ResponseTemplate::new(status)).await;
            assert_eq!(
                gateway(&server.uri()).credit_token().await.unwrap_err(),
                refusal,
                "{status}"
            );
        }
        let none = RelayGateway::new(Arc::new(|| None));
        assert_eq!(
            none.credit_token().await.unwrap_err(),
            CreditRefusal::SignIn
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

    #[tokio::test]
    async fn a_decision_sends_the_prompt_and_reads_a_typed_answer() {
        let answer = json!({
            "topology": "loop", "confidence": 44,
            "probabilities": [{"topology": "loop", "p": 46}, {"topology": "pipeline", "p": 54}],
            "size": 20, "risk": 75, "needsTests": 60, "model": "jev-test"
        });
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/decisions"))
            .and(header("authorization", "Bearer session-1"))
            .and(body_json(json!({
                "goal": "Harden password reset", "doneWhen": ["Expired tokens are refused"],
                "constraints": [], "agents": 2
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(answer))
            .expect(1)
            .mount(&server)
            .await;
        let input = DecisionInput {
            goal: "Harden password reset".into(),
            done_when: vec!["Expired tokens are refused".into()],
            constraints: vec![],
            agents: 2,
        };
        let got = gateway(&server.uri()).decide(&input).await.expect("answer");
        assert_eq!(got.topology, astra_protocol::Topology::Loop);
        assert_eq!(got.confidence, 44);
        assert_eq!(got.model.as_deref(), Some("jev-test"));
    }

    #[tokio::test]
    async fn a_decision_that_cannot_be_had_is_an_error_never_a_guess() {
        for (status, body, offered) in [
            (401, json!({"error": "unauthorized"}), false),
            (403, json!({"error": "proRequired"}), false),
            (503, json!({"error": "notConfigured"}), false),
            (404, json!({}), false),
            (429, json!({"error": "dailyLimit"}), true),
            (502, json!({"error": "badReply"}), true),
            // Not one of the five topologies.
            (
                200,
                json!({"topology": "mesh", "confidence": 90, "probabilities": [],
                "size": 1, "risk": 1, "needsTests": 1, "model": null}),
                true,
            ),
            // A field is missing.
            (200, json!({"topology": "solo"}), true),
            // Not whole percent.
            (
                200,
                json!({"topology": "solo", "confidence": 190, "probabilities": [],
                "size": 1, "risk": 1, "needsTests": 1, "model": null}),
                true,
            ),
        ] {
            let server = relay(
                "POST",
                "/v1/decisions",
                ResponseTemplate::new(status).set_body_json(body.clone()),
            )
            .await;
            let e = gateway(&server.uri())
                .decide(&DecisionInput::default())
                .await
                .unwrap_err();
            assert_eq!(
                e.starts_with(DECISION_UNREACHABLE),
                offered,
                "HTTP {status} {body}: {e}"
            );
        }
        let none = RelayGateway::new(Arc::new(|| None));
        assert_eq!(
            none.decide(&DecisionInput::default()).await.unwrap_err(),
            DECISION_NOT_OFFERED
        );
    }

    #[test]
    fn a_long_prompt_is_cut_on_a_character_boundary() {
        let input = DecisionInput {
            goal: "é".repeat(DECISION_GOAL_BYTES),
            done_when: vec!["x".repeat(DECISION_ITEM_BYTES + 5); DECISION_ITEMS + 3],
            constraints: vec![],
            agents: 1,
        };
        let b = bounded(&input);
        assert!(b.goal.len() <= DECISION_GOAL_BYTES && b.goal.chars().all(|c| c == 'é'));
        assert_eq!(b.done_when.len(), DECISION_ITEMS);
        assert!(b.done_when.iter().all(|i| i.len() == DECISION_ITEM_BYTES));
    }
}
