//! Context management for the tool loop: how full the conversation is, and when to compact it (summarise the
//! work so far and carry on from the summary).
//!
//! The loop measures the conversation before every model call and asks its [`ContextPolicy`]. Below
//! [`Thresholds::soft`] it never compacts and asks nobody; at or past [`Thresholds::hard`] it always compacts, so
//! a request never outgrows the model's window. In between, the policy decides: [`Thresholds`] alone waits for
//! the hard limit, and a policy can consult something smarter there (the runner asks the relay's decision model).

/// How full the conversation is, for a [`ContextPolicy`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextState {
    /// Estimated tokens of the whole conversation (three bytes to a token, rounded up: on the safe side).
    pub tokens: usize,
    /// The model's context window, in tokens.
    pub window: usize,
    /// The task this run started from (its first user message).
    pub task: String,
    /// The last thing the agent did (`edit src/x.rs`), when it did something.
    pub last_step: Option<String>,
    /// Tool calls made since the conversation started or was last compacted.
    pub steps: usize,
}

impl ContextState {
    /// How full the window is, in whole percent (0 to 100).
    pub fn percent(&self) -> u8 {
        if self.window == 0 {
            return 100;
        }
        ((self.tokens.saturating_mul(100)) / self.window).min(100) as u8
    }
}

/// Where compaction starts to be considered, and where it is forced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Thresholds {
    /// Below this percent of the window: never compact.
    pub soft: u8,
    /// At or past this percent: always compact.
    pub hard: u8,
}

impl Default for Thresholds {
    fn default() -> Self {
        Thresholds { soft: 50, hard: 85 }
    }
}

/// Decides when the loop compacts.
#[async_trait::async_trait]
pub trait ContextPolicy: Send + Sync {
    /// The thresholds the loop applies before asking [`ContextPolicy::decide`].
    fn thresholds(&self) -> Thresholds {
        Thresholds::default()
    }
    /// Asked only between the thresholds: true to compact now.
    async fn decide(&self, state: &ContextState) -> bool;
}

#[async_trait::async_trait]
impl ContextPolicy for Thresholds {
    fn thresholds(&self) -> Thresholds {
        *self
    }
    async fn decide(&self, _state: &ContextState) -> bool {
        false
    }
}

/// Whether to compact, by the policy's thresholds and, between them, its decision.
pub async fn should_compact(policy: &dyn ContextPolicy, state: &ContextState) -> bool {
    let t = policy.thresholds();
    let percent = state.percent();
    if percent < t.soft {
        return false;
    }
    if percent >= t.hard {
        return true;
    }
    policy.decide(state).await
}

/// The default context window, in tokens, when the model's is not known.
pub const DEFAULT_WINDOW: usize = 200_000;

/// What the model is asked to write when the loop compacts. The summary replaces the conversation, so it must
/// carry everything the work still needs.
pub const COMPACT_REQUEST: &str = "The conversation is about to be compacted to free context. Do not call any \
tool. Write a summary that will replace everything above, so you can carry on from it alone: the task and \
what done means; what you have done so far, with the files you changed; what you found out that still \
matters (errors, decisions, commands that work); and exactly what is left to do next.";

/// The message the conversation is replaced with after compacting.
pub fn compacted_message(task: &str, summary: &str) -> String {
    format!(
        "{task}\n\n---\nThe conversation so far was compacted to free context. Summary of the work so far:\n\n\
         {summary}\n\nCarry on with the task from here."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(tokens: usize) -> ContextState {
        ContextState {
            tokens,
            window: 1000,
            task: "t".into(),
            last_step: None,
            steps: 0,
        }
    }

    struct Always;
    #[async_trait::async_trait]
    impl ContextPolicy for Always {
        async fn decide(&self, _: &ContextState) -> bool {
            true
        }
    }

    #[tokio::test]
    async fn below_soft_never_past_hard_always_between_the_policy() {
        assert!(!should_compact(&Always, &state(499)).await);
        assert!(should_compact(&Always, &state(500)).await);
        assert!(!should_compact(&Thresholds::default(), &state(849)).await);
        assert!(should_compact(&Thresholds::default(), &state(850)).await);
        assert_eq!(state(5000).percent(), 100);
    }
}
