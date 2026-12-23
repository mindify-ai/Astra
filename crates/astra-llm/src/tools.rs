//! Workspace tools of the built-in agent, confined to one worktree root.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

use crate::types::ToolSpec;

/// Maximum bytes returned by `read_file`.
pub const MAX_READ: usize = 256 * 1024;
/// Maximum bytes of command output returned.
pub const MAX_OUTPUT: usize = 64 * 1024;

/// A directory the agent may touch. Every path is resolved inside it.
#[derive(Debug, Clone)]
pub struct Workspace {
    root: PathBuf,
}

impl Workspace {
    /// A workspace rooted at `root` (must exist).
    pub fn new(root: impl AsRef<Path>) -> std::io::Result<Self> {
        Ok(Workspace {
            root: root.as_ref().canonicalize()?,
        })
    }

    /// The canonical root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve `path` (relative to the root, or absolute inside it). Rejects anything escaping the root,
    /// including through symlinks.
    pub fn resolve(&self, path: &str) -> Result<PathBuf, String> {
        let p = Path::new(path);
        let joined = if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.root.join(p)
        };
        let mut normal = PathBuf::new();
        for c in joined.components() {
            match c {
                Component::ParentDir => {
                    if !normal.pop() {
                        return Err(format!("path escapes the workspace: {path}"));
                    }
                }
                Component::CurDir => {}
                other => normal.push(other),
            }
        }
        if !normal.starts_with(&self.root) {
            return Err(format!("path escapes the workspace: {path}"));
        }
        // Follow symlinks of the deepest existing ancestor. A symlink to nothing counts as existing:
        // writing through it would create its target, wherever that is.
        let mut existing = normal.as_path();
        while existing.symlink_metadata().is_err() {
            existing = match existing.parent() {
                Some(p) => p,
                None => break,
            };
        }
        let real = existing
            .canonicalize()
            .map_err(|e| format!("{path}: {e}"))?;
        if !real.starts_with(&self.root) {
            return Err(format!("path escapes the workspace: {path}"));
        }
        Ok(normal)
    }

    /// Path relative to the root, for display.
    pub fn display(&self, p: &Path) -> String {
        p.strip_prefix(&self.root)
            .unwrap_or(p)
            .to_string_lossy()
            .into_owned()
    }
}

/// Asked before `run_command` executes.
#[async_trait::async_trait]
pub trait CommandApprover: Send + Sync {
    /// Return true to run `command` in `cwd`.
    async fn approve(&self, command: &str, cwd: &Path) -> bool;

    /// Return true to let the agent do `what` on the linked computer (see [`crate::computer`]): something no
    /// command line describes, such as a click on a desktop. Refused unless an approver says otherwise.
    async fn approve_action(&self, _what: &str) -> bool {
        false
    }

    /// False while the session is read-only (an agent kept to planning or chat): every tool that writes to the
    /// workspace refuses. Asked at each call, so it can change during a session.
    fn may_write(&self) -> bool {
        true
    }
}

/// Tools that change the workspace (`run_command` is gated by `CommandApprover::approve` instead).
const WRITING_TOOLS: [&str; 4] = ["write_file", "edit_file", "simulate", "simulate_thermal"];

/// What a writing tool answers in a read-only session.
pub const READ_ONLY_REFUSAL: &str = "refused: this session is read-only (plan or chat only), so nothing in the workspace may change";

/// Approves everything (tests).
pub struct AllowAllCommands;

#[async_trait::async_trait]
impl CommandApprover for AllowAllCommands {
    async fn approve(&self, _command: &str, _cwd: &Path) -> bool {
        true
    }
    async fn approve_action(&self, _what: &str) -> bool {
        true
    }
}

/// Denies everything.
pub struct DenyAllCommands;

#[async_trait::async_trait]
impl CommandApprover for DenyAllCommands {
    async fn approve(&self, _command: &str, _cwd: &Path) -> bool {
        false
    }
}

/// Result of a tool call.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutcome {
    pub content: String,
    pub is_error: bool,
    /// Activity line `(verb, target)` for the thread.
    pub log: Option<(String, String)>,
    /// A screenshot that goes with the result.
    pub image: Option<crate::types::Image>,
}

impl ToolOutcome {
    pub(crate) fn ok(content: impl Into<String>, verb: &str, target: impl Into<String>) -> Self {
        ToolOutcome {
            content: content.into(),
            is_error: false,
            log: Some((verb.into(), target.into())),
            image: None,
        }
    }
    pub(crate) fn err(content: impl Into<String>) -> Self {
        ToolOutcome {
            content: content.into(),
            is_error: true,
            log: None,
            image: None,
        }
    }
}

