//! Command policy and authorization rules.

use std::path::Path;

use astra_protocol::CommandPolicy;

/// Whether running a command needs a human approval.
///
/// `askMe` / `askSteerers` always ask. `auto` runs without asking, except commands whose working directory is
/// outside the agent's worktree, which always need approval.
pub fn command_needs_approval(policy: CommandPolicy, cwd: Option<&Path>, worktree: &Path) -> bool {
    match policy {
        CommandPolicy::AskMe | CommandPolicy::AskSteerers => true,
        CommandPolicy::Auto => match cwd {
            None => false,
            Some(c) => !within(c, worktree),
        },
    }
}

/// Lexical + canonical containment check.
pub fn within(path: &Path, root: &Path) -> bool {
    let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    canon(path).starts_with(canon(root))
}

pub use astra_protocol::policy::{access, may_decide, may_manage, may_steer};

#[cfg(test)]
mod tests {
    use super::*;
    use astra_protocol::State;

    #[test]
    fn policy_rules() {
        let wt = std::env::temp_dir();
        assert!(command_needs_approval(CommandPolicy::AskMe, None, &wt));
        assert!(command_needs_approval(
            CommandPolicy::AskSteerers,
            Some(&wt),
            &wt
        ));
        assert!(!command_needs_approval(CommandPolicy::Auto, None, &wt));
        assert!(!command_needs_approval(
            CommandPolicy::Auto,
            Some(&wt.join("sub")),
            &wt
        ));
        assert!(command_needs_approval(
            CommandPolicy::Auto,
            Some(Path::new("/")),
            &wt
        ));
    }

    #[test]
    fn authorization_rules_on_seed() {
        let raw = include_str!("../../../fixtures/seed.json");
        let seed: astra_protocol::Seed = serde_json::from_str(raw).expect("seed");
        let state = State::from_seed(seed);
        assert!(may_decide(&state, "m-014", "p-mark", None));
        assert!(!may_decide(&state, "m-014", "p-lin", None)); // policy owner
        assert!(may_decide(
            &state,
            "m-014",
            "p-lin",
            Some(CommandPolicy::AskSteerers)
        ));
        assert!(!may_decide(
            &state,
            "m-014",
            "p-jo",
            Some(CommandPolicy::AskSteerers)
        )); // watch only
        assert!(may_steer(&state, "m-014", "p-lin"));
        assert!(!may_steer(&state, "m-014", "p-jo"));
    }
}
