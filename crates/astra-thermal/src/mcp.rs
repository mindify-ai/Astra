//! A minimal Model Context Protocol server over stdio, so any MCP-capable coding agent can simulate.
//!
//! It speaks newline-delimited JSON-RPC 2.0 and offers two tools, `simulate` and `lighten`. Every path is
//! kept inside the directory the server was started for (the agent's worktree).

use std::io::{BufRead, Write};
use std::path::Path;

use serde_json::{Value, json};

use crate::tool;

/// Protocol revision answered when the client does not name one.
const PROTOCOL_VERSION: &str = "2025-06-18";

/// The tools, as MCP `tools/list` entries.
pub fn tool_specs() -> Value {
    let path = json!({
        "type": "string",
        "description": "Path of the case file (*.thermal.json), relative to the working directory."
    });
    json!([
        {
            "name": "simulate",
            "description": SIMULATE_DESCRIPTION,
            "inputSchema": {"type": "object", "properties": {"path": path}, "required": ["path"], "additionalProperties": false}
        },
        {
            "name": "lighten",
            "description": LIGHTEN_DESCRIPTION,
            "inputSchema": {"type": "object", "properties": {"path": path}, "required": ["path"], "additionalProperties": false}
        }
    ])
}

/// What `simulate` does, for a model.
pub const SIMULATE_DESCRIPTION: &str = "Run a 2D fluid and heat simulation of a case file (*.thermal.json): air or \
water flows left to right through a duct past a solid part with heater cells. Returns the hottest temperature \
and where it is, pressure drop, pumping power, thermal resistance and mass, and writes the full result next to \
the case as *.result.json. Case format: {\"version\":1,\"name\":\"…\",\"grid\":{\"nx\":128,\"ny\":48,\"cellSize\":0.0005},\
\"fluid\":\"air\"|\"water\",\"solid\":\"aluminium\"|\"copper\"|\"steel\",\"inlet\":{\"velocity\":1.5,\"temperature\":25},\
\"heat\":{\"power\":60},\"shapes\":[{\"kind\":\"heater\"|\"fixed\"|\"solid\"|\"fluid\",\"x\":0,\"y\":0,\"w\":1,\"h\":1}],\
\"cells\":[\"…ny rows of nx characters…\"],\"lighten\":{\"maxTemperature\":85}}. Units are SI: metres, m/s, °C, and \
watts per metre of depth. In cells, '.' is fluid, '#' removable solid, 'B' fixed solid, 'H' heater; shapes are \
rectangles in cells from the top-left corner and are placed before cells. It is a concept-design tool (2D, \
steady heat, no radiation or buoyancy): good for comparing designs, not for sign-off.";

/// What `lighten` does, for a model.
pub const LIGHTEN_DESCRIPTION: &str = "Lighten the part in a case file (*.thermal.json): repeatedly remove the \
removable solid cells ('#') that carry the least heat, re-simulating each time, until the next cut would push \
the hottest temperature over the case's lighten.maxTemperature. Returns before and after metrics and the share \
of mass saved, and writes the lightened geometry as *.light.thermal.json and the step history as *.result.json. \
Fixed ('B') and heater ('H') cells are never removed. Takes from seconds to a few minutes.";

fn reply(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn failure(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn call(root: &Path, params: &Value) -> Value {
    let name = params["name"].as_str().unwrap_or_default();
    let lighten = match name {
        "simulate" => false,
        "lighten" => true,
        other => return tool_result(format!("unknown tool: {other}"), true),
    };
    let Some(path) = params["arguments"]["path"].as_str() else {
        return tool_result("missing path".into(), true);
    };
    match tool::run_file(path, lighten, &tool::confined_to(root)) {
        Ok(summary) => tool_result(summary.to_string(), false),
        Err(e) => tool_result(e, true),
    }
}

fn tool_result(text: String, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": is_error})
}

/// Answer one JSON-RPC message; `None` for notifications.
pub fn handle(root: &Path, message: &Value) -> Option<Value> {
    let id = message.get("id")?;
    let params = &message["params"];
    Some(match message["method"].as_str().unwrap_or_default() {
        "initialize" => reply(
            id,
            json!({
                "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL_VERSION),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "astra-thermal", "version": env!("CARGO_PKG_VERSION")}
            }),
        ),
        "ping" => reply(id, json!({})),
        "tools/list" => reply(id, json!({"tools": tool_specs()})),
        "tools/call" => reply(id, call(root, params)),
        other => failure(id, -32601, &format!("method not found: {other}")),
    })
}

/// Serve requests from `input` until it closes. `root` must be canonical.
pub fn serve(root: &Path, input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(message) => handle(root, &message),
            Err(e) => Some(failure(&Value::Null, -32700, &format!("parse error: {e}"))),
        };
        if let Some(answer) = answer {
            writeln!(output, "{answer}")?;
            output.flush()?;
        }
    }
    Ok(())
}
