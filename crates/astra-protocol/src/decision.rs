//! The topology decision's pure parts: the rules scorer a runner node falls back on (and clients preview with),
//! and the team builder that turns a topology into roles on connected agents. See `docs/PROTOCOL.md`
//! ("Topologies and the decision").
//!
//! `packages/client/src/decision.ts` is the same code in TypeScript; `fixtures/decision-conformance.json` pins
//! both. Everything is integer arithmetic on ASCII-lowercased text, so the two cannot drift.

use serde::{Deserialize, Serialize};

use crate::entities::{
    Decision, DecisionSource, DecisionState, MissionSpec, Role, Topology, TopologyOdds,
};

/// What a decision is made from.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionInput {
    pub goal: String,
    pub done_when: Vec<String>,
    pub constraints: Vec<String>,
    /// How many agents are connected and could take a role.
    pub agents: u32,
}

impl DecisionInput {
    pub fn new(goal: &str, spec: Option<&MissionSpec>, agents: usize) -> DecisionInput {
        DecisionInput {
            goal: goal.to_string(),
            done_when: spec.map(|s| s.done_when.clone()).unwrap_or_default(),
            constraints: spec.map(|s| s.constraints.clone()).unwrap_or_default(),
            agents: u32::try_from(agents).unwrap_or(u32::MAX),
        }
    }
}

/// What a decider answers: the choice, its odds and the three signals that size the team. Whole percent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionAnswer {
    pub topology: Topology,
    pub confidence: u8,
    /// Every topology, most likely first.
    pub probabilities: Vec<TopologyOdds>,
    pub size: u8,
    pub risk: u8,
    pub needs_tests: u8,
    /// The model that answered; null for the rules.
    pub model: Option<String>,
}

/// A decision model's answer under this confidence is not acted on: a person picks (`state: review`).
pub const REVIEW_BELOW: u8 = 50;

/// The order ties are broken in: the plainest shape first.
const PREFERENCE: [Topology; 5] = [
    Topology::Pipeline,
    Topology::Solo,
    Topology::Loop,
    Topology::Swarm,
    Topology::Race,
];

const SMALL: &[&str] = &[
    "typo", "rename", "one-line", "one line", "tiny", "bump ", "comment",
];
const LARGE: &[&str] = &[
    "refactor",
    "migrate",
    "migration",
    "rewrite",
    "across",
    "entire",
    "overhaul",
    "redesign",
];
const RISKY: &[&str] = &[
    "auth",
    "login",
    "password",
    "payment",
    "billing",
    "security",
    "encrypt",
    "secret",
    "token",
    "migration",
    "database",
    "schema",
    "delete",
    "production",
    "public api",
    "permission",
];
const KEEP: &[&str] = &[
    "unchanged",
    "backward",
    "compatible",
    "must not",
    "do not break",
    "without breaking",
];
const TESTS: &[&str] = &[
    "test",
    "coverage",
    "regression",
    "bug",
    "fix",
    "failing",
    "flaky",
];
const MANY: &[&str] = &[
    "each ",
    "every ",
    "all the ",
    "both ",
    "multiple",
    "several",
    "endpoints",
    "modules",
    "services",
    "pages",
    "components",
];
const EXPLORE: &[&str] = &[
    "compare",
    "alternative",
    "approaches",
    "best way",
    "prototype",
    "experiment",
    "explore",
    "fastest",
    "optimi",
];
const QUALITY: &[&str] = &[
    "polish",
    "refine",
    "iterate",
    "until ",
    "carefully",
    "robust",
    "strict",
    "harden",
    "audit",
];

fn any(text: &str, words: &[&str]) -> bool {
    words.iter().any(|w| text.contains(w))
}

fn clamp(n: i32) -> u8 {
    n.clamp(0, 100) as u8
}

/// Lines of the goal that are list items: `- x`, `* x`, `1. x`, `2) x`.
fn list_items(goal: &str) -> i32 {
    let mut n = 0;
    for line in goal.split('\n') {
        let line = line.trim_matches(|c: char| c == ' ' || c == '\t' || c == '\r');
        let bullet = line.starts_with("- ") || line.starts_with("* ");
        let digits = line.bytes().take_while(u8::is_ascii_digit).count();
        let numbered = digits > 0
            && digits <= 2
            && matches!(line.as_bytes().get(digits), Some(b'.') | Some(b')'))
            && line.as_bytes().get(digits + 1) == Some(&b' ');
        if bullet || numbered {
            n += 1;
        }
    }
    n
}

