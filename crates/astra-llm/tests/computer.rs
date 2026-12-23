//! The `computer` tool against a fake computer controller, and its screenshots on their way to each provider.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use astra_llm::*;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

/// Answers in order; the last answer repeats.
struct Queue(Mutex<VecDeque<(u16, Value)>>);

impl Queue {
    fn of(answers: Vec<(u16, Value)>) -> Self {
        Queue(Mutex::new(answers.into()))
    }
}

impl Respond for Queue {
    fn respond(&self, _req: &Request) -> ResponseTemplate {
        let mut q = self.0.lock().expect("queue");
        let (status, body) = if q.len() > 1 {
            q.pop_front().expect("answer")
        } else {
            q.front().cloned().expect("answer")
        };
        ResponseTemplate::new(status).set_body_json(body)
    }
}

/// Counts what it is asked, and answers `allow`.
struct Asked {
    allow: bool,
    writes: AtomicBool,
    prompts: Mutex<Vec<String>>,
}

impl Asked {
    fn new(allow: bool) -> Arc<Self> {
        Arc::new(Asked {
            allow,
            writes: AtomicBool::new(true),
            prompts: Mutex::new(Vec::new()),
        })
    }
    fn prompts(&self) -> Vec<String> {
        self.prompts.lock().expect("prompts").clone()
    }
}

#[async_trait::async_trait]
impl CommandApprover for Asked {
    async fn approve(&self, _command: &str, _cwd: &Path) -> bool {
        self.allow
    }
    async fn approve_action(&self, what: &str) -> bool {
        self.prompts.lock().expect("prompts").push(what.to_string());
        self.allow
    }
    fn may_write(&self) -> bool {
        self.writes.load(Ordering::SeqCst)
    }
}

fn image(sha: &str) -> Value {
    json!({"disposition": "inline", "base64": "QUJD", "decoded_bytes": 3, "media_type": "image/jpeg", "sha256": sha})
}

fn geometry(w: u32, h: u32) -> Value {
    json!({"image_width_px": w, "image_height_px": h, "display_scale": 1.0})
}

fn screenshot(state: &str, sha: &str, w: u32, h: u32) -> (u16, Value) {
    (
        200,
        json!({"ok": true, "request_id": "req_test", "warnings": [], "data": {"state": {
            "header": {"state_id": state, "lane": "visual"},
            "geometry": geometry(w, h),
            "image": image(sha),
            "capture_backend": "test",
            "cursor": {"composition_confirmed": false, "system_cursor_included": false}
        }}}),
    )
}

fn done(successor: &str) -> (u16, Value) {
    (
        200,
        json!({"ok": true, "request_id": "req_test", "warnings": [], "data": {
            "results": [{"index": 0, "action": "click", "dispatched": true, "execution": {"status": "dispatched"}}],
            "final_successor_state_id": successor,
            "final_successor": {"state_id": successor, "lane": "visual", "visual": {
                "geometry": geometry(1280, 720), "image": image("after")
            }}
        }}),
    )
}

fn refused(status: u16, code: &str) -> (u16, Value) {
    (
        status,
        json!({"ok": false, "request_id": "req_test", "error": {"code": code, "message": "no", "retryable": false, "details": {}}}),
    )
}

async fn controller(shots: Vec<(u16, Value)>, clicks: Vec<(u16, Value)>) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/screenshot/"))
        .and(header("authorization", "Bearer secret-token"))
        .respond_with(Queue::of(shots))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/mouse/click"))
        .and(header("authorization", "Bearer secret-token"))
        .respond_with(Queue::of(clicks))
        .mount(&server)
        .await;
    server
}

fn computer(server: &MockServer) -> Computer {
    Computer::new(ComputerConfig {
        url: server.uri(),
        token: "secret-token".into(),
        ca_pem: None,
    })
    .expect("computer")
}

async fn clicks(server: &MockServer) -> Vec<Value> {
    server
        .received_requests()
        .await
        .unwrap_or_default()
        .iter()
        .filter(|r| r.url.path() == "/mouse/click")
        .map(|r| serde_json::from_slice(&r.body).expect("json"))
        .collect()
}

