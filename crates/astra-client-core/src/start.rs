//! Starting a mission from a phone: where it can run, and the names a new mission gets.
//!
//! Mirrors `createMission` and its helpers in `packages/client/src/actions.ts` and `nodes.ts`.

use astra_protocol::{AgentStatus, State};

/// A repository a mission can work on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepositoryChoice {
    pub id: String,
    pub name: String,
    pub default_branch: String,
}

/// A runner node with at least one connected agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComputerChoice {
    pub id: String,
    pub name: String,
    /// Connected agents it can seat a team from.
    pub agents: usize,
}

/// What a new mission can be started with. The first of each is the one to offer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StartOptions {
    /// By name.
    pub repositories: Vec<RepositoryChoice>,
    /// The person's own computers first, then by name. Empty: no computer has a connected agent yet.
    pub computers: Vec<ComputerChoice>,
}

/// The node an agent with no node of its own runs on: a runner node of the person, else any runner node.
fn default_runner(state: &State, me: &str) -> Option<String> {
    let mut nodes: Vec<_> = state.nodes.values().collect();
    nodes.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
    nodes
        .iter()
        .find(|n| n.owner_id == me)
        .or(nodes.first())
        .map(|n| n.id.clone())
}

pub fn start_options(state: &State, me: &str) -> StartOptions {
    let mut repositories: Vec<RepositoryChoice> = state
        .repositories
        .values()
        .map(|r| RepositoryChoice {
            id: r.id.clone(),
            name: r.name.clone(),
            default_branch: r.default_branch.clone(),
        })
        .collect();
    repositories.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));

    let fallback = default_runner(state, me);
    let mut computers: Vec<ComputerChoice> = Vec::new();
    for agent in state.agents.values() {
        if agent.adapter.is_none() || agent.status != AgentStatus::Connected {
            continue;
        }
        let Some(node) = agent.node_id.clone().or_else(|| fallback.clone()) else {
            continue;
        };
        match computers.iter_mut().find(|c| c.id == node) {
            Some(computer) => computer.agents += 1,
            None => computers.push(ComputerChoice {
                name: state
                    .nodes
                    .get(&node)
                    .map(|n| n.name.clone())
                    .unwrap_or_default(),
                id: node,
                agents: 1,
            }),
        }
    }
    let mine = |id: &str| state.nodes.get(id).is_some_and(|n| n.owner_id == me);
    computers.sort_by(|a, b| (!mine(&a.id), &a.name, &a.id).cmp(&(!mine(&b.id), &b.name, &b.id)));
    StartOptions {
        repositories,
        computers,
    }
}

/// A short title from a goal: the first sentence of its first line, without the punctuation that ends it.
pub fn title_from_goal(goal: &str) -> String {
    let line = goal.trim().lines().next().unwrap_or_default();
    let mut end = line.len();
    let mut chars = line.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if matches!(c, '.' | '!' | '?')
            && chars.peek().is_some_and(|(_, next)| next.is_whitespace())
        {
            end = i + c.len_utf8();
            break;
        }
    }
    let title: String = line[..end]
        .trim_end_matches(['.', '!', '?', ':'])
        .trim()
        .chars()
        .take(80)
        .collect();
    if title.is_empty() {
        "New mission".into()
    } else {
        title
    }
}

/// A branch-safe name: lower case letters and digits, joined by single dashes, at most `max` long.
pub fn slugify(text: &str, max: usize) -> String {
    let mut slug = String::new();
    for c in text.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug: String = slug.chars().take(max).collect();
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "mission".into()
    } else {
        slug.into()
    }
}

/// `wanted`, or `wanted-2`, `wanted-3`, ... when another mission on the repository already uses it: git checks a
/// branch out only once.
pub fn unique_branch(state: &State, repo_id: &str, wanted: &str) -> String {
    let taken = |branch: &str| {
        state
            .missions
            .values()
            .any(|m| m.repo_id == repo_id && m.branch == branch)
    };
    let mut branch = wanted.to_string();
    let mut n = 2;
    while taken(&branch) {
        branch = format!("{wanted}-{n}");
        n += 1;
    }
    branch
}

/// The next mission number.
pub fn next_number(state: &State) -> i64 {
    state.missions.values().map(|m| m.number).max().unwrap_or(0) + 1
}