/// The tool set.
#[derive(Clone)]
pub struct Toolset {
    pub workspace: Workspace,
    pub approver: Arc<dyn CommandApprover>,
    pub command_timeout: Duration,
    /// The computer this session may see and operate, when its runner node is linked to one.
    pub computer: Option<Arc<crate::computer::Computer>>,
}

fn schema(props: Value, required: &[&str]) -> Value {
    json!({"type": "object", "properties": props, "required": required, "additionalProperties": false})
}

impl Toolset {
    /// Tools over `workspace`, asking `approver` before commands.
    pub fn new(workspace: Workspace, approver: Arc<dyn CommandApprover>) -> Self {
        Toolset {
            workspace,
            approver,
            command_timeout: Duration::from_secs(300),
            computer: None,
        }
    }

    /// The same tools, plus `computer` on `computer`.
    pub fn with_computer(mut self, computer: Arc<crate::computer::Computer>) -> Self {
        self.computer = Some(computer);
        self
    }

    /// Tool definitions, in a fixed order (stable for prompt caching). `computer` comes last, and only in a
    /// session that has one: without it the tool costs no tokens.
    pub fn specs(&self) -> Vec<ToolSpec> {
        let mut specs = Self::workspace_specs();
        if self.computer.is_some() {
            specs.push(crate::computer::spec());
        }
        specs
    }

    fn workspace_specs() -> Vec<ToolSpec> {
        let s = |t: &str| json!({"type": "string", "description": t});
        vec![
            ToolSpec {
                name: "read_file".into(),
                description: "Read a UTF-8 text file in the workspace.".into(),
                input_schema: schema(json!({"path": s("Path relative to the workspace root.")}), &["path"]),
            },
            ToolSpec {
                name: "write_file".into(),
                description: "Create or overwrite a file in the workspace with the given content.".into(),
                input_schema: schema(
                    json!({"path": s("Path relative to the workspace root."), "content": s("Full file content.")}),
                    &["path", "content"],
                ),
            },
            ToolSpec {
                name: "edit_file".into(),
                description: "Replace one exact occurrence of old_string with new_string in a file.".into(),
                input_schema: schema(
                    json!({
                        "path": s("Path relative to the workspace root."),
                        "old_string": s("Exact text to replace; must occur exactly once."),
                        "new_string": s("Replacement text.")
                    }),
                    &["path", "old_string", "new_string"],
                ),
            },
            ToolSpec {
                name: "list_dir".into(),
                description: "List the entries of a directory in the workspace.".into(),
                input_schema: schema(json!({"path": s("Directory relative to the workspace root; default '.'.")}), &[]),
            },
            ToolSpec {
                name: "search".into(),
                description: "Search files under a directory for a regular expression; returns path:line: text."
                    .into(),
                input_schema: schema(
                    json!({"pattern": s("Rust regex syntax."), "path": s("Directory to search; default '.'.")}),
                    &["pattern"],
                ),
            },
            ToolSpec {
                name: "run_command".into(),
                description: "Run a shell command in the workspace (may require the user's approval).".into(),
                input_schema: schema(json!({"command": s("Shell command line.")}), &["command"]),
            },
            ToolSpec {
                name: "simulate".into(),
                description: format!(
                    "Run a reaction-network simulation (biochemistry, gene circuits, epidemics, populations) from \
                     a model file in the workspace, write its time series as CSV, and return a summary of each \
                     species. It needs no approval and no installed software.\n{}",
                    astra_biosim::GUIDE
                ),
                input_schema: schema(
                    json!({
                        "model": s("Path of the model file (<name>.sim.json), relative to the workspace root."),
                        "output": s("Where to write the CSV; default <name>.sim.csv beside the model.")
                    }),
                    &["model"],
                ),
            },
            ToolSpec {
                name: "simulate_thermal".into(),
                description: format!(
                    "{} Set lighten to true to also lighten the part: {}",
                    astra_thermal::mcp::SIMULATE_DESCRIPTION,
                    astra_thermal::mcp::LIGHTEN_DESCRIPTION
                ),
                input_schema: schema(
                    json!({
                        "path": s("Path of the case file (*.thermal.json), relative to the workspace root."),
                        "lighten": {"type": "boolean", "description": "Also remove material under the case's temperature limit."}
                    }),
                    &["path"],
                ),
            },
        ]
    }

