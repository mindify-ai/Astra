//! Skills: named instructions the workspace gives every agent. See `docs/PROTOCOL.md` ("Skills").
//!
//! A skill is plain text, so it reaches an agent the one way every adapter shares: its brief. Each turn's
//! brief carries the enabled skills in full, by name, within a size budget.

use astra_protocol::{Skill, State};

/// The most of one skill's instructions that goes into a brief, in UTF-8 bytes. Longer ones are cut there.
pub const MAX_SKILL_BYTES: usize = 8_000;
/// The most skill instructions one brief carries, in UTF-8 bytes. Skills that no longer fit are named, not
/// loaded.
pub const MAX_BRIEF_BYTES: usize = 24_000;

/// `text` cut to at most `max` bytes, on a character boundary.
fn clip_bytes(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The enabled skills that have something to say, by name then id (the order they are loaded in).
pub fn enabled(state: &State) -> Vec<&Skill> {
    let mut skills: Vec<&Skill> = state
        .skills
        .values()
        .filter(|s| s.enabled && !s.name.trim().is_empty() && !s.instructions.trim().is_empty())
        .collect();
    skills.sort_by(|a, b| (a.name.trim(), &a.id).cmp(&(b.name.trim(), &b.id)));
    skills
}

/// The part of a brief that carries the workspace's skills, or `None` when there are none.
pub fn brief(state: &State) -> Option<String> {
    let skills = enabled(state);
    if skills.is_empty() {
        return None;
    }
    let mut out = String::from(
        "Skills for this workspace. Follow a skill whenever its description fits what you are doing.",
    );
    let mut used = 0;
    let mut left_out = Vec::new();
    for skill in skills {
        let text = clip_bytes(skill.instructions.trim(), MAX_SKILL_BYTES).trim_end();
        if used + text.len() > MAX_BRIEF_BYTES {
            left_out.push(skill.name.trim());
            continue;
        }
        used += text.len();
        out.push_str("\n\n## ");
        out.push_str(skill.name.trim());
        let description = skill.description.trim();
        if !description.is_empty() {
            out.push_str("\nWhen to use: ");
            out.push_str(description);
        }
        out.push('\n');
        out.push_str(text);
    }
    if !left_out.is_empty() {
        out.push_str("\n\nNot loaded (over the size limit): ");
        out.push_str(&left_out.join(", "));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(id: &str, name: &str, instructions: &str, enabled: bool) -> Skill {
        Skill {
            id: id.into(),
            name: name.into(),
            description: format!("Use for {name}."),
            instructions: instructions.into(),
            enabled,
        }
    }

    fn state(skills: Vec<Skill>) -> State {
        let mut s = State::new("ws", "p");
        for k in skills {
            s.insert(k.into());
        }
        s
    }

    #[test]
    fn no_skills_no_brief() {
        assert_eq!(brief(&state(vec![])), None);
        assert_eq!(brief(&state(vec![skill("a", "Off", "x", false)])), None);
        assert_eq!(brief(&state(vec![skill("a", "Empty", "  ", true)])), None);
    }

    #[test]
    fn enabled_skills_in_name_order_with_their_description() {
        let b = brief(&state(vec![
            skill("sk-2", "Tests", "Run the suite.", true),
            skill("sk-1", "Commits", "Imperative subject.", true),
            skill("sk-3", "Hidden", "Never shown.", false),
        ]))
        .expect("brief");
        let commits = b.find("## Commits\nWhen to use: Use for Commits.\nImperative subject.");
        let tests = b.find("## Tests\nWhen to use: Use for Tests.\nRun the suite.");
        assert!(commits.is_some() && commits < tests, "{b}");
        assert!(!b.contains("Hidden") && !b.contains("Not loaded"));
    }

    #[test]
    fn a_long_skill_is_cut_and_ones_over_the_budget_are_named() {
        // Multi-byte text: the cut must land on a character boundary.
        let long = "é".repeat(MAX_SKILL_BYTES);
        let nearly = "x".repeat(MAX_SKILL_BYTES - 1);
        let b = brief(&state(vec![
            skill("a", "A", &long, true),
            skill("b", "B", &long, true),
            skill("c", "C", &nearly, true),
            skill("d", "D", &long, true),
            skill("e", "E", "y", true),
        ]))
        .expect("brief");
        assert_eq!(b.matches('é').count(), 2 * (MAX_SKILL_BYTES / 2));
        // D does not fit in what A, B and C left; the one-byte skill after it still does.
        assert!(b.contains("## E\n") && !b.contains("## D\n"));
        assert!(b.ends_with("Not loaded (over the size limit): D"));
    }
}
