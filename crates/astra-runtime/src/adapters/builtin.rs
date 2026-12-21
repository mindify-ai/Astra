//! The built-in Astra agent: astra-llm's tool loop with provider routing.

use std::sync::Arc;

use astra_llm::{AnthropicConfig, Router, RouterConfig, RoutingPolicy, Workspace};
use astra_protocol::ProviderPolicy;
use tokio::sync::mpsc;

use super::*;
use crate::secrets::names;

/// Runs the built-in agent.
pub struct BuiltinAdapter {
    pub policy: ProviderPolicy,
    pub model: Option<String>,
    /// Use this router configuration instead of one derived from secrets (tests).
    pub router_override: Option<RouterConfig>,
}

impl BuiltinAdapter {
    /// The router configuration for this agent.
    pub fn router_config(&self, secrets: &dyn SecretStore) -> RouterConfig {
        if let Some(rc) = &self.router_override {
            return rc.clone();
        }
        let policy = match self.policy {
            ProviderPolicy::Auto => RoutingPolicy::Auto,
            ProviderPolicy::Cloud => RoutingPolicy::Cloud,
            ProviderPolicy::Local => RoutingPolicy::Local,
        };
        let anthropic = secrets.get(names::ANTHROPIC_API_KEY).map(|key| {
            let mut c = AnthropicConfig::new(key);
            if let Some(m) = self.model.as_ref().filter(|m| m.starts_with("claude")) {
                c.model = m.clone();
            }
            c
        });
        let mut rc = RouterConfig::new(policy, anthropic);
        rc.local_model = self.model.clone().filter(|m| !m.starts_with("claude"));
        rc
    }
}

impl AgentAdapter for BuiltinAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let workspace = Workspace::new(&ctx.worktree)
            .map_err(|e| AdapterError::Other(format!("worktree: {e}")))?;
        let router = Router::new(self.router_config(ctx.secrets.as_ref()));
        tokio::spawn(async move {
            let result: Result<(), String> = async {
                let provider = router.select().await.map_err(|e| e.to_string())?;
                ctx.logs
                    .push(format!("built-in agent using {}", provider.name()));
                // Compacts at the hard limit only: Astra local asks no decision model.
                let context: Arc<dyn astra_llm::ContextPolicy> =
                    Arc::new(astra_llm::Thresholds::default());
                tool_loop::run(
                    &ctx,
                    workspace,
                    provider,
                    None,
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
