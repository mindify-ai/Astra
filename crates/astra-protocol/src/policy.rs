//! Who may do what in a mission. Runner nodes enforce these rules; clients use them to offer only what will be
//! accepted. They mirror `packages/client/src/policy.ts`.

use crate::entities::{Access, ApprovalPolicy, CommandPolicy, Membership};
use crate::state::State;

/// The access a person has in a mission.
pub fn access(state: &State, mission_id: &str, person_id: &str) -> Option<Access> {
    state
        .memberships
        .get(&Membership::id_for(mission_id, person_id))
        .map(|m| m.access)
}

/// Whether `actor` may decide approvals (and merge) in a mission: the owner always; members with `steer`
/// access when the mission's approval policy is `steerers` or the agent's command policy is `askSteerers`.
pub fn may_decide(
    state: &State,
    mission_id: &str,
    actor: &str,
    agent_policy: Option<CommandPolicy>,
) -> bool {
    let Some(mission) = state.missions.get(mission_id) else {
        return false;
    };
    if mission.owner_id == actor {
        return true;
    }
    let steerers_allowed = mission.approval_policy == ApprovalPolicy::Steerers
        || agent_policy == Some(CommandPolicy::AskSteerers);
    steerers_allowed
        && matches!(
            access(state, mission_id, actor),
            Some(Access::Steer | Access::Owner)
        )
}

/// Whether `actor` may archive or delete a mission: only its owner.
pub fn may_manage(state: &State, mission_id: &str, actor: &str) -> bool {
    state
        .missions
        .get(mission_id)
        .is_some_and(|m| m.owner_id == actor)
}

/// Whether `actor` may steer (has owner or steer access).
pub fn may_steer(state: &State, mission_id: &str, actor: &str) -> bool {
    state
        .missions
        .get(mission_id)
        .is_some_and(|m| m.owner_id == actor)
        || matches!(
            access(state, mission_id, actor),
            Some(Access::Steer | Access::Owner)
        )
}