#[tokio::test]
async fn looks_then_acts_in_one_round_trip_each() {
    let server = MockServer::start().await;
    // A 2560 by 1440 capture is scaled down, so the picture must be a real one.
    let big = {
        use base64::Engine;
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(2560, 1440, image::Rgb([200, 200, 200]))
            .write_to(&mut png, image::ImageFormat::Png)
            .expect("png");
        base64::engine::general_purpose::STANDARD.encode(png.get_ref())
    };
    let mut shot = screenshot("state_one", "before", 2560, 1440);
    shot.1["data"]["state"]["image"]["base64"] = json!(big);
    shot.1["data"]["state"]["image"]["media_type"] = json!("image/png");
    Mock::given(method("GET"))
        .and(path("/screenshot/"))
        .respond_with(Queue::of(vec![shot]))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/mouse/click"))
        .respond_with(Queue::of(vec![done("state_two")]))
        .mount(&server)
        .await;

    let (c, asked) = (computer(&server), Asked::new(true));
    let look = c
        .execute(&json!({"action": "screenshot"}), asked.as_ref())
        .await;
    assert!(!look.is_error, "{}", look.content);
    assert!(look.content.contains("1365 by 768"), "{}", look.content);
    assert_eq!(
        look.image.as_ref().map(|i| i.media_type.as_str()),
        Some("image/jpeg")
    );

    let click = c
        .execute(
            &json!({"action": "click", "x": 100, "y": 50}),
            asked.as_ref(),
        )
        .await;
    assert!(!click.is_error, "{}", click.content);
    // The screen after the action came with the answer: no second screenshot was asked for.
    assert_eq!(click.image.map(|i| i.data), Some("QUJD".to_string()));
    assert_eq!(click.log.map(|l| l.0), Some("click".to_string()));
    let shots = server
        .received_requests()
        .await
        .unwrap_or_default()
        .iter()
        .filter(|r| r.url.path() == "/screenshot/")
        .count();
    assert_eq!(shots, 1);
    let sent = clicks(&server).await;
    assert_eq!(sent[0]["state_id"], "state_one");
    // The agent's pixel (100, 50) of a 1365-wide picture, in the 2560-wide capture.
    assert_eq!(sent[0]["target"]["point"]["space"], "capture_px");
    assert_eq!(sent[0]["target"]["point"]["x"], json!(188.0));
    assert_eq!(sent[0]["target"]["point"]["y"], json!(94.0));

    // The next action is bound to the successor, whose picture is 1280 wide and so not scaled.
    c.execute(
        &json!({"action": "click", "x": 10, "y": 10}),
        asked.as_ref(),
    )
    .await;
    let sent = clicks(&server).await;
    assert_eq!(sent[1]["state_id"], "state_two");
    assert_eq!(sent[1]["target"]["point"]["x"], json!(10.0));
    assert_eq!(
        asked.prompts(),
        vec![
            "Look at the screen of 127.0.0.1",
            "Click (100, 50) on 127.0.0.1",
            "Click (10, 10) on 127.0.0.1"
        ]
    );
}

#[tokio::test]
async fn an_expired_screenshot_of_an_unchanged_screen_is_renewed() {
    let server = controller(
        vec![
            screenshot("state_old", "same", 1280, 720),
            screenshot("state_new", "same", 1280, 720),
        ],
        vec![refused(410, "state_stale"), done("state_after")],
    )
    .await;
    let (c, asked) = (computer(&server), Asked::new(true));
    c.execute(&json!({"action": "screenshot"}), asked.as_ref())
        .await;
    let click = c
        .execute(&json!({"action": "click", "x": 5, "y": 6}), asked.as_ref())
        .await;
    assert!(!click.is_error, "{}", click.content);
    let sent = clicks(&server).await;
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["state_id"], "state_new");
    // One approval for one action.
    assert_eq!(asked.prompts().len(), 2);
}

#[tokio::test]
async fn nothing_is_done_on_a_screen_that_changed() {
    let server = controller(
        vec![
            screenshot("state_old", "before", 1280, 720),
            screenshot("state_new", "different", 1280, 720),
        ],
        vec![refused(409, "state_stale"), done("state_after")],
    )
    .await;
    let (c, asked) = (computer(&server), Asked::new(true));
    c.execute(&json!({"action": "screenshot"}), asked.as_ref())
        .await;
    let input = json!({"action": "click", "x": 5, "y": 6});
    let bounced = c.execute(&input, asked.as_ref()).await;
    assert!(bounced.is_error);
    assert!(
        bounced.content.starts_with("Nothing was done"),
        "{}",
        bounced.content
    );
    assert!(bounced.image.is_some());
    assert_eq!(clicks(&server).await.len(), 1);

    // The same action on the new screen was already approved.
    let again = c.execute(&input, asked.as_ref()).await;
    assert!(!again.is_error, "{}", again.content);
    assert_eq!(clicks(&server).await[1]["state_id"], "state_new");
    assert_eq!(asked.prompts().len(), 2);

    // Another action is asked about.
    c.execute(&json!({"action": "click", "x": 7, "y": 7}), asked.as_ref())
        .await;
    assert_eq!(asked.prompts().len(), 3);
}

