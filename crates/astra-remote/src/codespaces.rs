//! GitHub Codespaces as SSH hosts, through your own `gh` command and its sign-in: Astra holds no GitHub
//! credential for this. A codespace is reached with `gh codespace ssh -c <name>`, which starts it when it is
//! stopped, signs in with the key `gh` picks (it makes `~/.ssh/codespaces.auto` when you have none) and runs
//! the system `ssh` through GitHub's tunnel to the codespace. Everything else (starting `astrad`, installing
//! it, the `-L` tunnel in a local-only workspace) is the same as for any SSH host.
//!
//! A codespace's alias is `codespace:<name>`, which is never a valid SSH destination (`:` must be followed by
//! a port), so it cannot collide with a host from your ssh config or one you added. Nothing is saved: every
//! codespace `gh codespace list` shows can be connected.
//!
//! Nothing goes through a shell: every value is its own argument, and names are checked before `gh` is run.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::RemoteError;

/// The prefix of a codespace's alias.
pub const CODESPACE_PREFIX: &str = "codespace:";

/// Longest codespace name accepted. GitHub's are well under this (`literate-space-guide-5g4x7q9w6w2v4xx`).
const MAX_NAME: usize = 100;

/// Whether `name` looks like a codespace name: letters, digits and `-`, not starting with `-`.
pub fn valid_codespace_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// The alias a codespace is connected under.
pub fn codespace_alias(name: &str) -> String {
    format!("{CODESPACE_PREFIX}{name}")
}

/// The codespace an alias names, or `None` when it is not a codespace's alias.
pub fn codespace_name(alias: &str) -> Option<&str> {
    alias
        .strip_prefix(CODESPACE_PREFIX)
        .filter(|n| valid_codespace_name(n))
}

/// Runs the GitHub CLI.
#[async_trait::async_trait]
pub trait Gh: Send + Sync + 'static {
    /// Runs `gh` with `args` and returns what it printed. Fails with a message for people when `gh` is not
    /// installed, not signed in, or exits non-zero.
    async fn run(&self, args: &[String]) -> Result<String, RemoteError>;
}

/// The `gh` on this machine.
#[derive(Debug, Clone)]
pub struct SystemGh {
    /// The program to run; `None` finds `gh` on the `PATH`.
    pub program: Option<PathBuf>,
    /// How long one command may take.
    pub timeout: Duration,
}

impl Default for SystemGh {
    fn default() -> Self {
        SystemGh {
            program: None,
            timeout: Duration::from_secs(60),
        }
    }
}

/// What to say when `gh` is not on this machine.
pub(crate) const GH_MISSING: &str = "The GitHub CLI (gh) is not installed on this machine. Install it from cli.github.com, run `gh auth login`, then try again.";

/// The `gh` program: the given one, else the one on the `PATH`.
pub(crate) fn gh_program(program: Option<&PathBuf>) -> Result<PathBuf, RemoteError> {
    match program {
        Some(p) => Ok(p.clone()),
        // On Windows this finds `gh.exe`.
        None => which::which("gh").map_err(|_| RemoteError::Ssh(GH_MISSING.into())),
    }
}

/// Longest `gh` message shown to people.
const MESSAGE_CHARS: usize = 400;

/// Turns what `gh` (and the `ssh` it runs) printed on stderr into one line for people, with what to do for the
/// failures that need you: no sign-in, no `codespace` scope, no SSH server in the codespace.
pub(crate) fn explain_gh(what: &str, stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("Warning: Permanently added")
                && !l.starts_with("nohup:")
        })
        .collect();
    let all = lines.join(" ");
    if all.contains("gh auth refresh") || all.contains("\"codespace\" scope") {
        return "The GitHub CLI is signed in without access to codespaces. Run `gh auth refresh -h github.com -s codespace` in a terminal, then try again.".into();
    }
    if all.contains("gh auth login") || all.contains("not logged in") {
        return "The GitHub CLI is not signed in. Run `gh auth login` in a terminal, then try again."
            .into();
    }
    if all.contains("SSH server") {
        return format!(
            "{what} has no SSH server. Add the feature \"ghcr.io/devcontainers/features/sshd:1\" to its devcontainer.json and rebuild it, then connect again."
        );
    }
    if all.contains("Permission denied") {
        return format!(
            "{} gh signs in to codespaces with ~/.ssh/codespaces.auto: run `gh codespace ssh` once in a terminal to set it up.",
            lines.last().copied().unwrap_or("Permission denied.")
        );
    }
    let text = match lines.last() {
        Some(last) => last
            .strip_prefix("error:")
            .unwrap_or(last)
            .trim()
            .to_string(),
        None => format!("gh failed for {what}"),
    };
    match text.char_indices().nth(MESSAGE_CHARS) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text,
    }
}

