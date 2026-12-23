//! Agent adapters: one session per mission agent, driven through [`AgentControl`], reporting
//! [`AgentEvent`]s. Permission requests go through the [`Approver`] (which may ask a human).

use std::path::PathBuf;
use std::sync::Arc;

use astra_protocol::{Adapter, CommandPolicy, LogLine, PlanStep, Role};
use tokio::sync::mpsc;

use crate::gateway::LlmGateway;
use crate::process::LogRing;
use crate::secrets::SecretStore;

pub mod acp;
pub mod astra_agent;
pub mod builtin;
pub mod command;
pub mod langgraph;
pub mod tool_loop;
pub mod viorant;

/// Events from a running agent.
#[derive(Debug, Clone, PartialEq)]
pub enum AgentEvent {
    /// Message text (a chunk; consecutive chunks form one message).
    Text(String),
    /// The agent's current plan.
    Plan(Vec<PlanStep>),
    /// An activity line (`edit src/x.rs`, `run cargo test`).
    Log(LogLine),
    /// The agent finished the current prompt.
    TurnDone,
    /// The agent failed.
    Error(String),
    /// The agent process/session ended.
    Exited,
}

/// Controls sent to a running agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentControl {
    /// A user message (a new prompt turn).
    Message(String),
    /// Stop the current work and end the session.
    Cancel,
    Pause,
    Resume,
}

/// A permission request from an agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionRequest {
    /// What the agent wants to do, for humans.
    pub prompt: String,
    /// The command line, when the request is to run a command.
    pub command: Option<String>,
    /// Working directory of the command, when known.
    pub cwd: Option<PathBuf>,
}

/// Decides agent permission requests (policy first, then a human via an `approval` entity).
#[async_trait::async_trait]
pub trait Approver: Send + Sync {
    /// Return true to allow.
    async fn request(&self, req: PermissionRequest) -> bool;

    /// True while the session is read-only (its mission agent is kept to planning or chat): adapters refuse
    /// every file write and command, whatever the command policy, without asking anyone. Asked at each write,
    /// so a change of work mode takes effect within the running session.
    fn read_only(&self) -> bool {
        false
    }
}

/// What an adapter answers a write or command in a read-only session.
pub const READ_ONLY_REFUSAL: &str = astra_llm::tools::READ_ONLY_REFUSAL;

/// Everything an adapter needs to start a session.
#[derive(Clone)]
pub struct AgentContext {
    pub mission_agent_id: String,
    pub role: Role,
    /// The initial prompt.
    pub prompt: String,
    /// The agent's git worktree (all file access is confined to it).
    pub worktree: PathBuf,
    pub command_policy: CommandPolicy,
    pub approver: Arc<dyn Approver>,
    pub secrets: Arc<dyn SecretStore>,
    pub logs: LogRing,
    /// The workspace's MCP servers for this session, values filled in (see `crate::mcp`). Only adapters whose
    /// agents take MCP servers (ACP) use them.
    pub mcp_servers: Vec<crate::mcp::McpLaunch>,
    /// The relay this node is signed in to: Astra credit and the hosted agent for Astra Agent. `None`: not
    /// signed in.
    pub llm_gateway: Option<Arc<dyn LlmGateway>>,
}

/// A started session.
pub struct AgentSession {
    pub control: mpsc::UnboundedSender<AgentControl>,
    pub events: mpsc::UnboundedReceiver<AgentEvent>,
}

/// Adapter errors.
#[derive(Debug, thiserror::Error)]
pub enum AdapterError {
    #[error("failed to start {0}: {1}")]
    Spawn(String, String),
    #[error("{0}")]
    Other(String),
}

/// Starts agent sessions.
pub trait AgentAdapter: Send + Sync {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError>;
}

/// The adapter a runner node uses for an agent's configured one. Workspaces made before Astra Agent moved to
/// Astra Cloud still hold its earlier row, a Viorant adapter at Astra's own agent, which no runner has a key
/// for: it runs as Astra Agent. A vendor's terminal app set up as a bare command (`codex`, `claude`, `gemini`)
/// can't run without a terminal: its ACP server runs instead (`codex-acp`). Every other adapter is used as it is.
pub fn resolve(adapter: Adapter) -> Adapter {
    let terminal_app = match &adapter {
        Adapter::Acp { command, args } | Adapter::Command { command, args } => {
            crate::process::acp_server_for(command, args)
        }
        _ => None,
    };
    if let Some((command, args)) = terminal_app {
        return Adapter::Acp { command, args };
    }
    match adapter {
        Adapter::Viorant { ref endpoint } if viorant::astra_hosted(endpoint) => {
            Adapter::astra_agent()
        }
        other => other,
    }
}

/// The adapter implementation for a protocol `Adapter` config.
pub fn for_config(adapter: &Adapter) -> Box<dyn AgentAdapter> {
    match adapter {
        Adapter::Acp { command, args } => Box::new(acp::AcpAdapter {
            command: command.clone(),
            args: args.clone(),
        }),
        // Saved as a plain command, but it is an ACP server (`opencode acp`): speak ACP to it.
        Adapter::Command { command, args } if crate::process::speaks_acp(command, args) => {
            Box::new(acp::AcpAdapter {
                command: command.clone(),
                args: args.clone(),
            })
        }
        Adapter::Command { command, args } => Box::new(command::CommandAdapter {
            command: command.clone(),
            args: args.clone(),
        }),
        Adapter::Langgraph { endpoint, graph } => Box::new(langgraph::LangGraphAdapter {
            endpoint: endpoint.clone(),
            graph: graph.clone(),
        }),
        Adapter::Viorant { endpoint } => Box::new(viorant::ViorantAdapter {
            endpoint: endpoint.clone(),
            hosts: viorant::ViorantHosts::Viorant,
        }),
        Adapter::AstraAgent { provider, model } => Box::new(astra_agent::AstraAgentAdapter {
            config: astra_agent::AstraAgentConfig::from_env(),
            provider: *provider,
            model: model.clone(),
        }),
        Adapter::Builtin { provider, model } => Box::new(builtin::BuiltinAdapter {
            policy: *provider,
            model: model.clone(),
            router_override: None,
        }),
    }
}

/// One model call without tools: the answer, trimmed. For questions answered from what the prompt carries.
pub(crate) async fn one_turn(
    provider: &dyn astra_llm::Provider,
    system: &str,
    prompt: &str,
) -> Result<String, String> {
    let messages = [astra_llm::ChatMessage::user(prompt)];
    let response = provider
        .turn(
            astra_llm::TurnRequest {
                system,
                tools: &[],
                messages: &messages,
            },
            &|_| {},
        )
        .await
        .map_err(|e| e.to_string())?;
    if response.stop_reason == astra_llm::StopReason::Refusal {
        return Err(format!(
            "the model declined: {}",
            response.refusal.unwrap_or_else(|| "no details".into())
        ));
    }
    let answer = response.message.text().trim().to_string();
    if answer.is_empty() {
        return Err("the model gave no answer".into());
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_terminal_app_set_up_bare_runs_its_acp_server() {
        for adapter in [
            Adapter::Acp {
                command: "codex".into(),
                args: vec![],
            },
            Adapter::Command {
                command: "codex".into(),
                args: vec![" ".into()],
            },
        ] {
            assert_eq!(
                resolve(adapter),
                Adapter::Acp {
                    command: "codex-acp".into(),
                    args: vec![],
                }
            );
        }
        // A one-shot mode is a plain command, and stays one.
        let exec = Adapter::Command {
            command: "codex".into(),
            args: vec!["exec".into()],
        };
        assert_eq!(resolve(exec.clone()), exec);
    }
}
