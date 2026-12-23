//! The Astra agent runtime for runner nodes: agent adapters (ACP, command, LangGraph, Viorant, built-in),
//! process supervision, git worktrees, command policy, secrets and the orchestrator that executes protocol
//! commands.

pub mod adapters;
mod commander;
pub mod computer;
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

pub use gateway::{LlmGateway, RelayGateway, RelaySession};
pub use orchestrator::{
    LOOP_ROUNDS, NodeHost, Orchestrator, OrchestratorConfig, SideProviderFactory,
    default_side_provider, parse_slices, parse_verdict, topology_task_id,
};
pub use secrets::{MemorySecrets, SecretStore};