#[async_trait::async_trait]
impl Gh for SystemGh {
    async fn run(&self, args: &[String]) -> Result<String, RemoteError> {
        let program = gh_program(self.program.as_ref())?;
        let mut cmd = Command::new(program);
        cmd.args(args)
            // There is no terminal to answer a prompt, and the output is read, not shown.
            .env("GH_PROMPT_DISABLED", "1")
            .env("NO_COLOR", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            // No console window flashing up for each gh run.
            cmd.creation_flags(0x0800_0000);
        }
        let out = tokio::time::timeout(self.timeout, cmd.output())
            .await
            .map_err(|_| RemoteError::Ssh("gh did not answer in time.".into()))?
            .map_err(|e| RemoteError::Ssh(format!("Could not run gh: {e}")))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(RemoteError::Ssh(explain_gh(
                "the codespace",
                &String::from_utf8_lossy(&out.stderr),
            )))
        }
    }
}

/// One of your codespaces (`Codespace` in `@astra/client`; optional values are explicit `null`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodespaceEntry {
    /// GitHub's name for it, what `gh codespace ssh -c` takes.
    pub name: String,
    /// The name it shows on GitHub; the name when it has none.
    pub display_name: String,
    /// `owner/repo`.
    pub repository: String,
    /// The branch it has checked out.
    pub branch: Option<String>,
    /// GitHub's state: `Available` (running), `Shutdown` (stopped), `Starting`, `ShuttingDown`, …
    pub state: String,
    /// The machine type, e.g. `basicLinux32gb`.
    pub machine: Option<String>,
    /// What it is connected under (`codespace:<name>`).
    pub alias: String,
    /// The runner node id it gets in this workspace.
    pub node_id: String,
}

/// The fields `gh codespace list --json` is asked for.
const LIST_FIELDS: &str = "name,displayName,repository,state,gitStatus,machineName";

/// How many codespaces are listed (GitHub allows far fewer per person by default).
const LIST_LIMIT: &str = "200";

/// The arguments that list your codespaces as JSON.
pub(crate) fn list_args() -> Vec<String> {
    [
        "codespace",
        "list",
        "--json",
        LIST_FIELDS,
        "--limit",
        LIST_LIMIT,
    ]
    .map(String::from)
    .to_vec()
}

/// The arguments that stop a codespace.
pub(crate) fn stop_args(name: &str) -> Vec<String> {
    ["codespace", "stop", "-c", name].map(String::from).to_vec()
}

