//! The provider-agnostic manual tool loop.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;

use crate::context::{
    COMPACT_REQUEST, ContextPolicy, ContextState, DEFAULT_WINDOW, compacted_message, should_compact,
};
use crate::tools::Toolset;
use crate::types::*;
use crate::{LlmError, Result};

/// Default system prompt (stable: no timestamps or per-run values, so it caches).
pub const DEFAULT_SYSTEM: &str = "You are the Astra agent, a careful software engineer working inside one git \
worktree. Use the tools to read, search, edit and run code in the workspace. Keep changes focused on the goal. \
When you finish, reply with a short summary of what you changed.";

/// The most screenshots kept in the conversation, and how many survive when that is passed.
const MAX_IMAGES: usize = 4;
const KEPT_IMAGES: usize = 2;

/// Progress events from the loop.
#[derive(Debug, Clone, PartialEq)]
pub enum LoopEvent {
    /// Streaming text.
    TextDelta(String),
    /// Complete text of one assistant turn.
    Text(String),
    /// A tool is about to run.
    ToolStarted { name: String, input: Value },
    /// A tool finished; `log` is the activity line.
    ToolFinished {
        name: String,
        is_error: bool,
        log: Option<(String, String)>,
    },
    /// The conversation was compacted: how full the window was before and after, in whole percent.
    Compacted { before: u8, after: u8 },
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq)]
pub enum LoopOutcome {
    /// The model ended its turn; final text.
    Done { text: String },
    /// The model refused; no tools of that turn were run.
    Refused { explanation: Option<String> },
    /// Too many model turns.
    TurnLimit,
}

/// A manual tool loop over any [`Provider`].
pub struct AgentLoop {
    provider: Arc<dyn Provider>,
    tools: Toolset,
    specs: Vec<ToolSpec>,
    validators: HashMap<String, jsonschema::Validator>,
    system: String,
    history: Vec<ChatMessage>,
    /// Maximum model turns per [`AgentLoop::run`].
    pub max_turns: usize,
    /// Decides when to compact; `None`: never.
    context: Option<Arc<dyn ContextPolicy>>,
    /// The model's context window, in tokens.
    pub context_window: usize,
    /// The task of the current run, and the last activity line and tool calls since the last compaction.
    task: String,
    last_step: Option<String>,
    steps: usize,
}

impl AgentLoop {
    /// A loop with the standard workspace tools.
    pub fn new(
        provider: Arc<dyn Provider>,
        tools: Toolset,
        system: impl Into<String>,
    ) -> Result<Self> {
        let specs = tools.specs();
        let mut validators = HashMap::new();
        for s in &specs {
            let v = jsonschema::validator_for(&s.input_schema)
                .map_err(|e| LlmError::Schema(e.to_string()))?;
            validators.insert(s.name.clone(), v);
        }
        Ok(AgentLoop {
            provider,
            tools,
            specs,
            validators,
            system: system.into(),
            history: vec![],
            max_turns: 50,
            context: None,
            context_window: DEFAULT_WINDOW,
            task: String::new(),
            last_step: None,
            steps: 0,
        })
    }

    /// Compact by `policy` (see [`crate::context`]).
    pub fn set_context_policy(&mut self, policy: Arc<dyn ContextPolicy>) {
        self.context = Some(policy);
    }

    /// The conversation's size, estimated at three bytes to a token (rounded up), with the system prompt and
    /// the tools, which go with every request.
    pub fn context_tokens(&self) -> usize {
        let mut bytes = self.system.len();
        for spec in &self.specs {
            bytes += spec.name.len() + spec.description.len() + spec.input_schema.to_string().len();
        }
        for m in &self.history {
            if let Some((_, raw)) = &m.raw {
                bytes += raw.to_string().len();
                continue;
            }
            for b in &m.blocks {
                bytes += match b {
                    Block::Text { text } => text.len(),
                    Block::ToolUse { name, input, .. } => name.len() + input.to_string().len(),
                    Block::ToolResult { content, image, .. } => {
                        content.len() + image.as_ref().map_or(0, |_| IMAGE_CONTEXT_BYTES)
                    }
                };
            }
        }
        bytes.div_ceil(3)
    }