#[tokio::test]
async fn refusals_reach_the_computer_as_nothing() {
    let server = controller(
        vec![screenshot("state_one", "a", 1280, 720)],
        vec![done("state_two")],
    )
    .await;
    let click = json!({"action": "click", "x": 1, "y": 1});

    // Denied: not even a look.
    let (c, deny) = (computer(&server), Asked::new(false));
    assert!(
        c.execute(&json!({"action": "screenshot"}), deny.as_ref())
            .await
            .is_error
    );
    assert!(
        server
            .received_requests()
            .await
            .unwrap_or_default()
            .is_empty()
    );

    // No screenshot yet: nothing to refer to.
    let (c, asked) = (computer(&server), Asked::new(true));
    let blind = c.execute(&click, asked.as_ref()).await;
    assert!(
        blind.content.starts_with("Take a screenshot first"),
        "{}",
        blind.content
    );

    // A read-only session looks but does not act.
    asked.writes.store(false, Ordering::SeqCst);
    assert!(
        !c.execute(&json!({"action": "screenshot"}), asked.as_ref())
            .await
            .is_error
    );
    let refused = c.execute(&click, asked.as_ref()).await;
    assert_eq!(refused.content, tools::READ_ONLY_REFUSAL);
    assert!(clicks(&server).await.is_empty());
}

#[tokio::test]
async fn an_action_the_controller_did_not_dispatch_is_an_error() {
    let mut answer = done("state_two");
    answer.1["data"]["results"][0]["execution"]["status"] = json!("refused");
    answer.1["data"]["results"][0]["error"] =
        json!({"code": "visual_target_occluded", "message": "covered by another window"});
    let server = controller(vec![screenshot("state_one", "a", 1280, 720)], vec![answer]).await;
    let (c, asked) = (computer(&server), Asked::new(true));
    c.execute(&json!({"action": "screenshot"}), asked.as_ref())
        .await;
    let out = c
        .execute(&json!({"action": "click", "x": 1, "y": 1}), asked.as_ref())
        .await;
    assert!(out.is_error);
    assert!(
        out.content.contains("covered by another window"),
        "{}",
        out.content
    );
    assert!(out.log.is_none());
    assert!(out.image.is_some());
}

#[tokio::test]
async fn a_wrong_token_says_so_without_the_token() {
    let server = controller(vec![refused(401, "invalid_bearer")], vec![]).await;
    let (c, asked) = (computer(&server), Asked::new(true));
    let out = c
        .execute(&json!({"action": "screenshot"}), asked.as_ref())
        .await;
    assert!(out.is_error);
    assert!(
        out.content.contains("refused this runner node's token"),
        "{}",
        out.content
    );
    assert!(!out.content.contains("secret-token"));
}

// --- The loop and the providers ---

fn sse(events: &[Value]) -> String {
    events
        .iter()
        .map(|e| {
            format!(
                "event: {}\ndata: {}\n\n",
                e["type"].as_str().expect("type"),
                e
            )
        })
        .collect()
}

