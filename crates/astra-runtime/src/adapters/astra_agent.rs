//! Astra Agent on Astra Cloud: each turn goes to the relay this node is signed in to (`POST /v1/agent/run`
//! with `{"task"}`), which runs Mindify AI's hosted agent with Astra's own run key. The agent's address and key
//! live on the relay only; this node never sees them. The reply is read like a Viorant one ([`viorant::reply`]):
//! the run's final output becomes message text and its tool calls become log lines.

use tokio::sync::mpsc;

use super::*;
use crate::gateway::AGENT_SIGN_IN;

/// Runs Astra Agent through the relay.
pub struct AstraAgentAdapter;

/// Runs one task. `Ok(Some(reply))` when it finished, `Ok(None)` when cancelled.
async fn run_task(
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

impl AgentAdapter for AstraAgentAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let result: Result<(), String> = async {
                let gateway = ctx.llm_gateway.clone().ok_or(AGENT_SIGN_IN)?;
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
                    let Some(reply) =
                        run_task(gateway.as_ref(), &task, &mut ctl_rx, &mut queued).await?
                    else {
                        return Ok(());
                    };
                    viorant::send_reply(&ev_tx, reply);
                    let _ = ev_tx.send(AgentEvent::TurnDone);
                    if !queued.is_empty() {
                        prompt = Some(std::mem::take(&mut queued).join("\n\n"));
                    }
                }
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
