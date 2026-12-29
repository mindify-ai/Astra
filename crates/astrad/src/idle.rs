//! Stopping by itself: a cloud sandbox costs money while it runs, so `astrad --exit-when-idle-mins` ends the
//! process once none of this node's missions has had an agent working, queued or waiting on a person for that
//! long. Only this node's missions count, so teammates busy elsewhere in the workspace don't keep it up.
//!
//! When a mission is only waiting on a person (`NeedsYou`), the sandbox stays up so its worktree stays alive,
//! and emits a warning after `wait_warn` so the person knows to come back before the session or daily cap hits.
//! When `max_runtime` is set (from the relay's timeout), the sandbox warns `cap_warn_before` ahead and stops
//! cleanly ahead of the hard container kill so it can flush results and post a clear stop reason.

use std::time::Duration;

use astra_node::Node;
use astra_protocol::{MissionAgentStatus, State};

/// How often the node looks.
pub const POLL: Duration = Duration::from_secs(20);
/// Default lead time before `max_runtime` to warn active missions.
pub const CAP_WARN_BEFORE: Duration = Duration::from_secs(10 * 60);
/// Default time waiting on a person before posting a reminder.
pub const WAIT_WARN_AFTER: Duration = Duration::from_secs(30 * 60);

/// Why the sandbox decided to stop itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    Idle,
    TimeLimit,
}

impl StopReason {
    pub fn as_text(self) -> &'static str {
        match self {
            StopReason::Idle => "idle timeout reached",
            StopReason::TimeLimit => "time limit reached",
        }
    }
}

/// Settings for [`wait_until_stop`].
#[derive(Debug, Clone, Copy)]
pub struct StopConfig {
    /// Exit after this long with nothing working, queued or waiting on a person.
    pub idle: Option<Duration>,
    /// Exit after this total runtime (gracefully, ahead of Cloud Run's hard kill).
    pub max_runtime: Option<Duration>,
    /// Warn this long before `max_runtime` expires.
    pub cap_warn_before: Duration,
    /// Warn once after missions have only been waiting on a person for this long.
    pub wait_warn_after: Duration,
    /// How often to check.
    pub poll: Duration,
}

impl StopConfig {
    pub fn idle_only(idle: Duration, poll: Duration) -> Self {
        StopConfig {
            idle: Some(idle),
            max_runtime: None,
            cap_warn_before: CAP_WARN_BEFORE,
            wait_warn_after: WAIT_WARN_AFTER,
            poll,
        }
    }
}

/// True while a mission that runs on `node_id` has an agent working or queued.
pub fn active_work(state: &State, node_id: &str) -> bool {
    state.mission_agents.values().any(|ma| {
        ma.enabled
            && matches!(
                ma.status,
                MissionAgentStatus::Working | MissionAgentStatus::Queued
            )
            && state
                .missions
                .get(&ma.mission_id)
                .is_some_and(|m| m.archived_at.is_none() && m.node_id.as_deref() == Some(node_id))
    })
}

/// True while a mission that runs on `node_id` is waiting on a person (`NeedsYou`) and none is actively working.
pub fn waiting_on_you(state: &State, node_id: &str) -> bool {
    !active_work(state, node_id)
        && state.mission_agents.values().any(|ma| {
            ma.enabled
                && ma.status == MissionAgentStatus::NeedsYou
                && state
                    .missions
                    .get(&ma.mission_id)
                    .is_some_and(|m| m.archived_at.is_none() && m.node_id.as_deref() == Some(node_id))
        })
}

/// True while a mission that runs on `node_id` has an agent working, queued or waiting on a person.
pub fn busy(state: &State, node_id: &str) -> bool {
    active_work(state, node_id) || waiting_on_you(state, node_id)
}

/// Pure decision helper stepped by [`wait_until_stop`], separated for deterministic unit testing.
#[derive(Debug, Default)]
struct Tracker {
    elapsed: Duration,
    quiet: Duration,
    waiting: Duration,
    cap_warned: bool,
    wait_warned: bool,
}

