//! Astra Agent: Astra's own coding agent, built into every runner node. It works in the mission agent's worktree
//! with astra-llm's tool loop (read, search, edit, run commands under the agent's command policy), on the
//! provider the agent's setup chooses (`AstraAgentProvider`). On `auto` it takes the first this node can use, so
//! the only setup is one of these:
//!
//! 1. the person's own Anthropic key on this node (`anthropic_api_key`, or `ANTHROPIC_API_KEY`);
//! 2. their own OpenAI key (`openai_api_key`, or `OPENAI_API_KEY`);
//! 3. their Astra credit (the one-time grant and an Astra Member's monthly allowance), through the metered Claude
//!    gateway of the relay this node is signed in to. The session holds only a gateway token, which can spend
//!    that person's credit and do nothing else; a new one is fetched for every turn after the first;
//! 4. else, where the relay runs it, the hosted agent on Astra Cloud: each turn goes to `POST /v1/agent/run` with
//!    `{"task"}`, and the reply is read like a Viorant one ([`viorant::reply`]). It works off the machine, so it
//!    has no worktree.
//!
//! On Claude (a person's Anthropic key, or credit) with no model chosen, the relay's decision model, Jev, picks
//! the model for every step (`POST /v1/agent/model`): Haiku for a mechanical step, Sonnet for ordinary work, Opus
//! for hard reasoning. Without an answer the default model runs. Jev also manages the context
//! ([`JevContext`]): between the loop's thresholds it decides when to compact. Without a relay the loop compacts
//! at its hard limit only.
//!
//! A person's own key wins over their credit, so on `auto` credit is spent only when there is no key. Any other
//! choice uses that provider only, and says what is missing rather than falling back. A chosen model is used with
//! the providers it fits (a `claude-…` model with Anthropic and credit, any other with OpenAI). Keys go to their
//! vendor only, with redirects off, and are never logged.

use std::sync::Arc;
use std::time::Duration;

use astra_llm::{
    AnthropicConfig, AnthropicProvider, ContextPolicy, ContextState, OPENAI_BASE_URL,
    OPENAI_DEFAULT_MODEL, OpenAiCompatProvider, Provider, Thresholds, Workspace,
};
use astra_protocol::{AstraAgentProvider, LogLine};
use tokio::sync::mpsc;

use super::*;
use crate::gateway::{
    AGENT_NO_BACKEND, AGENT_NOT_OFFERED, AGENT_SIGN_IN, CompactAsk, CreditRefusal, CreditToken,
    RoutedModel,
};

/// Astra Agent on Anthropic, with no Anthropic key on this node.
pub const NO_ANTHROPIC_KEY: &str =
    "No Anthropic API key on this runner node. Add it in Connect, or choose another provider.";
/// Astra Agent on OpenAI, with no OpenAI key on this node.
pub const NO_OPENAI_KEY: &str =
    "No OpenAI API key on this runner node. Add it in Connect, or choose another provider.";
/// Astra Agent on credit, with nobody signed in on this node.
pub const CREDIT_SIGN_IN: &str = "Sign in to Astra to run Astra Agent on your Astra credit.";
/// Astra Agent on credit, where the relay gives none.
pub const CREDIT_NOT_OFFERED: &str =
    "This sync server gives no Astra credit. Choose another provider for Astra Agent.";
use crate::secrets::names;

/// Where Astra Agent reaches each vendor, and the OpenAI model it asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstraAgentConfig {
    /// Anthropic's API base (no `/v1`).
    pub anthropic_base: String,
    /// OpenAI's API base, including `/v1`.
    pub openai_base: String,
    /// The OpenAI model, `ASTRA_OPENAI_MODEL` when set.
    pub openai_model: String,
}

impl Default for AstraAgentConfig {
    fn default() -> Self {
        AstraAgentConfig {
            anthropic_base: astra_llm::anthropic::DEFAULT_BASE_URL.into(),
            openai_base: OPENAI_BASE_URL.into(),
            openai_model: OPENAI_DEFAULT_MODEL.into(),
        }
    }
}

impl AstraAgentConfig {
    /// The defaults, with the OpenAI model from `ASTRA_OPENAI_MODEL` when it is set.
    pub fn from_env() -> Self {
        let mut c = AstraAgentConfig::default();
        if let Some(m) = std::env::var("ASTRA_OPENAI_MODEL")
            .ok()
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
        {
            c.openai_model = m;
        }
        c
    }
}

