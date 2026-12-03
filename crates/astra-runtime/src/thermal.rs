//! Offers the thermal simulation tools (`astra-thermal`) to agents that speak MCP.
//!
//! The built-in agent has `simulate_thermal` as one of its own tools. Other agents (Claude Code, Codex, Gemini
//! CLI, …) get the same solver as an MCP server. No extra program is installed for that: the runner's own
//! executable serves MCP when started as `<exe> thermal-mcp --root <worktree>`. A host program opts in by
//! calling [`serve_mcp_if_asked`] first thing in `main`.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

/// First argument that makes the host executable serve MCP instead of starting normally.
pub const MCP_ARG: &str = "thermal-mcp";

/// Whether this executable answers to [`MCP_ARG`].
static SERVES_MCP: AtomicBool = AtomicBool::new(false);

/// Call first thing in a runner's `main`. When the process was started as `<exe> thermal-mcp --root <dir>`,
/// this serves the thermal simulation tools on stdio until the agent closes the pipe, then returns true: the
/// caller must exit without starting anything else. Otherwise it returns false at once.
pub fn serve_mcp_if_asked() -> bool {
    SERVES_MCP.store(true, Ordering::Relaxed);
    let args: Vec<String> = std::env::args().skip(1).take(3).collect();
    let [arg, flag, root] = args.as_slice() else {
        return false;
    };
    if arg != MCP_ARG || flag != "--root" {
        return false;
    }
    let served = Path::new(root).canonicalize().and_then(|root| {
        astra_thermal::mcp::serve(&root, std::io::stdin().lock(), std::io::stdout().lock())
    });
    if let Err(e) = served {
        eprintln!("astra-thermal: {e}");
    }
    true
}

/// The `mcpServers` list for an ACP session in `worktree`: the thermal simulation server when this executable
/// can serve it, otherwise nothing.
pub fn mcp_servers(worktree: &Path) -> Value {
    if !SERVES_MCP.load(Ordering::Relaxed) {
        return json!([]);
    }
    match std::env::current_exe() {
        Ok(exe) => json!([mcp_server(&exe, worktree)]),
        Err(_) => json!([]),
    }
}

/// One ACP stdio MCP server entry.
fn mcp_server(exe: &Path, worktree: &Path) -> Value {
    json!({
        "name": "astra-thermal",
        "command": exe.to_string_lossy(),
        "args": [MCP_ARG, "--root", worktree.to_string_lossy()],
        "env": []
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_nothing_until_the_host_opts_in() {
        // The test binary is not started with `thermal-mcp`, so opting in must not serve.
        assert_eq!(mcp_servers(Path::new("/work/tree")), json!([]));
        assert!(!serve_mcp_if_asked());
        let servers = mcp_servers(Path::new("/work/tree"));
        assert_eq!(servers[0]["name"], "astra-thermal");
        assert_eq!(
            servers[0]["args"],
            json!(["thermal-mcp", "--root", "/work/tree"])
        );
        assert_eq!(servers[0]["env"], json!([]));
        assert!(
            servers[0]["command"]
                .as_str()
                .is_some_and(|c| !c.is_empty())
        );
    }
}