/// The three signals the rules read from a prompt: how much work, how risky, how much it needs tests.
pub fn signals(input: &DecisionInput) -> (u8, u8, u8) {
    let text = input.goal.to_ascii_lowercase();
    let words = text.split_ascii_whitespace().count();
    let done = i32::try_from(input.done_when.len()).unwrap_or(i32::MAX);
    let constraints = input.constraints.len();

    let mut size: i32 = match words {
        0..=12 => 10,
        13..=40 => 35,
        41..=120 => 60,
        _ => 80,
    };
    if any(&text, LARGE) {
        size = (size + 15).max(60);
    }
    size += (done * 5).min(15);
    if any(&text, SMALL) {
        size = size.min(15);
    }
    let size = clamp(size);

    let mut risk: i32 = 20;
    if any(&text, RISKY) {
        risk += 30;
    }
    if constraints > 0 {
        risk += 10;
    }
    if constraints >= 3 {
        risk += 10;
    }
    if any(&text, KEEP) {
        risk += 15;
    }
    let risk = clamp(risk);

    let mut tests: i32 = 30;
    if any(&text, TESTS) {
        tests += 40;
    }
    if done > 0 {
        tests += 15;
    }
    if risk >= 50 {
        tests += 10;
    }
    (size, risk, clamp(tests))
}

/// Whole percents that add up to 100, by largest remainder, most likely first. `scores` are weights of any
/// scale; none may be negative.
pub fn odds_from_scores(scores: &[(Topology, i32)]) -> Vec<TopologyOdds> {
    let total: i32 = scores.iter().map(|(_, s)| *s).sum::<i32>().max(1);
    let mut rows: Vec<(Topology, i32, i32)> = scores
        .iter()
        .map(|(t, s)| (*t, s * 100 / total, s * 100 % total))
        .collect();
    let mut left = 100 - rows.iter().map(|r| r.1).sum::<i32>();
    let rank = |t: Topology| PREFERENCE.iter().position(|p| *p == t).unwrap_or(0);
    let mut by_remainder: Vec<usize> = (0..rows.len()).collect();
    by_remainder.sort_by(|a, b| {
        rows[*b]
            .2
            .cmp(&rows[*a].2)
            .then(rank(rows[*a].0).cmp(&rank(rows[*b].0)))
    });
    for i in by_remainder {
        if left <= 0 {
            break;
        }
        rows[i].1 += 1;
        left -= 1;
    }
    rows.sort_by(|a, b| b.1.cmp(&a.1).then(rank(a.0).cmp(&rank(b.0))));
    rows.into_iter()
        .map(|(topology, p, _)| TopologyOdds {
            topology,
            p: clamp(p),
        })
        .collect()
}

/// The rules: a deterministic scorer over the prompt. The fallback when no decision model can be asked, and the
/// preview clients show while a prompt is typed.
pub fn decide_by_rules(input: &DecisionInput) -> DecisionAnswer {
    let text = input.goal.to_ascii_lowercase();
    let (size, risk, needs_tests) = signals(input);
    let parts = list_items(&input.goal);
    let many = any(&text, MANY);
    let explore = any(&text, EXPLORE);
    let quality = any(&text, QUALITY);

    let mut solo = 10;
    if size <= 20 {
        solo += 60;
    } else if size <= 40 {
        solo += 15;
    }
    if parts >= 2 {
        solo -= 20;
    }
    if risk >= 50 {
        solo -= 30;
    }

    let mut pipeline = 30;
    if (30..=75).contains(&size) {
        pipeline += 25;
    }
    if size > 75 {
        pipeline += 10;
    }
    if needs_tests >= 60 {
        pipeline += 10;
    }

    let mut swarm = 5;
    if parts >= 2 {
        swarm += 20 + parts.min(4) * 10;
    }
    if many {
        swarm += 20;
    }
    if size >= 60 {
        swarm += 15;
    }

    let mut race = 5;
    if explore {
        race += 110;
    }

    let mut looped = 5;
    if quality {
        looped += 40;
    }
    if risk >= 70 {
        looped += 30;
    }
    if size <= 25 && risk >= 50 {
        looped += 20;
    }

    let probabilities = odds_from_scores(&[
        (Topology::Solo, solo.max(0)),
        (Topology::Pipeline, pipeline),
        (Topology::Swarm, swarm),
        (Topology::Race, race),
        (Topology::Loop, looped),
    ]);
    let top = probabilities[0];
    DecisionAnswer {
        topology: top.topology,
        confidence: top.p,
        probabilities,
        size,
        risk,
        needs_tests,
        model: None,
    }
}

/// The decision a runner node records for an answer. A model's answer it is not sure of waits for a person; the
/// rules never ask.
pub fn decision_from(answer: &DecisionAnswer, source: DecisionSource, at: &str) -> Decision {
    let review = source == DecisionSource::Jev && answer.confidence < REVIEW_BELOW;
    Decision {
        state: if review {
            DecisionState::Review
        } else {
            DecisionState::Decided
        },
        source,
        topology: Some(answer.topology),
        confidence: Some(answer.confidence),
        probabilities: answer.probabilities.clone(),
        size: Some(answer.size),
        risk: Some(answer.risk),
        needs_tests: Some(answer.needs_tests),
        model: answer.model.clone(),
        decided_by: None,
        decided_at: (!review).then(|| at.to_string()),
    }
}