/// What Astra Agent runs on.
#[derive(Clone, PartialEq, Eq)]
pub enum Backend {
    /// The person's own Anthropic key.
    AnthropicKey(String),
    /// The person's own OpenAI key.
    OpenAiKey(String),
    /// Their Astra credit, through the relay's gateway.
    Credit(CreditToken),
    /// The hosted agent on Astra Cloud.
    Cloud,
}

impl std::fmt::Debug for Backend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.label())
    }
}

impl Backend {
    /// What it runs on, for people ("your Anthropic key").
    pub fn label(&self) -> &'static str {
        match self {
            Backend::AnthropicKey(_) => "your Anthropic key",
            Backend::OpenAiKey(_) => "your OpenAI key",
            Backend::Credit(_) => "Astra credit",
            Backend::Cloud => "Astra Cloud",
        }
    }
}

/// A saved key, trimmed; `None` when there is none.
fn key(secrets: &dyn SecretStore, name: &str) -> Option<String> {
    secrets
        .get(name)
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

/// The backend for `provider` on this node: on `auto` the first it can use, in the order of the module docs.
/// Asks the relay only when there is no key here; a credit token costs nothing, and the hosted agent's check
/// starts no run.
pub async fn choose(
    provider: AstraAgentProvider,
    secrets: &dyn SecretStore,
    gateway: Option<&dyn LlmGateway>,
) -> Result<Backend, String> {
    match provider {
        AstraAgentProvider::Auto => {}
        AstraAgentProvider::Anthropic => {
            return key(secrets, names::ANTHROPIC_API_KEY)
                .map(Backend::AnthropicKey)
                .ok_or_else(|| NO_ANTHROPIC_KEY.into());
        }
        AstraAgentProvider::Openai => {
            return key(secrets, names::OPENAI_API_KEY)
                .map(Backend::OpenAiKey)
                .ok_or_else(|| NO_OPENAI_KEY.into());
        }
        AstraAgentProvider::Credit => {
            let gateway = gateway.ok_or(CREDIT_SIGN_IN)?;
            return gateway
                .credit_token()
                .await
                .map(Backend::Credit)
                .map_err(|r| match r {
                    CreditRefusal::SignIn => CREDIT_SIGN_IN.into(),
                    CreditRefusal::NotOffered => CREDIT_NOT_OFFERED.into(),
                    CreditRefusal::Other(sentence) => sentence,
                });
        }
        AstraAgentProvider::Cloud => {
            let gateway = gateway.ok_or(AGENT_SIGN_IN)?;
            return gateway.agent_check().await.map(|()| Backend::Cloud);
        }
    }
    if let Some(k) = key(secrets, names::ANTHROPIC_API_KEY) {
        return Ok(Backend::AnthropicKey(k));
    }
    if let Some(k) = key(secrets, names::OPENAI_API_KEY) {
        return Ok(Backend::OpenAiKey(k));
    }
    let Some(gateway) = gateway else {
        return Err(AGENT_NO_BACKEND.into());
    };
    match gateway.credit_token().await {
        Ok(token) => Ok(Backend::Credit(token)),
        Err(CreditRefusal::SignIn) => Err(AGENT_NO_BACKEND.into()),
        Err(CreditRefusal::Other(sentence)) => Err(sentence),
        // No credit here: the hosted agent, where the relay runs it.
        Err(CreditRefusal::NotOffered) => match gateway.agent_check().await {
            Ok(()) => Ok(Backend::Cloud),
            Err(e) if e == AGENT_NOT_OFFERED || e == AGENT_SIGN_IN => Err(AGENT_NO_BACKEND.into()),
            Err(e) => Err(e),
        },
    }
}

/// How long the connection check waits for a vendor.
const CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

impl AstraAgentConfig {
    /// The provider for a backend that runs here (not [`Backend::Cloud`]), on `model` when it fits.
    fn provider(
        &self,
        backend: &Backend,
        model: Option<&str>,
    ) -> Result<Arc<dyn Provider>, String> {
        let model = model.map(str::trim).filter(|m| !m.is_empty());
        let claude = model.filter(|m| m.starts_with("claude"));
        let other = model.filter(|m| !m.starts_with("claude"));
        let p: Arc<dyn Provider> = match backend {
            Backend::AnthropicKey(k) => {
                let mut c = AnthropicConfig {
                    base_url: self.anthropic_base.clone(),
                    ..AnthropicConfig::new(k.clone())
                };
                if let Some(m) = claude {
                    c.model = m.into();
                }
                Arc::new(AnthropicProvider::new(c).map_err(|e| e.to_string())?)
            }
            Backend::OpenAiKey(k) => Arc::new(
                OpenAiCompatProvider::openai(
                    &self.openai_base,
                    k.clone(),
                    other.unwrap_or(&self.openai_model),
                )
                .map_err(|e| e.to_string())?,
            ),
            Backend::Credit(t) => {
                let mut c = AnthropicConfig::astra_credit(&t.relay, t.token.clone());
                if let Some(m) = claude {
                    c.model = m.into();
                }
                Arc::new(AnthropicProvider::new(c).map_err(|e| e.to_string())?)
            }
            Backend::Cloud => return Err(AGENT_NOT_OFFERED.into()),
        };
        Ok(p)
    }

    /// Whether Astra Agent could run on this node now, without running anything: a saved key must be accepted
    /// by its vendor (`GET /v1/models`, which costs nothing), credit needs a gateway token, and the hosted
    /// agent the relay's yes. A refused key is reported rather than passed over, so credit is never spent in
    /// its place without the person knowing.
    pub async fn check(
        &self,
        provider: AstraAgentProvider,
        secrets: &dyn SecretStore,
        gateway: Option<&dyn LlmGateway>,
    ) -> Result<Backend, String> {
        let backend = choose(provider, secrets, gateway).await?;
        let (vendor, request) = match &backend {
            Backend::AnthropicKey(k) => (
                "Anthropic",
                http_client()?
                    .get(format!(
                        "{}/v1/models",
                        self.anthropic_base.trim_end_matches('/')
                    ))
                    .header("x-api-key", k)
                    .header("anthropic-version", astra_llm::anthropic::API_VERSION),
            ),
            Backend::OpenAiKey(k) => (
                "OpenAI",
                http_client()?
                    .get(format!("{}/models", self.openai_base.trim_end_matches('/')))
                    .bearer_auth(k),
            ),
            Backend::Credit(_) | Backend::Cloud => return Ok(backend),
        };
        let response = request
            .send()
            .await
            .map_err(|_| format!("Could not reach {vendor}. Check your connection."))?;
        match response.status().as_u16() {
            401 | 403 => Err(format!(
                "{vendor} refused your API key. Replace it in Connect, or remove it to use your Astra credit."
            )),
            _ => Ok(backend),
        }
    }

    /// Asks Astra Agent one question, answered from `prompt` alone: no tools, no worktree, nothing to approve.
    /// It runs on the same provider a session would, and the reply's log says which. `question` is what the
    /// decision model reads to pick the Claude model, when none is chosen.
    #[allow(clippy::too_many_arguments)]
    pub async fn ask(
        &self,
        provider: AstraAgentProvider,
        model: Option<&str>,
        secrets: &dyn SecretStore,
        gateway: Option<&dyn LlmGateway>,
        system: &str,
        prompt: &str,
        question: &str,
    ) -> Result<viorant::Reply, String> {
        let backend = choose(provider, secrets, gateway).await?;
        if backend == Backend::Cloud {
            let gateway = gateway.ok_or(AGENT_NO_BACKEND)?;
            let body = gateway.agent_run(&format!("{system}\n\n{prompt}")).await?;
            let mut reply = viorant::reply(&body);
            reply.log.insert(
                0,
                LogLine {
                    verb: "using".into(),
                    target: backend.label().into(),
                },
            );
            return Ok(reply);
        }
        let model = model.map(str::trim).filter(|m| !m.is_empty());
        let pick = match gateway {
            Some(g) if backend.is_claude() && model.is_none() => route(g, question).await,
            _ => None,
        };
        let provider =
            self.provider(&backend, pick.as_ref().map(|r| r.model.as_str()).or(model))?;
        let text = one_turn(provider.as_ref(), system, prompt).await?;
        Ok(viorant::Reply {
            text,
            log: vec![using(&backend, provider.as_ref(), pick.as_ref())],
        })
    }
}

/// An HTTP client for the key check: no redirects, so a key goes to its vendor only.
fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(CHECK_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

/// Runs Astra Agent.
#[derive(Debug, Clone, Default)]
pub struct AstraAgentAdapter {
    pub config: AstraAgentConfig,
    /// The provider the agent's setup chose.
    pub provider: AstraAgentProvider,
    /// The model it chose; `None`: each provider's default.
    pub model: Option<String>,
}

/// Runs one task on Astra Cloud. `Ok(Some(reply))` when it finished, `Ok(None)` when cancelled.
async fn cloud_task(
    gateway: &dyn LlmGateway,
    task: &str,
    ctl: &mut mpsc::UnboundedReceiver<AgentControl>,
    queued: &mut Vec<String>,
) -> Result<Option<viorant::Reply>, String> {
    let call = gateway.agent_run(task);
    tokio::pin!(call);
    loop {
        tokio::select! {
            r = &mut call => return r.map(|body| Some(viorant::reply(&body))),
            c = ctl.recv() => match c {
                Some(AgentControl::Message(m)) => queued.push(m),
                Some(AgentControl::Pause) | Some(AgentControl::Resume) => {}
                Some(AgentControl::Cancel) | None => return Ok(None),
            }
        }
    }
}

/// A session on Astra Cloud: each turn is one hosted run.
async fn run_cloud(
    ctx: &AgentContext,
    gateway: &dyn LlmGateway,
    ctl_rx: &mut mpsc::UnboundedReceiver<AgentControl>,
    ev_tx: &mpsc::UnboundedSender<AgentEvent>,
) -> Result<(), String> {
    let mut prompt = Some(ctx.prompt.clone());
    let mut queued = Vec::new();
    loop {
        let Some(task) = prompt.take() else {
            match ctl_rx.recv().await {
                Some(AgentControl::Message(m)) => prompt = Some(m),
                Some(AgentControl::Cancel) | None => return Ok(()),
                _ => {}
            }
            continue;
        };
        ctx.logs.push("astra agent run on Astra Cloud".to_string());
        let Some(reply) = cloud_task(gateway, &task, ctl_rx, &mut queued).await? else {
            return Ok(());
        };
        viorant::send_reply(ev_tx, reply);
        let _ = ev_tx.send(AgentEvent::TurnDone);
        if !queued.is_empty() {
            prompt = Some(std::mem::take(&mut queued).join("\n\n"));
        }
    }
}

impl AgentAdapter for AstraAgentAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let config = self.config.clone();
        let (chosen, model) = (self.provider, self.model.clone());
        tokio::spawn(async move {
            let result: Result<(), String> = async {
                let gateway = ctx.llm_gateway.clone();
                let backend = choose(chosen, ctx.secrets.as_ref(), gateway.as_deref()).await?;
                if backend == Backend::Cloud {
                    let gateway = gateway.ok_or(AGENT_NO_BACKEND)?;
                    return run_cloud(&ctx, gateway.as_ref(), &mut ctl_rx, &ev_tx).await;
                }
                let workspace =
                    Workspace::new(&ctx.worktree).map_err(|e| format!("worktree: {e}"))?;
                // On Claude with no model chosen, the relay's decision model picks one for every step.
                let routed = gateway.clone().filter(|_| {
                    backend.is_claude() && model.as_deref().is_none_or(|m| m.trim().is_empty())
                });
                let pick = match &routed {
                    Some(g) => route(g.as_ref(), &ctx.prompt).await,
                    None => None,
                };
                let first_model = pick
                    .as_ref()
                    .map(|r| r.model.clone())
                    .or_else(|| model.clone());
                let provider = config.provider(&backend, first_model.as_deref())?;
                ctx.logs.push(format!(
                    "astra agent using {} ({})",
                    backend.label(),
                    provider.name()
                ));
                // Say what pays for the work, and which model does it, at the top of the message's log.
                let _ = ev_tx.send(using_line(&backend, provider.as_ref(), pick.as_ref()));
                let context: Arc<dyn ContextPolicy> = match gateway.clone() {
                    Some(g) => Arc::new(JevContext::new(g)),
                    None => Arc::new(Thresholds::default()),
                };
                // Before each later turn: a fresh gateway token on credit (one lasts a day, a session can last
                // longer), and the router's model for the new step.
                let next: Option<tool_loop::NextProvider> =
                    if matches!(backend, Backend::Credit(_)) || routed.is_some() {
                        let (config, model, backend, gateway, events) = (
                            config.clone(),
                            model.clone(),
                            backend.clone(),
                            gateway.clone(),
                            ev_tx.clone(),
                        );
                        Some(Box::new(move |prompt: String| {
                            let (config, model, mut backend, gateway, events, routed) = (
                                config.clone(),
                                model.clone(),
                                backend.clone(),
                                gateway.clone(),
                                events.clone(),
                                routed.clone(),
                            );
                            Box::pin(async move {
                                if let (Backend::Credit(_), Some(g)) = (&backend, &gateway) {
                                    let token = g.credit_token().await.map_err(|r| match r {
                                        CreditRefusal::Other(s) => s,
                                        CreditRefusal::SignIn => CREDIT_SIGN_IN.to_string(),
                                        CreditRefusal::NotOffered => CREDIT_NOT_OFFERED.to_string(),
                                    })?;
                                    backend = Backend::Credit(token);
                                }
                                let pick = match &routed {
                                    Some(g) => route(g.as_ref(), &prompt).await,
                                    None => None,
                                };
                                let chosen = pick.as_ref().map(|r| r.model.clone()).or(model);
                                let provider = config.provider(&backend, chosen.as_deref())?;
                                // Each step Jev chose a model for says which, in its own message's log.
                                if pick.is_some() {
                                    let _ = events.send(using_line(
                                        &backend,
                                        provider.as_ref(),
                                        pick.as_ref(),
                                    ));
                                }
                                Ok(Some(provider))
                            }) as futures::future::BoxFuture<'static, _>
                        }))
                    } else {
                        None
                    };
                tool_loop::run(
                    &ctx,
                    workspace,
                    provider,
                    next,
                    Some(context),
                    &mut ctl_rx,
                    &ev_tx,
                )
                .await
            }
            .await;
            if let Err(e) = result {
                let _ = ev_tx.send(AgentEvent::Error(e));
            }
            let _ = ev_tx.send(AgentEvent::Exited);
        });
        Ok(AgentSession {
            control: ctl_tx,
            events: ev_rx,
        })
    }
}

