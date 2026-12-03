//! `astra-sim`: run fluid and heat cases from a terminal, or serve them to coding agents over MCP.

use std::path::PathBuf;
use std::process::ExitCode;

use astra_sim::{mcp, tool};

const USAGE: &str = "astra-sim: a small 2D fluid and heat solver for lightweight thermal design

Usage:
  astra-sim run <case.sim.json>       Simulate; prints the results and writes <case>.result.json
  astra-sim lighten <case.sim.json>   Remove material under the case's temperature limit; also writes
                                      <case>.light.sim.json
  astra-sim example                   Print a starter case file
  astra-sim mcp [--root <dir>]        Serve the simulate and lighten tools over MCP (stdio), confined
                                      to <dir> (default: the current directory)";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let outcome = match args.as_slice() {
        ["run", path] => run_file(path, false),
        ["lighten", path] => run_file(path, true),
        ["example"] => {
            println!("{}", tool::example_case().to_json());
            Ok(())
        }
        ["mcp"] => serve("."),
        ["mcp", "--root", root] => serve(root),
        ["-h" | "--help" | "help"] => {
            println!("{USAGE}");
            Ok(())
        }
        ["-V" | "--version"] => {
            println!("astra-sim {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => Err(USAGE.to_string()),
    };
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

fn run_file(path: &str, lighten: bool) -> Result<(), String> {
    let summary = tool::run_file(path, lighten, &|p| Ok(PathBuf::from(p)))?;
    println!(
        "{}",
        serde_json::to_string_pretty(&summary).unwrap_or_default()
    );
    Ok(())
}

fn serve(root: &str) -> Result<(), String> {
    let root = PathBuf::from(root)
        .canonicalize()
        .map_err(|e| format!("{root}: {e}"))?;
    mcp::serve(&root, std::io::stdin().lock(), std::io::stdout().lock()).map_err(|e| e.to_string())
}
