//! Running a case file from disk: what the `astra-thermal` command, the MCP server and the built-in agent's
//! `simulate` tool all do.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::case::Case;
use crate::lighten::Lightener;
use crate::sim::Sim;

/// Largest case file read, in bytes.
pub const MAX_CASE_BYTES: u64 = 2 * 1024 * 1024;

/// What a run produced.
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    /// The full result, as pretty JSON (written next to the case as `*.result.json`).
    pub result: String,
    /// A short version of the result for a tool reply.
    pub summary: Value,
    /// The lightened case, when lightening removed anything (written as `*.light.thermal.json`).
    pub lightened: Option<String>,
}

/// Simulate a case, and lighten it when `lighten` is set.
pub fn run(case_json: &str, lighten: bool) -> Result<Outcome, String> {
    let case = Case::from_json(case_json)?;
    let mut sim = Sim::new(&case)?;
    if !lighten {
        sim.run();
        let metrics = sim.metrics();
        let result = json!({"case": case.name, "metrics": metrics});
        return Ok(Outcome {
            result: pretty(&result),
            summary: result,
            lightened: None,
        });
    }
    let report = Lightener::start(&sim)?.finish(&mut sim);
    let lightened = (report.iterations > 0).then(|| {
        let mut out = sim.case();
        if !out.name.is_empty() {
            out.name = format!("{} (lightened)", out.name);
        }
        out.to_json()
    });
    let mut summary = json!({"case": case.name, "lighten": report});
    let result = pretty(&summary);
    // The step-by-step history stays in the result file; a reply only needs the outcome.
    if let Some(l) = summary.get_mut("lighten").and_then(Value::as_object_mut) {
        l.remove("history");
    }
    Ok(Outcome {
        result,
        summary,
        lightened,
    })
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

/// `name.thermal.json` → `name` + `suffix`; other names just gain the suffix.
pub fn sibling(case_path: &str, suffix: &str) -> String {
    let stem = case_path
        .strip_suffix(".thermal.json")
        .or_else(|| case_path.strip_suffix(".json"))
        .unwrap_or(case_path);
    format!("{stem}{suffix}")
}

/// Run the case file at `path` and write its result files beside it. `resolve` turns a path the caller
/// was given into a real one, and is where a caller confines access to a directory. Returns the summary
/// with the paths written.
pub fn run_file(
    path: &str,
    lighten: bool,
    resolve: &dyn Fn(&str) -> Result<PathBuf, String>,
) -> Result<Value, String> {
    let case_file = resolve(path)?;
    let size = std::fs::metadata(&case_file)
        .map_err(|e| format!("{path}: {e}"))?
        .len();
    if size > MAX_CASE_BYTES {
        return Err(format!("{path}: too large to be a case file"));
    }
    let text = std::fs::read_to_string(&case_file).map_err(|e| format!("{path}: {e}"))?;
    let outcome = run(&text, lighten)?;
    let mut summary = outcome.summary;

    let result_path = sibling(path, ".result.json");
    std::fs::write(resolve(&result_path)?, outcome.result)
        .map_err(|e| format!("{result_path}: {e}"))?;
    summary["resultFile"] = json!(result_path);
    if let Some(lightened) = outcome.lightened {
        let light_path = sibling(path, ".light.thermal.json");
        std::fs::write(resolve(&light_path)?, lightened)
            .map_err(|e| format!("{light_path}: {e}"))?;
        summary["lightenedCase"] = json!(light_path);
    }
    Ok(summary)
}

/// A resolver that keeps every path inside `root`, following symlinks. `root` must be canonical.
pub fn confined_to(root: &Path) -> impl Fn(&str) -> Result<PathBuf, String> + '_ {
    move |path: &str| {
        let escapes = || format!("path is outside the working directory: {path}");
        let p = Path::new(path);
        let joined = if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        };
        let mut normal = PathBuf::new();
        for part in joined.components() {
            match part {
                std::path::Component::ParentDir => {
                    if !normal.pop() {
                        return Err(escapes());
                    }
                }
                std::path::Component::CurDir => {}
                other => normal.push(other),
            }
        }
        // Check the real location of the deepest part that exists, so a symlink cannot lead outside. A
        // symlink to nothing counts as existing: writing through it would create its target.
        let mut existing = normal.as_path();
        while existing.symlink_metadata().is_err() {
            existing = existing.parent().ok_or_else(escapes)?;
        }
        let real = existing.canonicalize().map_err(|_| escapes())?;
        if !normal.starts_with(root) || !real.starts_with(root) {
            return Err(escapes());
        }
        Ok(normal)
    }
}

/// A starter case: a small finned aluminium heat sink on a heated base, in a duct of air.
pub fn example_case() -> Case {
    let (nx, ny) = (128usize, 48usize);
    let mut rows = vec![vec!['.'; nx]; ny];
    // Base plate along the bottom with the heat source inside it.
    for row in rows.iter_mut().skip(ny - 4) {
        for cell in row.iter_mut().take(92).skip(36) {
            *cell = 'B';
        }
    }
    for row in rows.iter_mut().skip(ny - 2) {
        for cell in row.iter_mut().take(80).skip(48) {
            *cell = 'H';
        }
    }
    // Seven fins standing on the base.
    for fin in 0..7 {
        let x = 38 + fin * 8;
        for row in rows.iter_mut().take(ny - 4).skip(ny - 30) {
            for cell in row.iter_mut().skip(x).take(4) {
                *cell = '#';
            }
        }
    }
    let text = json!({
        "version": 1,
        "name": "Finned heat sink in a duct",
        "grid": {"nx": nx, "ny": ny, "cellSize": 0.00025},
        "fluid": "air",
        "solid": "aluminium",
        "inlet": {"velocity": 0.3, "temperature": 25.0},
        "heat": {"power": 20.0},
        "cells": rows.iter().map(|r| r.iter().collect::<String>()).collect::<Vec<_>>(),
        "lighten": {"maxTemperature": 70.0}
    });
    serde_json::from_value(text).expect("the example case is valid")
}