    /// Execute a validated tool call.
    pub async fn execute(&self, name: &str, input: &Value) -> ToolOutcome {
        let str_arg = |k: &str| input.get(k).and_then(Value::as_str);
        if WRITING_TOOLS.contains(&name) && !self.approver.may_write() {
            return ToolOutcome::err(READ_ONLY_REFUSAL);
        }
        match name {
            "read_file" => {
                let Some(path) = str_arg("path") else {
                    return ToolOutcome::err("missing path");
                };
                match self.workspace.resolve(path) {
                    Err(e) => ToolOutcome::err(e),
                    Ok(p) => match tokio::fs::read(&p).await {
                        Ok(bytes) => {
                            let mut text = String::from_utf8_lossy(&bytes).into_owned();
                            if text.len() > MAX_READ {
                                text.truncate(floor_char(&text, MAX_READ));
                                text.push_str("\n[truncated]");
                            }
                            ToolOutcome::ok(text, "read", self.workspace.display(&p))
                        }
                        Err(e) => ToolOutcome::err(format!("{path}: {e}")),
                    },
                }
            }
            "write_file" => {
                let (Some(path), Some(content)) = (str_arg("path"), str_arg("content")) else {
                    return ToolOutcome::err("missing path or content");
                };
                match self.workspace.resolve(path) {
                    Err(e) => ToolOutcome::err(e),
                    Ok(p) => {
                        if let Some(dir) = p.parent()
                            && let Err(e) = tokio::fs::create_dir_all(dir).await
                        {
                            return ToolOutcome::err(format!("{path}: {e}"));
                        }
                        match tokio::fs::write(&p, content).await {
                            Ok(()) => ToolOutcome::ok(
                                format!("wrote {} bytes", content.len()),
                                "edit",
                                self.workspace.display(&p),
                            ),
                            Err(e) => ToolOutcome::err(format!("{path}: {e}")),
                        }
                    }
                }
            }
            "edit_file" => {
                let (Some(path), Some(old), Some(new)) = (
                    str_arg("path"),
                    str_arg("old_string"),
                    str_arg("new_string"),
                ) else {
                    return ToolOutcome::err("missing path, old_string or new_string");
                };
                let p = match self.workspace.resolve(path) {
                    Ok(p) => p,
                    Err(e) => return ToolOutcome::err(e),
                };
                let text = match tokio::fs::read_to_string(&p).await {
                    Ok(t) => t,
                    Err(e) => return ToolOutcome::err(format!("{path}: {e}")),
                };
                match text.matches(old).count() {
                    0 => ToolOutcome::err(format!("old_string not found in {path}")),
                    1 => match tokio::fs::write(&p, text.replacen(old, new, 1)).await {
                        Ok(()) => ToolOutcome::ok("edited", "edit", self.workspace.display(&p)),
                        Err(e) => ToolOutcome::err(format!("{path}: {e}")),
                    },
                    n => ToolOutcome::err(format!(
                        "old_string occurs {n} times in {path}; make it unique"
                    )),
                }
            }
            "list_dir" => {
                let path = str_arg("path").unwrap_or(".");
                let p = match self.workspace.resolve(path) {
                    Ok(p) => p,
                    Err(e) => return ToolOutcome::err(e),
                };
                let mut rd = match tokio::fs::read_dir(&p).await {
                    Ok(r) => r,
                    Err(e) => return ToolOutcome::err(format!("{path}: {e}")),
                };
                let mut names = Vec::new();
                while let Ok(Some(e)) = rd.next_entry().await {
                    let mut n = e.file_name().to_string_lossy().into_owned();
                    if e.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
                        n.push('/');
                    }
                    names.push(n);
                }
                names.sort();
                ToolOutcome::ok(names.join("\n"), "read", self.workspace.display(&p))
            }
            "search" => {
                let Some(pattern) = str_arg("pattern") else {
                    return ToolOutcome::err("missing pattern");
                };
                let re = match regex::Regex::new(pattern) {
                    Ok(r) => r,
                    Err(e) => return ToolOutcome::err(format!("bad regex: {e}")),
                };
                let path = str_arg("path").unwrap_or(".");
                let p = match self.workspace.resolve(path) {
                    Ok(p) => p,
                    Err(e) => return ToolOutcome::err(e),
                };
                let ws = self.workspace.clone();
                let hits = tokio::task::spawn_blocking(move || search(&ws, &p, &re))
                    .await
                    .unwrap_or_default();
                ToolOutcome::ok(
                    if hits.is_empty() {
                        "no matches".into()
                    } else {
                        hits.join("\n")
                    },
                    "search",
                    pattern,
                )
            }
            "run_command" => {
                let Some(command) = str_arg("command") else {
                    return ToolOutcome::err("missing command");
                };
                let cwd = self.workspace.root().to_path_buf();
                if !self.approver.approve(command, &cwd).await {
                    return ToolOutcome::err("The user denied running this command.");
                }
                let mut cmd = tokio::process::Command::new("sh");
                cmd.arg("-c")
                    .arg(command)
                    .current_dir(&cwd)
                    // The runner's relay session token stays with the runner, never with the agent's commands.
                    .env_remove("ASTRA_TOKEN")
                    .kill_on_drop(true)
                    .stdin(std::process::Stdio::null());
                match tokio::time::timeout(self.command_timeout, cmd.output()).await {
                    Err(_) => ToolOutcome::err(format!(
                        "command timed out after {:?}",
                        self.command_timeout
                    )),
                    Ok(Err(e)) => ToolOutcome::err(format!("failed to start: {e}")),
                    Ok(Ok(out)) => {
                        let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
                        text.push_str(&String::from_utf8_lossy(&out.stderr));
                        if text.len() > MAX_OUTPUT {
                            text.truncate(floor_char(&text, MAX_OUTPUT));
                            text.push_str("\n[truncated]");
                        }
                        let code = out.status.code().unwrap_or(-1);
                        ToolOutcome {
                            content: format!("exit code {code}\n{text}"),
                            is_error: !out.status.success(),
                            log: Some(("run".into(), command.into())),
                            image: None,
                        }
                    }
                }
            }
            "simulate" => {
                let Some(model) = str_arg("model") else {
                    return ToolOutcome::err("missing model");
                };
                let model_path = match self.workspace.resolve(model) {
                    Ok(p) => p,
                    Err(e) => return ToolOutcome::err(e),
                };
                let output = match str_arg("output") {
                    Some(o) => o.to_string(),
                    None => astra_biosim::output_path(&model_path)
                        .to_string_lossy()
                        .into_owned(),
                };
                let output_path = match self.workspace.resolve(&output) {
                    Ok(p) => p,
                    Err(e) => return ToolOutcome::err(e),
                };
                // Pure computation with a step limit, off the async threads.
                let (m, o) = (model_path.clone(), output_path.clone());
                match tokio::task::spawn_blocking(move || astra_biosim::run_file(&m, &o)).await {
                    Ok(Ok(run)) => ToolOutcome::ok(
                        format!(
                            "{}wrote {}",
                            run.summary(),
                            self.workspace.display(&output_path)
                        ),
                        "run",
                        format!("simulate {}", self.workspace.display(&model_path)),
                    ),
                    Ok(Err(e)) => ToolOutcome::err(e.to_string()),
                    Err(e) => ToolOutcome::err(format!("the simulation stopped: {e}")),
                }
            }
            "simulate_thermal" => {
                let Some(path) = str_arg("path") else {
                    return ToolOutcome::err("missing path");
                };
                let lighten = input
                    .get("lighten")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let (ws, case) = (self.workspace.clone(), path.to_string());
                // The solver is CPU-bound and can run for minutes: keep it off the async workers.
                let run = tokio::task::spawn_blocking(move || {
                    astra_thermal::tool::run_file(&case, lighten, &|p| ws.resolve(p))
                });
                match run.await {
                    Ok(Ok(summary)) => ToolOutcome::ok(
                        summary.to_string(),
                        if lighten { "lighten" } else { "simulate" },
                        path,
                    ),
                    Ok(Err(e)) => ToolOutcome::err(e),
                    Err(e) => ToolOutcome::err(format!("the simulation stopped unexpectedly: {e}")),
                }
            }
            "computer" => match &self.computer {
                Some(c) => c.execute(input, self.approver.as_ref()).await,
                None => ToolOutcome::err("no computer is linked to this runner node"),
            },
            other => ToolOutcome::err(format!("unknown tool {other}")),
        }
    }
}