/// The decision recorded when a person names the topology. The signals of `before` (a model's, in review) are
/// kept so the team is sized the same way; without them the rules' are used.
pub fn decision_by_person(
    topology: Topology,
    before: Option<&Decision>,
    input: &DecisionInput,
    person: &str,
    at: &str,
) -> Decision {
    let (size, risk, needs_tests) = signals(input);
    Decision {
        state: DecisionState::Decided,
        source: DecisionSource::Person,
        topology: Some(topology),
        confidence: None,
        probabilities: before.map(|d| d.probabilities.clone()).unwrap_or_default(),
        size: before.and_then(|d| d.size).or(Some(size)),
        risk: before.and_then(|d| d.risk).or(Some(risk)),
        needs_tests: before.and_then(|d| d.needs_tests).or(Some(needs_tests)),
        model: before.and_then(|d| d.model.clone()),
        decided_by: Some(person.to_string()),
        decided_at: Some(at.to_string()),
    }
}

/// The roles a topology needs, in the order they run, sized by the decision's signals.
pub fn roles_for(
    topology: Topology,
    size: u8,
    risk: u8,
    needs_tests: u8,
    agents: u32,
) -> Vec<Role> {
    match topology {
        Topology::Solo => vec![Role::Builder],
        Topology::Pipeline => {
            let mut roles = Vec::new();
            if size >= 30 {
                roles.push(Role::Planner);
            }
            roles.push(Role::Builder);
            if needs_tests >= 50 {
                roles.push(Role::Tester);
            }
            if risk >= 40 || size >= 50 || roles.len() == 1 {
                roles.push(Role::Reviewer);
            }
            roles
        }
        Topology::Swarm => {
            let mut roles = vec![Role::Planner, Role::Builder, Role::Builder];
            if size >= 75 {
                roles.push(Role::Builder);
            }
            if needs_tests >= 70 {
                roles.push(Role::Tester);
            }
            roles.push(Role::Reviewer);
            roles
        }
        Topology::Race => {
            // One agent is kept for the review where there are enough: with three connected, two race.
            let mut roles = vec![Role::Builder; agents.saturating_sub(1).clamp(2, 3) as usize];
            roles.push(Role::Reviewer);
            roles
        }
        Topology::Loop => vec![Role::Builder, Role::Reviewer],
    }
}

/// A connected agent that can take a role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterAgent {
    pub id: String,
    pub name: String,
}

/// One seat of a team.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Seat {
    pub role: Role,
    pub agent_id: String,
}

/// The role an agent is best known for, by its catalog name.
pub fn preferred_role(name: &str) -> Option<Role> {
    match name {
        "Astra Agent" | "Claude Code" => Some(Role::Planner),
        "Codex" => Some(Role::Builder),
        "LangGraph" => Some(Role::Tester),
        "Gemini CLI" => Some(Role::Reviewer),
        _ => None,
    }
}

/// Seats `roles` on the roster, and answers in the order of `roles`. A builder's seat goes first to an agent that
/// builds nothing yet, so parallel builders land on different agents. After that each seat goes to whoever holds
/// the fewest seats so far; among those, an agent known for the role first, and last an agent known for a role
/// that is still to be seated. Builders are seated after the other roles. One agent may hold several seats, so
/// any topology runs on a single connected agent. The roster is taken in id order.
pub fn seat(roles: &[Role], roster: &[RosterAgent]) -> Vec<Seat> {
    let mut roster: Vec<&RosterAgent> = roster.iter().collect();
    roster.sort_by(|a, b| a.id.cmp(&b.id));
    if roster.is_empty() {
        return Vec::new();
    }
    let mut order: Vec<usize> = (0..roles.len())
        .filter(|i| roles[*i] != Role::Builder)
        .collect();
    order.extend((0..roles.len()).filter(|i| roles[*i] == Role::Builder));
    let mut held = vec![0u32; roster.len()];
    let mut builds = vec![0u32; roster.len()];
    let mut picked = vec![0usize; roles.len()];
    for (n, idx) in order.iter().enumerate() {
        let role = roles[*idx];
        let cost = |i: usize| {
            let fit = match preferred_role(&roster[i].name) {
                Some(r) if r == role => 0,
                Some(r) if order[n + 1..].iter().any(|later| roles[*later] == r) => 2,
                _ => 1,
            };
            let building = if role == Role::Builder { builds[i] } else { 0 };
            (building, held[i], fit, i)
        };
        let best = (0..roster.len()).min_by_key(|i| cost(*i)).unwrap_or(0);
        held[best] += 1;
        if role == Role::Builder {
            builds[best] += 1;
        }
        picked[*idx] = best;
    }
    roles
        .iter()
        .zip(picked)
        .map(|(role, i)| Seat {
            role: *role,
            agent_id: roster[i].id.clone(),
        })
        .collect()
}