    /// Keeps only the newest screenshots: an old one shows a screen that is gone, and each costs about 1,500
    /// tokens on every later request. They are dropped in batches (past [`MAX_IMAGES`], down to
    /// [`KEPT_IMAGES`]), because every change to earlier messages costs the provider's prompt cache once.
    fn drop_old_images(&mut self) {
        let has = |b: &Block| matches!(b, Block::ToolResult { image: Some(_), .. });
        let count = self
            .history
            .iter()
            .flat_map(|m| &m.blocks)
            .filter(|b| has(b))
            .count();
        if count <= MAX_IMAGES {
            return;
        }
        let mut drop = count - KEPT_IMAGES;
        for b in self.history.iter_mut().flat_map(|m| &mut m.blocks) {
            if drop == 0 {
                break;
            }
            if let Block::ToolResult { image, content, .. } = b
                && image.take().is_some()
            {
                content.push_str("\n[This screenshot was dropped; the screen has changed since.]");
                drop -= 1;
            }
        }
    }

    fn context_state(&self) -> ContextState {
        ContextState {
            tokens: self.context_tokens(),
            window: self.context_window,
            task: self.task.clone(),
            last_step: self.last_step.clone(),
            steps: self.steps,
        }
    }

    /// Asks the model for a summary of the conversation and replaces the conversation with it. Nothing changes
    /// when the model gives no summary. The tools still go with the request (a conversation with tool calls in
    /// it needs them), but the model is asked not to call any, and a call it makes anyway is not run.
    pub async fn compact(&mut self, events: &UnboundedSender<LoopEvent>) -> Result<bool> {
        let before = self.context_state().percent();
        let mut messages = self.history.clone();
        match messages.last_mut() {
            Some(last) if last.role == ChatRole::User && last.raw.is_none() => {
                last.blocks.push(Block::Text {
                    text: COMPACT_REQUEST.into(),
                });
            }
            _ => messages.push(ChatMessage::user(COMPACT_REQUEST)),
        }
        let resp = self
            .provider
            .turn(
                TurnRequest {
                    system: &self.system,
                    tools: &self.specs,
                    messages: &messages,
                },
                &|_| {},
            )
            .await?;
        let summary = resp.message.text();
        if summary.trim().is_empty() || resp.stop_reason == StopReason::Refusal {
            return Ok(false);
        }
        self.history = vec![ChatMessage::user(compacted_message(
            &self.task,
            summary.trim(),
        ))];
        self.steps = 0;
        let after = self.context_state().percent();
        let _ = events.send(LoopEvent::Compacted { before, after });
        Ok(true)
    }

    /// Use `provider` from the next turn on; the conversation carries over. For a credential that expires (an
    /// Astra credit token), not to switch vendors mid-conversation.
    pub fn set_provider(&mut self, provider: Arc<dyn Provider>) {
        self.provider = provider;
    }

    /// The conversation so far.
    pub fn history(&self) -> &[ChatMessage] {
        &self.history
    }

    /// Validate tool input against its schema. `Err` carries the message for the model.
    fn validate(&self, call: &ToolCall) -> std::result::Result<Value, String> {
        let input = match &call.input {
            Ok(v) => v,
            Err(raw) => return Err(format!("Tool input was not valid JSON. Raw input: {raw}")),
        };
        let Some(validator) = self.validators.get(&call.name) else {
            return Err(format!("Unknown tool: {}", call.name));
        };
        let errors: Vec<String> = validator
            .iter_errors(input)
            .map(|e| e.to_string())
            .collect();
        if errors.is_empty() {
            Ok(input.clone())
        } else {
            Err(format!(
                "Tool input does not match the schema: {}. Raw input: {}",
                errors.join("; "),
                input
            ))
        }
    }

