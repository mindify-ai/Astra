//! astra-llm's tool loop as an agent session, in the agent's worktree: shared by Astra Agent and Astra local.
//! Text streams as message chunks, each tool call that did something becomes a log line, and commands go
//! through the agent's command policy (and a human, when it says so).

use std::path::Path;
use std::sync::Arc;

use astra_llm::{AgentLoop, ContextPolicy, LoopEvent, LoopOutcome, Provider, Toolset, Workspace};
use astra_protocol::LogLine;
use futures::future::BoxFuture;
use tokio::sync::mpsc;

use super::*;
use crate::policy::command_needs_approval;

/// The provider for the next turn, asked with that turn's prompt before every turn after the first: a credential
/// that expires (an Astra credit token) is renewed there, and a router may pick another model for the step.
/// `None` keeps the current one. Err ends the session with that sentence.
pub type NextProvider =
    Box<dyn FnMut(String) -> BoxFuture<'static, Result<Option<Arc<dyn Provider>>, String>> + Send>;

/// Asks the session's [`Approver`] about a command when the agent's command policy says to.
struct PolicyApprover {
    inner: Arc<dyn Approver>,
    policy: astra_protocol::CommandPolicy,
    worktree: std::path::PathBuf,
}

#[async_trait::async_trait]
impl astra_llm::CommandApprover for PolicyApprover {
    async fn approve(&self, command: &str, cwd: &Path) -> bool {
        if self.inner.read_only() {
            return false;
        }
        if !command_needs_approval(self.policy, Some(cwd), &self.worktree) {
            return true;
        }
        self.inner
            .request(PermissionRequest {
                prompt: format!("Run `{command}`"),
                command: Some(command.to_string()),
                cwd: Some(cwd.to_path_buf()),
            })
            .await
    }

    fn may_write(&self) -> bool {
        !self.inner.read_only()
    }
}

/// Runs the session until it is cancelled or its control channel closes: the first turn is `ctx.prompt`, each
/// later one a message (messages that arrive during a turn are joined into the next). Err: the session failed.
pub async fn run(
    ctx: &AgentContext,
    workspace: Workspace,
    provider: Arc<dyn Provider>,
    mut next_provider: Option<NextProvider>,
    context: Option<Arc<dyn ContextPolicy>>,
    ctl_rx: &mut mpsc::UnboundedReceiver<AgentControl>,
    ev_tx: &mpsc::UnboundedSender<AgentEvent>,
) -> Result<(), String> {
    let approver = Arc::new(PolicyApprover {
        inner: ctx.approver.clone(),
        policy: ctx.command_policy,
        worktree: workspace.root().to_path_buf(),
    });
    let tools = Toolset::new(workspace, approver);
    let mut agent = AgentLoop::new(provider, tools, astra_llm::agent::DEFAULT_SYSTEM)
        .map_err(|e| e.to_string())?;
    if let Some(policy) = context {
        agent.set_context_policy(policy);
    }
    let mut prompt = Some(ctx.prompt.clone());
    let mut first = true;
    loop {
        let Some(p) = prompt.take() else {
            match ctl_rx.recv().await {
                Some(AgentControl::Message(m)) => prompt = Some(m),
                Some(AgentControl::Cancel) | None => return Ok(()),
                _ => {}
            }
            continue;
        };
        if !std::mem::take(&mut first)
            && let Some(next) = next_provider.as_mut()
            && let Some(provider) = next(p.clone()).await?
        {
            agent.set_provider(provider);
        }
        let (ltx, mut lrx) = mpsc::unbounded_channel::<LoopEvent>();
        let fwd = ev_tx.clone();
        let pump = tokio::spawn(async move {
            while let Some(e) = lrx.recv().await {
                match e {
                    LoopEvent::TextDelta(t) => {
                        let _ = fwd.send(AgentEvent::Text(t));
                    }
                    LoopEvent::ToolFinished {
                        log: Some((verb, target)),
                        ..
                    } => {
                        let _ = fwd.send(AgentEvent::Log(LogLine { verb, target }));
                    }
                    LoopEvent::Compacted { before, after } => {
                        let _ = fwd.send(AgentEvent::Log(LogLine {
                            verb: "compact".into(),
                            target: format!("context {before}% → {after}%"),
                        }));
                    }
                    _ => {}
                }
            }
        });
        let mut queued = Vec::new();
        let outcome = {
            let run = agent.run(p, &ltx);
            tokio::pin!(run);
            loop {
                tokio::select! {
                    r = &mut run => break Some(r),
                    c = ctl_rx.recv() => match c {
                        Some(AgentControl::Message(m)) => queued.push(m),
                        Some(AgentControl::Cancel) | None => break None,
                        _ => {}
                    }
                }
            }
        };
        drop(ltx);
        let _ = pump.await;
        match outcome {
            None => return Ok(()),
            Some(Ok(LoopOutcome::Done { .. })) => {
                let _ = ev_tx.send(AgentEvent::TurnDone);
            }
            Some(Ok(LoopOutcome::Refused { explanation })) => {
                let _ = ev_tx.send(AgentEvent::Error(format!(
                    "the model declined: {}",
                    explanation.unwrap_or_else(|| "no details".into())
                )));
            }
            Some(Ok(LoopOutcome::TurnLimit)) => {
                let _ = ev_tx.send(AgentEvent::Error("turn limit reached".into()));
            }
            Some(Err(e)) => return Err(turn_error(e)),
        }
        if !queued.is_empty() {
            prompt = Some(queued.join("\n\n"));
        }
    }
}

/// A failed turn as a sentence: a provider's own message when it sent one (the Astra credit gateway's say what
/// to do, such as "Astra credit is used up. …"), else the error.
fn turn_error(e: astra_llm::LlmError) -> String {
    match e {
        astra_llm::LlmError::Api { status, message } if !message.trim().is_empty() => {
            format!("{} (HTTP {status})", message.trim())
        }
        other => other.to_string(),
    }
}