/// The team for a decided decision: its roles, seated on the roster.
pub fn team_for(decision: &Decision, roster: &[RosterAgent]) -> Vec<Seat> {
    let Some(topology) = decision.topology else {
        return Vec::new();
    };
    let roles = roles_for(
        topology,
        decision.size.unwrap_or(40),
        decision.risk.unwrap_or(30),
        decision.needs_tests.unwrap_or(40),
        u32::try_from(roster.len()).unwrap_or(u32::MAX),
    );
    seat(&roles, roster)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("../../../fixtures/decision-conformance.json"))
            .expect("fixture")
    }

    #[test]
    fn the_rules_match_the_client() {
        let doc = fixture();
        let cases = doc["cases"].as_array().expect("cases");
        assert!(cases.len() >= 8);
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let input: DecisionInput =
                serde_json::from_value(case["input"].clone()).expect("input");
            let want: DecisionAnswer =
                serde_json::from_value(case["answer"].clone()).expect("answer");
            let got = decide_by_rules(&input);
            assert_eq!(got, want, "{name}");
            assert_eq!(
                got.probabilities
                    .iter()
                    .map(|o| u32::from(o.p))
                    .sum::<u32>(),
                100,
                "{name}: the odds add up"
            );
            let roster: Vec<RosterAgent> =
                serde_json::from_value(case["roster"].clone()).expect("roster");
            let team: Vec<Seat> = serde_json::from_value(case["team"].clone()).expect("team");
            let decision = decision_from(&got, DecisionSource::Rules, "2026-12-16T09:00:00Z");
            assert_eq!(
                decision.state,
                DecisionState::Decided,
                "{name}: the rules never ask"
            );
            assert_eq!(team_for(&decision, &roster), team, "{name}: team");
        }
    }

    #[test]
    fn teams_match_the_client() {
        let doc = fixture();
        for case in doc["teams"].as_array().expect("teams") {
            let name = case["name"].as_str().expect("name");
            let topology: Topology =
                serde_json::from_value(case["topology"].clone()).expect("topology");
            let n = |k: &str| u8::try_from(case[k].as_u64().expect(k)).expect(k);
            let roster: Vec<RosterAgent> =
                serde_json::from_value(case["roster"].clone()).expect("roster");
            let roles: Vec<Role> = serde_json::from_value(case["roles"].clone()).expect("roles");
            let team: Vec<Seat> = serde_json::from_value(case["team"].clone()).expect("team");
            let got = roles_for(
                topology,
                n("size"),
                n("risk"),
                n("needsTests"),
                u32::try_from(roster.len()).expect("len"),
            );
            assert_eq!(got, roles, "{name}: roles");
            assert_eq!(seat(&got, &roster), team, "{name}: seats");
        }
    }

    #[test]
    fn an_unsure_model_answer_waits_for_a_person_and_a_person_settles_it() {
        let input = DecisionInput::new("Add a greeting", None, 2);
        let mut answer = decide_by_rules(&input);
        answer.confidence = REVIEW_BELOW - 1;
        answer.model = Some("typesafe/jev-test".into());
        let review = decision_from(&answer, DecisionSource::Jev, "now");
        assert_eq!(review.state, DecisionState::Review);
        assert_eq!(review.decided_at, None);
        answer.confidence = REVIEW_BELOW;
        assert_eq!(
            decision_from(&answer, DecisionSource::Jev, "now").state,
            DecisionState::Decided
        );
        let picked = decision_by_person(Topology::Loop, Some(&review), &input, "p-1", "later");
        assert_eq!(picked.state, DecisionState::Decided);
        assert_eq!(picked.source, DecisionSource::Person);
        assert_eq!(picked.topology, Some(Topology::Loop));
        assert_eq!(picked.size, review.size);
        assert_eq!(picked.probabilities, review.probabilities);
        assert_eq!(picked.decided_by.as_deref(), Some("p-1"));
    }

    #[test]
    fn every_topology_names_itself() {
        for t in Topology::ALL {
            assert_eq!(Topology::parse(t.as_str()), Some(t));
            assert_eq!(
                serde_json::to_value(t).expect("json"),
                serde_json::Value::String(t.as_str().into())
            );
        }
        assert_eq!(Topology::Race.mode(), crate::MissionMode::Race);
        assert_eq!(Topology::Swarm.mode(), crate::MissionMode::Split);
    }
}