impl Backend {
    /// Runs on Claude: the router chooses between Claude models for it.
    pub fn is_claude(&self) -> bool {
        matches!(self, Backend::AnthropicKey(_) | Backend::Credit(_))
    }
}

/// The relay's decision model's model for a step, or `None` (not offered here, or no answer): the default then.
/// Jev must not stall a step: if it takes too long, use the default model instead.
async fn route(gateway: &dyn LlmGateway, task: &str) -> Option<RoutedModel> {
    tokio::time::timeout(Duration::from_secs(5), gateway.route_model(task))
        .await
        .ok()
        .and_then(Result::ok)
}

/// `using Astra credit · claude-haiku-5-5 · Jev 88%`: what pays, which model, and who chose it.
fn using_line(
    backend: &Backend,
    provider: &dyn Provider,
    pick: Option<&RoutedModel>,
) -> AgentEvent {
    AgentEvent::Log(using(backend, provider, pick))
}

fn using(backend: &Backend, provider: &dyn Provider, pick: Option<&RoutedModel>) -> LogLine {
    let mut target = format!("{} · {}", backend.label(), model_of(provider));
    if let Some(p) = pick {
        target.push_str(&format!(
            " · {} {}%",
            decider_name(&p.decided_by),
            p.confidence
        ));
    }
    LogLine {
        verb: "using".into(),
        target,
    }
}