/// The arguments that read a codespace's state.
pub(crate) fn state_args(name: &str) -> Vec<String> {
    ["codespace", "view", "-c", name, "--json", "state"]
        .map(String::from)
        .to_vec()
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Parses `gh codespace list --json`, skipping entries without a valid name. `repository` is `owner/repo`; an
/// object (as the REST API gives it) is read too.
pub(crate) fn parse_list(
    json: &str,
    node_id: impl Fn(&str) -> String,
) -> Result<Vec<CodespaceEntry>, RemoteError> {
    let all: Vec<Value> = serde_json::from_str(json.trim()).map_err(|e| {
        RemoteError::Ssh(format!(
            "gh listed codespaces in a way Astra cannot read: {e}"
        ))
    })?;
    let mut out: Vec<CodespaceEntry> = all
        .iter()
        .filter_map(|v| {
            let name = text(v, "name").filter(|n| valid_codespace_name(n))?;
            let repository = match v.get("repository") {
                Some(Value::String(s)) => s.trim().to_string(),
                Some(r @ Value::Object(_)) => text(r, "full_name")
                    .or_else(|| text(r, "nameWithOwner"))
                    .unwrap_or_default(),
                _ => String::new(),
            };
            let branch = v.get("gitStatus").and_then(|g| text(g, "ref"));
            let alias = codespace_alias(&name);
            Some(CodespaceEntry {
                display_name: text(v, "displayName").unwrap_or_else(|| name.clone()),
                repository,
                branch,
                state: text(v, "state").unwrap_or_else(|| "Unknown".into()),
                machine: text(v, "machineName"),
                node_id: node_id(&alias),
                alias,
                name,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        a.repository
            .cmp(&b.repository)
            .then_with(|| a.display_name.cmp(&b.display_name))
    });
    Ok(out)
}

/// Parses `gh codespace view --json state`.
pub(crate) fn parse_state(json: &str) -> Option<String> {
    let v: Value = serde_json::from_str(json.trim()).ok()?;
    text(&v, "state")
}

/// Whether a codespace in `state` is stopped or stopping: connecting would start it again (and bill it).
pub(crate) fn asleep(state: &str) -> bool {
    matches!(state, "Shutdown" | "ShuttingDown" | "Archived")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_aliases() {
        assert!(valid_codespace_name("literate-space-guide-5g4x7q9w6w2v4xx"));
        for bad in [
            "",
            "-c",
            "a b",
            "a;b",
            "$(x)",
            "a/b",
            "a:b",
            &"a".repeat(101),
        ] {
            assert!(!valid_codespace_name(bad), "{bad:?}");
        }
        let alias = codespace_alias("fuzzy-train-1234");
        assert_eq!(alias, "codespace:fuzzy-train-1234");
        assert_eq!(codespace_name(&alias), Some("fuzzy-train-1234"));
        assert_eq!(codespace_name("codespace:-oProxyCommand=x"), None);
        assert_eq!(codespace_name("build-box"), None);
        // Never a destination you could add by hand, so it cannot collide with one.
        assert!(!crate::valid_destination(&alias));
    }

    #[test]
    fn lists_codespaces_from_gh() {
        let json = r#"[
          {"name":"zany-fish-99","displayName":"","repository":"me/zeta","state":"Shutdown",
           "gitStatus":{"ref":"main","hasUncommittedChanges":false},"machineName":"basicLinux32gb"},
          {"name":"fuzzy-train-1234","displayName":"fuzzy train","repository":"me/astra","state":"Available",
           "gitStatus":{"ref":"feature/x"},"machineName":"standardLinux32gb"},
          {"name":"bad name","repository":"me/x","state":"Available"},
          {"name":"obj-repo-1","repository":{"full_name":"org/api"},"state":"Starting","gitStatus":null}
        ]"#;
        let list = parse_list(json, |a| format!("n-{a}")).expect("parse");
        assert_eq!(
            list.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            ["fuzzy-train-1234", "zany-fish-99", "obj-repo-1"]
        );
        assert_eq!(list[0].display_name, "fuzzy train");
        assert_eq!(list[0].branch.as_deref(), Some("feature/x"));
        assert_eq!(list[0].alias, "codespace:fuzzy-train-1234");
        assert_eq!(list[0].node_id, "n-codespace:fuzzy-train-1234");
        assert_eq!(list[1].display_name, "zany-fish-99");
        assert_eq!(list[2].repository, "org/api");
        assert_eq!(list[2].branch, None);
        assert_eq!(list[2].machine, None);
        assert!(parse_list("not json", |a| a.into()).is_err());
        assert!(parse_list("[]", |a| a.into()).expect("empty").is_empty());
    }

    #[test]
    fn entries_serialize_like_the_client() {
        let json = r#"[{"name":"cs-1","repository":"me/a","state":"Available"}]"#;
        let list = parse_list(json, |_| "n-ssh-1".into()).expect("parse");
        assert_eq!(
            serde_json::to_value(&list[0]).expect("json"),
            serde_json::json!({
                "name": "cs-1", "displayName": "cs-1", "repository": "me/a", "branch": null,
                "state": "Available", "machine": null, "alias": "codespace:cs-1", "nodeId": "n-ssh-1"
            })
        );
    }

    #[test]
    fn reads_the_state_and_knows_when_it_is_asleep() {
        assert_eq!(
            parse_state(r#"{"state":"Shutdown"}"#).as_deref(),
            Some("Shutdown")
        );
        assert_eq!(parse_state("nope"), None);
        assert!(asleep("Shutdown") && asleep("ShuttingDown"));
        assert!(!asleep("Available") && !asleep("Starting"));
    }

    #[test]
    fn arguments_keep_the_name_as_one_value() {
        assert_eq!(stop_args("cs-1"), ["codespace", "stop", "-c", "cs-1"]);
        assert_eq!(
            state_args("cs-1"),
            ["codespace", "view", "-c", "cs-1", "--json", "state"]
        );
        assert!(list_args().contains(&"--json".to_string()));
    }

    #[test]
    fn explains_what_needs_you() {
        assert!(
            explain_gh(
                "cs",
                "error getting codespaces: HTTP 403\nThis API operation needs the \"codespace\" scope. To request it, run:  gh auth refresh -h github.com -s codespace\n"
            )
            .contains("gh auth refresh -h github.com -s codespace")
        );
        assert!(
            explain_gh(
                "cs",
                "To get started with GitHub CLI, please run:  gh auth login\n"
            )
            .contains("gh auth login")
        );
        assert!(
            explain_gh("codespace:cs", "error getting ssh server details: failed to start SSH server: Please check if an SSH server is installed in the container.\n")
                .contains("devcontainers/features/sshd")
        );
        assert_eq!(
            explain_gh("cs", "Starting codespace\nerror: codespace not found\n"),
            "codespace not found"
        );
        assert_eq!(explain_gh("cs", ""), "gh failed for cs");
    }
}
