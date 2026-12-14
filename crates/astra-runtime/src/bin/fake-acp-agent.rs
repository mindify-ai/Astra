//! A tiny ACP agent for tests. It speaks just enough of the Agent Client Protocol to: send a plan update,
//! write a file in the worktree through the client, ask permission to run a command, run it through a client
//! terminal when allowed, and finish the turn.
//!
//! Env: `FAKE_ACP_FILE` (default `hello.txt`), `FAKE_ACP_CONTENT` (default `hello from the fake agent\n`).
//! Args: `--dump-session <path>` writes the `session/new` request's params there as JSON; `--mcp-http` says the
//! agent takes MCP servers over HTTP. With `acp` as its first argument (how the Astra agent starts OpenCode) it
//! first writes what it was started with to `$XDG_STATE_HOME/fake-acp-agent.json`: its arguments, OpenCode's
//! config from the environment, and the environment variables that setup is about. The `session/new` params
//! then go to `fake-acp-session.json` beside it.

use std::io::{BufRead, Write};

use serde_json::{Value, json};

struct Io {
    lines: std::io::Lines<std::io::StdinLock<'static>>,
    next_id: u64,
}

impl Io {
    fn send(&self, v: Value) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{v}");
        let _ = out.flush();
    }

    fn notify(&self, session: &str, update: Value) {
        self.send(json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":update}}));
    }

    /// Send a request and wait for its response (exits if the client cancels or closes stdin).
    fn request(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}));
        loop {
            let Some(Ok(line)) = self.lines.next() else {
                std::process::exit(0)
            };
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if msg["method"] == "session/cancel" {
                std::process::exit(0);
            }
            if msg["id"].as_u64() == Some(id) && msg.get("method").is_none() {
                return match msg.get("error") {
                    Some(e) => Err(e.clone()),
                    None => Ok(msg["result"].clone()),
                };
            }
        }
    }
}

/// The environment variables the Astra agent's setup is about (`null` in the dump when unset).
const DUMPED_ENV: [&str; 5] = [
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_DISABLE_AUTOUPDATE",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "ASTRA_TOKEN",
];

fn dump_start(args: &[String]) {
    let Ok(state) = std::env::var("XDG_STATE_HOME") else {
        return;
    };
    let config = std::env::var("OPENCODE_CONFIG_CONTENT").ok();
    let env: serde_json::Map<String, Value> = DUMPED_ENV
        .iter()
        .map(|name| (name.to_string(), json!(std::env::var(name).ok())))
        .collect();
    let dump = json!({
        "args": args,
        "config": config.and_then(|c| serde_json::from_str::<Value>(&c).ok()),
        "env": env,
    });
    let _ = std::fs::write(
        std::path::Path::new(&state).join("fake-acp-agent.json"),
        dump.to_string(),
    );
}

fn main() {
    let stdin: &'static std::io::Stdin = Box::leak(Box::new(std::io::stdin()));
    let mut io = Io {
        lines: stdin.lock().lines(),
        next_id: 100,
    };
    let file = std::env::var("FAKE_ACP_FILE").unwrap_or_else(|_| "hello.txt".into());
    let content =
        std::env::var("FAKE_ACP_CONTENT").unwrap_or_else(|_| "hello from the fake agent\n".into());
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dump_session = args
        .iter()
        .position(|a| a == "--dump-session")
        .and_then(|i| args.get(i + 1))
        .cloned();
    let mcp_http = args.iter().any(|a| a == "--mcp-http");
    let dump_session = if args.first().is_some_and(|a| a == "acp") {
        dump_start(&args);
        dump_session.or_else(|| {
            let state = std::env::var("XDG_STATE_HOME").ok()?;
            let path = std::path::Path::new(&state).join("fake-acp-session.json");
            Some(path.to_string_lossy().into_owned())
        })
    } else {
        dump_session
    };
    let mut cwd = String::new();
    let mut turns = 0;
    while let Some(Ok(line)) = io.lines.next() {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let id = msg["id"].clone();
        match msg["method"].as_str().unwrap_or_default() {
            "initialize" => io.send(json!({"jsonrpc":"2.0","id":id,"result":{
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": false, "promptCapabilities": {},
                    "mcpCapabilities": {"http": mcp_http, "sse": false}},
                "authMethods": []
            }})),
            "session/new" => {
                cwd = msg["params"]["cwd"].as_str().unwrap_or(".").to_string();
                if let Some(path) = &dump_session {
                    let _ = std::fs::write(path, msg["params"].to_string());
                }
                io.send(json!({"jsonrpc":"2.0","id":id,"result":{"sessionId":"fake-1"}}));
            }
            "session/prompt" => {
                turns += 1;
                let s = "fake-1";
                let text = msg["params"]["prompt"][0]["text"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                if turns > 1 {
                    io.notify(s, json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":format!("Got: {text}")}}));
                    io.send(json!({"jsonrpc":"2.0","id":id,"result":{"stopReason":"end_turn"}}));
                    continue;
                }
                io.notify(s, json!({"sessionUpdate":"plan","entries":[
                    {"content":"Read the code","priority":"high","status":"completed"},
                    {"content":format!("Write {file}"),"priority":"high","status":"in_progress"},
                    {"content":"Run a check","priority":"medium","status":"pending"}
                ]}));
                io.notify(s, json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Working on it. "}}));
                let path = format!("{cwd}/{file}");
                io.notify(s, json!({"sessionUpdate":"tool_call","toolCallId":"t1","title":format!("Write {file}"),
                    "kind":"edit","status":"pending","locations":[{"path":path}]}));
                if let Err(e) = io.request(
                    "fs/write_text_file",
                    json!({"sessionId":s,"path":path,"content":content}),
                ) {
                    io.send(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":format!("write failed: {e}")}}));
                    continue;
                }
                // An escape attempt must be refused by the client.
                let escaped = io.request(
                    "fs/write_text_file",
                    json!({"sessionId":s,"path":format!("{cwd}/../escape.txt"),"content":"x"}),
                );
                if escaped.is_ok() {
                    io.notify(s, json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ESCAPED "}}));
                }
                let cmd = "echo checked > check.txt";
                let perm = io.request("session/request_permission", json!({"sessionId":s,
                    "toolCall":{"toolCallId":"t2","title":format!("Run `{cmd}`"),"kind":"execute","status":"pending","rawInput":{"command":cmd}},
                    "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}));
                let allowed = matches!(&perm, Ok(r) if r["outcome"]["outcome"] == "selected" && r["outcome"]["optionId"] == "allow");
                if allowed {
                    let term = io.request(
                        "terminal/create",
                        json!({"sessionId":s,"command":"sh","args":["-c",cmd],"cwd":cwd}),
                    );
                    match term {
                        Ok(t) => {
                            let tid = t["terminalId"].clone();
                            let _ = io.request("terminal/wait_for_exit", json!({"sessionId":s,"terminalId":tid}));
                            let _ = io.request("terminal/output", json!({"sessionId":s,"terminalId":tid}));
                            let _ = io.request("terminal/release", json!({"sessionId":s,"terminalId":tid}));
                            io.notify(s, json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Check passed."}}));
                        }
                        Err(_) => io.notify(s, json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Terminal refused."}})),
                    }
                } else {
                    io.notify(s, json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Command was denied."}}));
                }
                io.send(json!({"jsonrpc":"2.0","id":id,"result":{"stopReason":"end_turn"}}));
            }
            "session/cancel" => std::process::exit(0),
            _ => {
                if !id.is_null() {
                    io.send(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"method not found"}}));
                }
            }
        }
    }
}