/// `Jev` for `jev-1.14.0`; another decision model by its own name.
fn decider_name(model: &str) -> String {
    match model.split_once('-') {
        Some(("jev", _)) => "Jev".into(),
        _ if model.is_empty() => "Jev".into(),
        _ => model.into(),
    }
}

/// Compaction by the relay's decision model: between the thresholds it asks whether now is a good moment, at
/// most once for every ten points the context grows, and waits for the hard limit when it gets no answer.
pub struct JevContext {
    gateway: Arc<dyn LlmGateway>,
    /// How full the context was when it last asked.
    last_asked: std::sync::Mutex<Option<u8>>,
}

impl JevContext {
    pub fn new(gateway: Arc<dyn LlmGateway>) -> Self {
        JevContext {
            gateway,
            last_asked: std::sync::Mutex::new(None),
        }
    }
}

#[async_trait::async_trait]
impl ContextPolicy for JevContext {
    async fn decide(&self, state: &ContextState) -> bool {
        let percent = state.percent();
        {
            let Ok(mut last) = self.last_asked.lock() else {
                return false;
            };
            // Asked recently, and the context has not grown much since (after a compaction it shrank: ask anew).
            if let Some(l) = *last
                && percent >= l
                && percent < l.saturating_add(10)
            {
                return false;
            }
            *last = Some(percent);
        }
        // Jev must not stall a step: if it takes too long, wait for the hard limit instead.
        tokio::time::timeout(
            Duration::from_secs(5),
            self.gateway.route_compact(&CompactAsk {
                task: state.task.clone(),
                context_percent: percent,
                last_step: state.last_step.clone(),
                steps: u32::try_from(state.steps).unwrap_or(u32::MAX),
            }),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(false)
    }
}

/// `claude-sonnet-5-5` from a provider named `anthropic:claude-sonnet-5-5`.
fn model_of(provider: &dyn Provider) -> String {
    let name = provider.name();
    match name.split_once(':') {
        Some((_, model)) => model.to_string(),
        None => name,
    }
}