impl Tracker {
    fn step(
        &mut self,
        is_active: bool,
        is_waiting: bool,
        cfg: &StopConfig,
    ) -> (Option<String>, Option<StopReason>) {
        self.elapsed += cfg.poll;
        let mut warning = None;
        if let Some(max) = cfg.max_runtime {
            if self.elapsed >= max {
                return (None, Some(StopReason::TimeLimit));
            }
            let left = max.saturating_sub(self.elapsed);
            if !self.cap_warned && left <= cfg.cap_warn_before {
                self.cap_warned = true;
                let mins = left.as_secs().div_ceil(60).max(1);
                warning = Some(format!(
                    "Cloud sandbox is stopping in about {mins} min: time limit is near. Commit or push anything you want to keep."
                ));
            }
        }
        if is_active {
            self.quiet = Duration::ZERO;
            self.waiting = Duration::ZERO;
            self.wait_warned = false;
        } else if is_waiting {
            self.quiet = Duration::ZERO;
            self.waiting += cfg.poll;
            if !self.wait_warned && self.waiting >= cfg.wait_warn_after {
                self.wait_warned = true;
                if warning.is_none() {
                    warning = Some(
                        "Cloud sandbox is still running because a mission is waiting on you. Come back to continue or stop it to save minutes.".to_string(),
                    );
                }
            }
        } else {
            self.waiting = Duration::ZERO;
            self.wait_warned = false;
            self.quiet += cfg.poll;
            if let Some(idle) = cfg.idle
                && self.quiet >= idle
            {
                return (warning, Some(StopReason::Idle));
            }
        }
        (warning, None)
    }
}

/// Resolves once the node should stop (idle or time limit), calling `on_warning` for threshold notices.
pub async fn wait_until_stop(
    node: &Node,
    cfg: StopConfig,
    mut on_warning: impl FnMut(&str),
) -> StopReason {
    let mut tracker = Tracker::default();
    loop {
        tokio::time::sleep(cfg.poll).await;
        let (is_active, is_waiting) = node.with_state(|s| {
            (
                active_work(s, node.node_id()),
                waiting_on_you(s, node.node_id()),
            )
        });
        let (warning, stop) = tracker.step(is_active, is_waiting, &cfg);
        if let Some(msg) = warning {
            on_warning(&msg);
        }
        if let Some(reason) = stop {
            return reason;
        }
    }
}

/// Resolves once the node has not been [`busy`] for `idle`, looking every `poll`.
pub async fn wait_until_idle(node: &Node, idle: Duration, poll: Duration) {
    let _ = wait_until_stop(node, StopConfig::idle_only(idle, poll), |_| {}).await;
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
        assert!(!active_work(&s, "n-mark-desktop"));
        assert!(waiting_on_you(&s, "n-mark-desktop"));
        for ma in s.mission_agents.values_mut() {
            ma.status = MissionAgentStatus::Idle;
        }
        assert!(!busy(&s, "n-mark-desktop"));
        assert!(!waiting_on_you(&s, "n-mark-desktop"));
    }

    #[test]
    fn warns_when_waiting_or_near_cap_then_stops() {
        let cfg = StopConfig {
            idle: Some(Duration::from_secs(60)),
            max_runtime: Some(Duration::from_secs(120)),
            cap_warn_before: Duration::from_secs(40),
            wait_warn_after: Duration::from_secs(40),
            poll: Duration::from_secs(20),
        };
        let mut t = Tracker::default();
        // 20s, 40s waiting -> warns once at 40s, does not exit on idle.
        assert_eq!(t.step(false, true, &cfg), (None, None));
        let (w, s) = t.step(false, true, &cfg);
        assert!(w.as_deref().is_some_and(|m| m.contains("waiting on you")));
        assert_eq!(s, None);
        // 60s waiting -> no duplicate waiting warning.
        assert_eq!(t.step(false, true, &cfg), (None, None));
        // 80s active -> cap warning fires (40s remaining <= 40s threshold).
        let (w, s) = t.step(true, false, &cfg);
        assert!(w.as_deref().is_some_and(|m| m.contains("time limit")));
        assert_eq!(s, None);
        // 100s -> no duplicate cap warning.
        assert_eq!(t.step(true, false, &cfg), (None, None));
        // 120s -> stops with TimeLimit.
        assert_eq!(t.step(true, false, &cfg), (None, Some(StopReason::TimeLimit)));

        // Idle stops when neither active nor waiting.
        let idle_cfg = StopConfig {
            idle: Some(Duration::from_secs(40)),
            max_runtime: None,
            cap_warn_before: CAP_WARN_BEFORE,
            wait_warn_after: WAIT_WARN_AFTER,
            poll: Duration::from_secs(20),
        };
        let mut idle_t = Tracker::default();
        assert_eq!(idle_t.step(false, false, &idle_cfg), (None, None));
        assert_eq!(
            idle_t.step(false, false, &idle_cfg),
            (None, Some(StopReason::Idle))
        );
    }
}