fn start() -> Value {
    json!({"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}})
}

fn screenshot_turn(id: &str) -> String {
    sse(&[
        start(),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":id,"name":"computer","input":{}}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"action\":\"screenshot\"}"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use","stop_details":null},"usage":{"output_tokens":5}}),
        json!({"type":"message_stop"}),
    ])
}

fn text_turn() -> String {
    sse(&[
        start(),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_details":null},"usage":{"output_tokens":5}}),
        json!({"type":"message_stop"}),
    ])
}

struct Turns {
    bodies: Vec<String>,
    n: AtomicUsize,
}

impl Respond for Turns {
    fn respond(&self, _req: &Request) -> ResponseTemplate {
        let i = self
            .n
            .fetch_add(1, Ordering::SeqCst)
            .min(self.bodies.len() - 1);
        ResponseTemplate::new(200)
            .insert_header("content-type", "text/event-stream")
            .set_body_string(self.bodies[i].clone())
    }
}

async fn model(bodies: Vec<String>) -> (MockServer, Arc<dyn Provider>) {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .respond_with(Turns {
            bodies,
            n: AtomicUsize::new(0),
        })
        .mount(&server)
        .await;
    let mut cfg = AnthropicConfig::new("test-key");
    cfg.base_url = server.uri();
    let provider: Arc<dyn Provider> = Arc::new(AnthropicProvider::new(cfg).expect("provider"));
    (server, provider)
}

async fn requests(server: &MockServer) -> Vec<Value> {
    server
        .received_requests()
        .await
        .unwrap_or_default()
        .iter()
        .map(|r| serde_json::from_slice(&r.body).expect("json"))
        .collect()
}

fn pictures(request: &Value) -> usize {
    request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|m| m["content"].as_array().into_iter().flatten())
        .filter(|b| b["type"] == "tool_result")
        .flat_map(|b| b["content"].as_array().into_iter().flatten())
        .filter(|b| b["type"] == "image")
        .count()
}

#[tokio::test]
async fn the_tool_is_offered_only_with_a_computer_and_old_screenshots_are_dropped() {
    let dir = tempfile::tempdir().expect("tmp");
    let desktop = controller(vec![screenshot("state_one", "a", 1280, 720)], vec![]).await;

    // Without a computer the model is not told about the tool.
    let (plain, provider) = model(vec![text_turn()]).await;
    let tools = Toolset::new(
        Workspace::new(dir.path()).expect("ws"),
        Arc::new(AllowAllCommands),
    );
    let mut a = AgentLoop::new(provider, tools, "s").expect("loop");
    let (tx, _rx) = mpsc::unbounded_channel();
    a.run("hi", &tx).await.expect("run");
    let names = |r: &Value| -> Vec<String> {
        r["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| t["name"].as_str().map(str::to_string))
            .collect()
    };
    assert!(!names(&requests(&plain).await[0]).contains(&"computer".to_string()));

    // With one, six screenshots in a row.
    let mut turns: Vec<String> = (0..6)
        .map(|i| screenshot_turn(&format!("toolu_{i}")))
        .collect();
    turns.push(text_turn());
    let (server, provider) = model(turns).await;
    let tools = Toolset::new(
        Workspace::new(dir.path()).expect("ws"),
        Arc::new(AllowAllCommands),
    )
    .with_computer(Arc::new(computer(&desktop)));
    let mut a = AgentLoop::new(provider, tools, "s").expect("loop");
    a.run("look around", &tx).await.expect("run");
    let sent = requests(&server).await;
    assert_eq!(names(&sent[0]).last().map(String::as_str), Some("computer"));
    // The screenshot goes back as a picture beside the text.
    let result = &sent[1]["messages"][2]["content"][0];
    assert_eq!(result["type"], "tool_result");
    assert_eq!(result["content"][1]["source"]["media_type"], "image/jpeg");
    assert_eq!(result["content"][1]["source"]["data"], "QUJD");
    // Four are kept; the fifth drops all but two, and the sixth makes three.
    let kept: Vec<usize> = sent.iter().map(pictures).collect();
    assert_eq!(kept, vec![0, 1, 2, 3, 4, 2, 3]);
    assert!(
        sent[6]["messages"][2]["content"][0]["content"]
            .as_str()
            .is_some_and(|t| t.contains("screenshot was dropped"))
    );
}

#[test]
fn openai_takes_the_screenshot_after_the_tool_messages() {
    let provider =
        OpenAiCompatProvider::new("openai", "http://127.0.0.1:1/v1", "m").expect("provider");
    let messages = vec![
        ChatMessage::user("look"),
        ChatMessage {
            role: ChatRole::Assistant,
            blocks: vec![Block::ToolUse {
                id: "call_1".into(),
                name: "computer".into(),
                input: json!({"action": "screenshot"}),
            }],
            raw: None,
        },
        ChatMessage {
            role: ChatRole::User,
            blocks: vec![Block::ToolResult {
                tool_use_id: "call_1".into(),
                content: "Captured.".into(),
                is_error: false,
                image: Some(Image {
                    media_type: "image/jpeg".into(),
                    data: "QUJD".into(),
                }),
            }],
            raw: None,
        },
    ];
    let body = provider.request_body(&TurnRequest {
        system: "s",
        tools: &[],
        messages: &messages,
    });
    let sent = body["messages"].as_array().expect("messages");
    let tool = sent
        .iter()
        .position(|m| m["role"] == "tool")
        .expect("tool message");
    assert_eq!(sent[tool]["content"], "Captured.");
    assert_eq!(sent[tool + 1]["role"], "user");
    assert_eq!(
        sent[tool + 1]["content"][1]["image_url"]["url"],
        "data:image/jpeg;base64,QUJD"
    );
}
