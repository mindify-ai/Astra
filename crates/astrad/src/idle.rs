//! Stopping by itself: a cloud sandbox costs money while it runs, so `astrad --exit-when-idle-mins` ends the
//! process once none of this node's missions has had an agent working, queued or waiting on a person for that
//! long. Only this node's missions count, so teammates busy elsewhere in the workspace don't keep it up.

use std::time::Duration;

use astra_node::Node;
use astra_protocol::{MissionAgentStatus, State};

/// How often the node looks.
pub const POLL: Duration = Duration::from_secs(20);

/// True while a mission that runs on `node_id` has an agent working, queued or waiting on a person.
pub fn busy(state: &State, node_id: &str) -> bool {
    state.mission_agents.values().any(|ma| {
        ma.enabled
            && matches!(
                ma.status,
                MissionAgentStatus::Working
                    | MissionAgentStatus::Queued
                    | MissionAgentStatus::NeedsYou
            )
            && state
                .missions
                .get(&ma.mission_id)
                .is_some_and(|m| m.archived_at.is_none() && m.node_id.as_deref() == Some(node_id))
    })
}

/// Resolves once the node has not been [`busy`] for `idle`, looking every `poll`.
pub async fn wait_until_idle(node: &Node, idle: Duration, poll: Duration) {
    let mut quiet = Duration::ZERO;
    loop {
        tokio::time::sleep(poll).await;
        if node.with_state(|s| busy(s, node.node_id())) {
            quiet = Duration::ZERO;
        } else {
            quiet += poll;
            if quiet >= idle {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use astra_protocol::Seed;

    fn demo() -> State {
        let seed: Seed =
            serde_json::from_str(include_str!("../../../fixtures/seed.json")).expect("seed");
        State::from_seed(seed)
    }

    #[test]
    fn only_this_nodes_unfinished_work_counts() {
        let mut s = demo();
        assert!(busy(&s, "n-mark-desktop"));
        assert!(!busy(&s, "n-sandbox-p-mark"));
        for ma in s.mission_agents.values_mut() {
            if ma.status != MissionAgentStatus::NeedsYou {
                ma.status = MissionAgentStatus::Done;
            }
        }
        // Waiting on a person keeps the sandbox, and its worktree, up.
        assert!(busy(&s, "n-mark-desktop"));
        for ma in s.mission_agents.values_mut() {
            ma.status = MissionAgentStatus::Idle;
        }
        assert!(!busy(&s, "n-mark-desktop"));
    }
}