    /// Send a user message and run the loop until the model ends its turn.
    pub async fn run(
        &mut self,
        user: impl Into<String>,
        events: &UnboundedSender<LoopEvent>,
    ) -> Result<LoopOutcome> {
        let user = user.into();
        self.task = user.clone();
        self.history.push(ChatMessage::user(user));
        let mut truncated_retries = 0;
        for turn in 0..self.max_turns {
            // Before each model call after the first: the tool results may have filled the window.
            if turn > 0
                && let Some(policy) = self.context.clone()
                && should_compact(policy.as_ref(), &self.context_state()).await
            {
                self.compact(events).await?;
            }
            let tx = events.clone();
            let on_event = move |e: StreamEvent| {
                if let StreamEvent::TextDelta(t) = e {
                    let _ = tx.send(LoopEvent::TextDelta(t));
                }
            };
            let resp = self
                .provider
                .turn(
                    TurnRequest {
                        system: &self.system,
                        tools: &self.specs,
                        messages: &self.history,
                    },
                    &on_event,
                )
                .await?;
            // Always keep the full assistant content (thinking blocks included, unchanged).
            self.history.push(resp.message.clone());
            let text = resp.message.text();
            if !text.is_empty() {
                let _ = events.send(LoopEvent::Text(text.clone()));
            }
            match resp.stop_reason {
                StopReason::Refusal => {
                    return Ok(LoopOutcome::Refused {
                        explanation: resp.refusal,
                    });
                }
                StopReason::PauseTurn => continue,
                StopReason::MaxTokens if !resp.tool_calls.is_empty() => {
                    truncated_retries += 1;
                    if truncated_retries > 2 {
                        return Err(LlmError::Stream(
                            "tool calls keep hitting max_tokens".into(),
                        ));
                    }
                    let results = resp
                        .tool_calls
                        .iter()
                        .map(|c| Block::ToolResult {
                            tool_use_id: c.id.clone(),
                            content: "Not run: the response hit max_tokens before this tool call was complete. \
                                      Retry with a smaller input (for example, split the edit into parts)."
                                .into(),
                            is_error: true,
                            image: None,
                        })
                        .collect();
                    self.history.push(ChatMessage {
                        role: ChatRole::User,
                        blocks: results,
                        raw: None,
                    });
                }
                StopReason::ToolUse if !resp.tool_calls.is_empty() => {
                    truncated_retries = 0;
                    let mut results = Vec::new();
                    for call in &resp.tool_calls {
                        let block = match self.validate(call) {
                            Err(msg) => Block::ToolResult {
                                tool_use_id: call.id.clone(),
                                content: msg,
                                is_error: true,
                                image: None,
                            },
                            Ok(input) => {
                                let _ = events.send(LoopEvent::ToolStarted {
                                    name: call.name.clone(),
                                    input: input.clone(),
                                });
                                let out = self.tools.execute(&call.name, &input).await;
                                self.steps += 1;
                                if let Some((verb, target)) = &out.log {
                                    self.last_step = Some(format!("{verb} {target}"));
                                }
                                let _ = events.send(LoopEvent::ToolFinished {
                                    name: call.name.clone(),
                                    is_error: out.is_error,
                                    log: out.log.clone(),
                                });
                                Block::ToolResult {
                                    tool_use_id: call.id.clone(),
                                    content: out.content,
                                    is_error: out.is_error,
                                    image: out.image,
                                }
                            }
                        };
                        results.push(block);
                    }
                    // All results of the turn go back in one user message.
                    self.history.push(ChatMessage {
                        role: ChatRole::User,
                        blocks: results,
                        raw: None,
                    });
                    self.drop_old_images();
                }
                _ => return Ok(LoopOutcome::Done { text }),
            }
        }
        Ok(LoopOutcome::TurnLimit)
    }
}
