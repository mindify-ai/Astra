//! The Astra agent runtime for runner nodes: agent adapters (ACP, OpenCode, command, LangGraph, Viorant, built-in),
//! process supervision, git worktrees, command policy, secrets and the orchestrator that executes protocol
//! commands.

pub mod adapters;
pub mod gateway;
pub mod git;
pub mod mcp;
pub mod orchestrator;
pub mod policy;
pub mod probe;
pub mod process;
pub mod secrets;
pub mod skills;
pub mod thermal;

pub use gateway::{GatewayAccess, LlmGateway, RelayGateway, RelaySession};
pub use orchestrator::{
    NodeHost, Orchestrator, OrchestratorConfig, SideProviderFactory, default_side_provider,
};
pub use secrets::{MemorySecrets, SecretStore};