fn floor_char(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn search(ws: &Workspace, dir: &Path, re: &regex::Regex) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let p = e.path();
            let name = e.file_name();
            if name == ".git" || name == "node_modules" || name == "target" {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(p);
            } else if ft.is_file() {
                let Ok(text) = std::fs::read_to_string(&p) else {
                    continue;
                };
                for (i, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        out.push(format!("{}:{}: {}", ws.display(&p), i + 1, line.trim_end()));
                        if out.len() >= 200 {
                            return out;
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads, never writes: what a mission agent kept to planning or chat gets.
    struct ReadOnly;

    #[async_trait::async_trait]
    impl CommandApprover for ReadOnly {
        async fn approve(&self, _command: &str, _cwd: &Path) -> bool {
            false
        }
        fn may_write(&self) -> bool {
            false
        }
    }

    #[tokio::test]
    async fn a_read_only_session_reads_but_changes_nothing() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.txt"), "hello").expect("write");
        let tools = Toolset::new(Workspace::new(dir.path()).expect("ws"), Arc::new(ReadOnly));
        let r = tools.execute("read_file", &json!({"path": "a.txt"})).await;
        assert_eq!(r.content, "hello");
        for (name, input) in [
            ("write_file", json!({"path": "b.txt", "content": "x"})),
            (
                "edit_file",
                json!({"path": "a.txt", "old_string": "hello", "new_string": "bye"}),
            ),
            ("simulate", json!({"model": "m.sim.json"})),
            ("simulate_thermal", json!({"path": "c.thermal.json"})),
        ] {
            let out = tools.execute(name, &input).await;
            assert!(
                out.is_error && out.content == READ_ONLY_REFUSAL,
                "{name}: {out:?}"
            );
        }
        let c = tools
            .execute("run_command", &json!({"command": "touch x"}))
            .await;
        assert!(c.is_error);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).expect("read"),
            "hello"
        );
        assert!(!dir.path().join("b.txt").exists() && !dir.path().join("x").exists());
    }

    #[tokio::test]
    async fn confines_paths_and_edits() {
        let dir = tempfile::tempdir().expect("tmp");
        let ws = Workspace::new(dir.path()).expect("ws");
        assert!(ws.resolve("../x").is_err());
        assert!(ws.resolve("/etc/passwd").is_err());
        assert!(ws.resolve("a/../../x").is_err());
        assert!(ws.resolve("a/b/../c.txt").is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc", dir.path().join("link")).expect("symlink");
            assert!(ws.resolve("link/passwd").is_err());
            // A symlink to a file that does not exist yet must not let a write create it outside.
            let outside = dir.path().with_extension("outside");
            std::os::unix::fs::symlink(&outside, dir.path().join("dangling")).expect("symlink");
            assert!(ws.resolve("dangling").is_err());
        }
        let tools = Toolset::new(ws, Arc::new(DenyAllCommands));
        let w = tools
            .execute(
                "write_file",
                &json!({"path": "src/a.txt", "content": "hello world"}),
            )
            .await;
        assert!(!w.is_error, "{w:?}");
        let e = tools
            .execute(
                "edit_file",
                &json!({"path": "src/a.txt", "old_string": "world", "new_string": "astra"}),
            )
            .await;
        assert!(!e.is_error);
        let r = tools
            .execute("read_file", &json!({"path": "src/a.txt"}))
            .await;
        assert_eq!(r.content, "hello astra");
        let s = tools.execute("search", &json!({"pattern": "ast.a"})).await;
        assert!(s.content.contains("src/a.txt:1: hello astra"), "{s:?}");
        let l = tools.execute("list_dir", &json!({})).await;
        assert!(l.content.contains("src/"));
        let c = tools
            .execute("run_command", &json!({"command": "touch x"}))
            .await;
        assert!(c.is_error && !dir.path().join("x").exists());
        let bad = tools
            .execute("write_file", &json!({"path": "../escape", "content": ""}))
            .await;
        assert!(bad.is_error);
    }

    #[tokio::test]
    async fn simulates_a_model_inside_the_workspace() {
        let dir = tempfile::tempdir().expect("tmp");
        // No approver is asked: a simulation only computes and writes inside the workspace.
        let tools = Toolset::new(
            Workspace::new(dir.path()).expect("ws"),
            Arc::new(DenyAllCommands),
        );
        let model = r#"{"name": "Decay", "duration": 2, "points": 3, "species": {"A": 8, "B": 0},
            "reactions": [{"reactants": {"A": 1}, "products": {"B": 1}, "rate": 0}]}"#;
        let w = tools
            .execute(
                "write_file",
                &json!({"path": "models/decay.sim.json", "content": model}),
            )
            .await;
        assert!(!w.is_error, "{w:?}");
        let r = tools
            .execute("simulate", &json!({"model": "models/decay.sim.json"}))
            .await;
        assert!(!r.is_error, "{r:?}");
        assert!(r.content.starts_with("Decay: ode, 3 points"), "{r:?}");
        assert!(r.content.ends_with("wrote models/decay.sim.csv"), "{r:?}");
        assert_eq!(
            r.log,
            Some(("run".into(), "simulate models/decay.sim.json".into()))
        );
        let csv = tools
            .execute("read_file", &json!({"path": "models/decay.sim.csv"}))
            .await;
        assert_eq!(csv.content, "time,A,B\n0,8,0\n1,8,0\n2,8,0\n");

        let outside = tools
            .execute(
                "simulate",
                &json!({"model": "models/decay.sim.json", "output": "../decay.sim.csv"}),
            )
            .await;
        assert!(
            outside.is_error && outside.content.contains("escapes"),
            "{outside:?}"
        );
        let _ = tools
            .execute(
                "write_file",
                &json!({"path": "bad.sim.json", "content": r#"{"duration": 1, "species": {"A": 1},
                    "reactions": [{"reactants": {"X": 1}, "rate": 1}]}"#}),
            )
            .await;
        let bad = tools
            .execute("simulate", &json!({"model": "bad.sim.json"}))
            .await;
        assert!(
            bad.is_error && bad.content.contains("unknown species X"),
            "{bad:?}"
        );
        assert!(!dir.path().join("bad.sim.csv").exists());
        // Every tool the loop offers has a schema it can validate against.
        assert!(
            Toolset::workspace_specs()
                .iter()
                .any(|t| t.name == "simulate")
        );
    }

    #[tokio::test]
    async fn simulates_a_thermal_case_in_the_workspace() {
        let dir = tempfile::tempdir().expect("tmp");
        let tools = Toolset::new(
            Workspace::new(dir.path()).expect("ws"),
            Arc::new(DenyAllCommands),
        );
        let case = json!({
            "version": 1,
            "name": "Hot block",
            "grid": {"nx": 40, "ny": 16, "cellSize": 0.0005},
            "fluid": "air",
            "solid": "copper",
            "inlet": {"velocity": 0.15, "temperature": 25.0},
            "heat": {"power": 2.0},
            "shapes": [
                {"kind": "heater", "x": 16, "y": 13, "w": 8, "h": 3},
                {"kind": "solid", "x": 19, "y": 6, "w": 2, "h": 7}
            ],
            "lighten": {"maxTemperature": 200.0, "removePerStep": 0.25}
        });
        std::fs::write(dir.path().join("block.thermal.json"), case.to_string()).expect("write");

        let r = tools
            .execute("simulate_thermal", &json!({"path": "block.thermal.json"}))
            .await;
        assert!(!r.is_error, "{r:?}");
        assert_eq!(
            r.log,
            Some(("simulate".into(), "block.thermal.json".into()))
        );
        let summary: Value = serde_json::from_str(&r.content).expect("json");
        assert!(
            summary["metrics"]["maxTemperature"]
                .as_f64()
                .expect("number")
                > 25.0
        );
        assert!(dir.path().join("block.result.json").exists());

        let l = tools
            .execute(
                "simulate_thermal",
                &json!({"path": "block.thermal.json", "lighten": true}),
            )
            .await;
        assert!(!l.is_error, "{l:?}");
        assert_eq!(l.log, Some(("lighten".into(), "block.thermal.json".into())));
        let summary: Value = serde_json::from_str(&l.content).expect("json");
        assert!(summary["lighten"]["massSaved"].as_f64().expect("number") > 0.0);
        assert!(dir.path().join("block.light.thermal.json").exists());

        let missing = tools
            .execute("simulate_thermal", &json!({"path": "nope.thermal.json"}))
            .await;
        assert!(missing.is_error);
        let outside = tools
            .execute("simulate_thermal", &json!({"path": "../x.thermal.json"}))
            .await;
        assert!(outside.is_error && outside.content.contains("escapes"));
        assert!(
            Toolset::workspace_specs()
                .iter()
                .any(|t| t.name == "simulate_thermal")
        );
    }

    #[tokio::test]
    async fn runs_approved_commands() {
        let dir = tempfile::tempdir().expect("tmp");
        let tools = Toolset::new(
            Workspace::new(dir.path()).expect("ws"),
            Arc::new(AllowAllCommands),
        );
        let c = tools
            .execute("run_command", &json!({"command": "echo hi > f && cat f"}))
            .await;
        assert!(!c.is_error, "{c:?}");
        assert!(c.content.contains("hi"));
        assert_eq!(c.log, Some(("run".into(), "echo hi > f && cat f".into())));
    }
}
