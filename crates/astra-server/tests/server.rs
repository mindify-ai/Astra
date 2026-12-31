//! astra-server integration tests: sync over real WebSockets, auth, device flow.
//! The Postgres variant runs when `ASTRA_TEST_DATABASE_URL` is set.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use astra_node::WsConnector;
use astra_protocol::*;
use astra_server::{ServerConfig, build_state, serve};
use astra_store::{Origin, Store};
use astra_sync::{StoreHost, SyncClient, SyncConfig, SyncHandle, SyncHost};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;

struct Server {
    http: String,
    ws: String,
    shutdown: watch::Sender<bool>,
    state: astra_server::AppState,
}

async fn start(config: ServerConfig) -> Server {
    let (tx, rx) = watch::channel(false);
    let state = build_state(config, rx.clone()).await.expect("state");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(serve(listener, state.clone(), rx));
    Server {
        http: format!("http://{addr}"),
        ws: format!("ws://{addr}/v1/sync"),
        shutdown: tx,
        state,
    }
}

fn dev_config() -> ServerConfig {
    ServerConfig {
        dev_auth: true,
        jwt_secret: Some("test-secret-at-least-32-bytes-long".into()),
        ..ServerConfig::default()
    }
}

async fn dev_session(s: &Server, name: &str) -> Value {
    let v: Value = reqwest::Client::new()
        .post(format!("{}/v1/auth/dev-token", s.http))
        .json(&json!({"name": name}))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    v["session"].clone()
}

struct Client {
    host: Arc<Recorder>,
    handle: SyncHandle,
}

struct Recorder {
    inner: StoreHost,
    presence: Mutex<Vec<Presence>>,
}

impl SyncHost for Recorder {
    fn cursor(&self) -> astra_sync::Result<u64> {
        self.inner.cursor()
    }
    fn pending(&self) -> astra_sync::Result<Vec<Op>> {
        self.inner.pending()
    }
    fn apply_remote(&self, ops: Vec<Op>, cursor: u64) -> astra_sync::Result<()> {
        self.inner.apply_remote(ops, cursor)
    }
    fn acked(&self, ids: &[String]) -> astra_sync::Result<()> {
        self.inner.acked(ids)
    }
    fn remote_presence(&self, p: Vec<Presence>) {
        *self.presence.lock().expect("lock") = p;
    }
}

fn connect(s: &Server, store: Arc<Mutex<Store>>, node: &str, token: &str, ws: &str) -> Client {
    let host = Arc::new(Recorder {
        inner: StoreHost {
            store: store.clone(),
        },
        presence: Mutex::new(vec![]),
    });
    let mut cfg = SyncConfig::new(ws, node, Some(token.to_string()));
    cfg.min_backoff = Duration::from_millis(50);
    let (client, handle) = SyncClient::new(cfg, host.clone());
    tokio::spawn(client.run(Arc::new(WsConnector::new(s.ws.clone()))));
    Client { host, handle }
}

fn new_store() -> Arc<Mutex<Store>> {
    let mut st = Store::open_in_memory().expect("store");
    st.set_identity("ws-dev", "me").expect("identity");
    Arc::new(Mutex::new(st))
}

async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..400 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("timed out: {what}");
}

fn shared(store: &Arc<Mutex<Store>>) -> State {
    let mut s = store.lock().expect("lock").state().clone();
    s.me.clear();
    s
}

async fn sync_scenario(config: ServerConfig, node_id: &str) {
    let s = start(config).await;
    let mark = dev_session(&s, "Mark").await;
    let lin = dev_session(&s, "Lin").await;
    assert_eq!(mark["workspaceId"], "ws-dev");
    assert_eq!(
        mark["person"],
        json!({"kind":"person","id":"p-dev-mark","name":"Mark","initials":"MA"})
    );
    let (mark_token, lin_token) = (
        mark["token"].as_str().expect("t"),
        lin["token"].as_str().expect("t"),
    );

    let (web_store, node_store) = (new_store(), new_store());
    let web = connect(&s, web_store.clone(), "web-lin", lin_token, "ws-dev");
    let node = connect(&s, node_store.clone(), node_id, mark_token, "ws-dev");

    // Server-emitted person entities reach both clients.
    eventually("people", || {
        let st = shared(&node_store);
        st.people.contains_key("p-dev-mark") && st.people.contains_key("p-dev-lin")
    })
    .await;

    // A web client issues a command for the runner node; it is routed to the node.
    let mut clock = HlcClock::new("web-lin");
    let put = Op::new(
        clock.tick(),
        "p-dev-lin",
        OpBody::put(Person {
            id: "p-x".into(),
            name: "X".into(),
            initials: "X".into(),
        }),
    );
    let cmd = Op::new(
        clock.tick(),
        "p-dev-lin",
        OpBody::Command {
            node: node_id.into(),
            command: Command::TestAgent {
                agent_id: "a-1".into(),
            },
        },
    );
    web_store
        .lock()
        .expect("lock")
        .append(&[put, cmd.clone()], Origin::Local)
        .expect("append");
    web.handle.notify_local();
    eventually("command routed", || {
        node_store
            .lock()
            .expect("lock")
            .unexecuted_commands(node_id)
            .map(|c| c.iter().any(|o| o.id == cmd.id))
            .unwrap_or(false)
    })
    .await;
    eventually("acked", || {
        web_store
            .lock()
            .expect("lock")
            .pending_outbound()
            .map(|p| p.is_empty())
            .unwrap_or(false)
    })
    .await;

    // Presence relay.
    node.handle.set_presence(vec![Presence {
        person_id: "p-dev-mark".into(),
        mission_id: None,
        activity: "Reviewing".into(),
        at: now_rfc3339(),
    }]);
    eventually("presence", || {
        web.host
            .presence
            .lock()
            .expect("lock")
            .iter()
            .any(|p| p.activity == "Reviewing")
    })
    .await;

    // The node goes offline; the web client keeps writing; the node reconnects and replays from its cursor.
    node.handle.shutdown();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let patch = Op::new(
        clock.tick(),
        "p-dev-lin",
        OpBody::patch(EntityKind::Person, "p-x", [("name", json!("Xavier"))]),
    );
    web_store
        .lock()
        .expect("lock")
        .append(&[patch], Origin::Local)
        .expect("append");
    web.handle.notify_local();
    eventually("acked 2", || {
        web_store
            .lock()
            .expect("lock")
            .pending_outbound()
            .map(|p| p.is_empty())
            .unwrap_or(false)
    })
    .await;
    assert!(
        shared(&node_store)
            .people
            .get("p-x")
            .is_some_and(|p| p.name == "X")
    );
    let node2 = connect(&s, node_store.clone(), node_id, mark_token, "ws-dev");
    eventually("converged", || {
        let (a, b) = (shared(&web_store), shared(&node_store));
        a == b && b.people.get("p-x").is_some_and(|p| p.name == "Xavier")
    })
    .await;
    let head = s.state.hub.log().head("ws-dev").await.expect("head");
    assert_eq!(
        node_store.lock().expect("lock").cursor().expect("cursor"),
        head
    );
    drop(node2);
    let _ = node.host;
    let _ = s.shutdown.send(true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn memory_backend_sync_converges_routes_and_replays() {
    sync_scenario(dev_config(), "n-desk").await;
}

/// The Postgres tests share one database and truncate it: one at a time.
static POSTGRES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn postgres_backend_sync_converges_routes_and_replays() {
    let Ok(url) = std::env::var("ASTRA_TEST_DATABASE_URL") else {
        eprintln!("ASTRA_TEST_DATABASE_URL not set; skipping Postgres test");
        return;
    };
    let _db = POSTGRES.lock().await;
    let pool = sqlx::PgPool::connect(&url).await.expect("connect");
    astra_server::pg::migrate(&pool).await.expect("migrate");
    sqlx::query("TRUNCATE ops, nodes, memberships, people, workspaces CASCADE")
        .execute(&pool)
        .await
        .expect("truncate");
    sync_scenario(
        ServerConfig {
            database_url: Some(url),
            ..dev_config()
        },
        "n-pg",
    )
    .await;
    let n: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM nodes WHERE id = 'n-pg'")
        .fetch_one(&pool)
        .await
        .expect("count");
    assert_eq!(n.0, 1);
    // Sequence numbers are gap-free.
    let (max, count): (i64, i64) =
        sqlx::query_as("SELECT MAX(seq), COUNT(*) FROM ops WHERE workspace_id = 'ws-dev'")
            .fetch_one(&pool)
            .await
            .expect("q");
    assert_eq!(max, count);
}

#[tokio::test]
async fn bad_tokens_get_unauthorized_and_4401() {
    let s = start(dev_config()).await;
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();
    for (ws, tok) in [
        ("ws-dev", Some("garbage".to_string())),
        ("ws-other", Some(token.clone())),
        ("ws-dev", None),
    ] {
        let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
            .await
            .expect("connect");
        let hello = json!({"t":"hello","workspaceId":ws,"nodeId":"n","cursor":0,"token":tok});
        sock.send(Message::Text(hello.to_string().into()))
            .await
            .expect("send");
        let mut got_error = false;
        let mut close_code = None;
        while let Some(Ok(m)) = sock.next().await {
            match m {
                Message::Text(t) => {
                    let v: Value = serde_json::from_str(&t).expect("json");
                    assert_eq!(v, json!({"t":"error","message":"unauthorized"}));
                    got_error = true;
                }
                Message::Close(Some(f)) => {
                    close_code = Some(u16::from(f.code));
                    break;
                }
                _ => {}
            }
        }
        assert!(got_error, "error frame for {ws}");
        assert_eq!(close_code, Some(4401));
    }
    // A good token works (JSON format): welcome arrives.
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello = json!({"t":"hello","workspaceId":"ws-dev","nodeId":"n","cursor":0,"token":token});
    sock.send(Message::Text(hello.to_string().into()))
        .await
        .expect("send");
    let Some(Ok(Message::Text(t))) = sock.next().await else {
        panic!("no welcome")
    };
    assert_eq!(
        serde_json::from_str::<Value>(&t).expect("json")["t"],
        "welcome"
    );
}

/// One service for all of Astra (`ASTRA_WEB_DIR`): the web app at `/`, the relay keeps its own paths.
#[tokio::test]
async fn serves_the_web_app_beside_the_relay() {
    let site = tempfile::tempdir().expect("tempdir");
    std::fs::write(site.path().join("index.html"), "<!doctype html>astra shell").expect("write");
    std::fs::create_dir(site.path().join("assets")).expect("mkdir");
    let s = start(ServerConfig {
        web_dir: Some(site.path().to_path_buf()),
        ..dev_config()
    })
    .await;
    let http = reqwest::Client::new();
    let get = |path: &str| http.get(format!("{}{path}", s.http)).send();

    let shell = get("/missions/m-014").await.expect("shell");
    assert_eq!(shell.status(), 200);
    assert!(shell.text().await.expect("text").contains("astra shell"));
    assert_eq!(
        get("/healthz").await.expect("h").text().await.expect("t"),
        "ok"
    );
    assert_eq!(
        get("/readyz").await.expect("r").text().await.expect("t"),
        "ok"
    );
    // The relay's API is still the API: unauthenticated, not the app shell.
    assert_eq!(get("/v1/me").await.expect("me").status(), 401);
    let missing = get("/v1/nope").await.expect("nope");
    assert_eq!(missing.status(), 404);
    assert!(!missing.text().await.expect("text").contains("astra shell"));
    assert_eq!(get("/assets/gone.js").await.expect("asset").status(), 404);
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn http_endpoints() {
    let s = start(dev_config()).await;
    let http = reqwest::Client::new();
    assert_eq!(
        http.get(format!("{}/healthz", s.http))
            .send()
            .await
            .expect("h")
            .text()
            .await
            .expect("t"),
        "ok"
    );
    assert_eq!(
        http.get(format!("{}/readyz", s.http))
            .send()
            .await
            .expect("r")
            .status(),
        200
    );
    let session = dev_session(&s, "Jo Kim").await;
    assert_eq!(session["person"]["initials"], "JK");
    let me: Value = http
        .get(format!("{}/v1/me", s.http))
        .bearer_auth(session["token"].as_str().expect("t"))
        .send()
        .await
        .expect("me")
        .json()
        .await
        .expect("json");
    assert_eq!(
        me,
        json!({"person": session["person"], "workspaceId": "ws-dev", "admin": false})
    );
    let r = http
        .get(format!("{}/v1/me", s.http))
        .send()
        .await
        .expect("me");
    assert_eq!(r.status(), 401);
    assert_eq!(
        r.json::<Value>().await.expect("j"),
        json!({"error":"unauthorized"})
    );
    let r = http
        .post(format!("{}/v1/auth/device/start", s.http))
        .json(&json!({"provider":"github"}))
        .send()
        .await
        .expect("s");
    assert_eq!(r.status(), 503);
    assert_eq!(
        r.json::<Value>().await.expect("j"),
        json!({"error":"notConfigured"})
    );
    let r = http
        .post(format!("{}/v1/auth/device/start", s.http))
        .json(&json!({"provider":"bitbucket"}))
        .send()
        .await
        .expect("s");
    assert_eq!(r.status(), 400);
    assert_eq!(
        r.json::<Value>().await.expect("j"),
        json!({"error":"badProvider"})
    );

    let prod = start(ServerConfig {
        jwt_secret: Some("prod-test-secret-of-at-least-32-bytes".into()),
        allowed_origins: Some(vec!["https://app.example".into()]),
        ..ServerConfig::default()
    })
    .await;
    // CORS: the configured web origin and the desktop app's webview may call the auth endpoints; others not.
    for (origin, allowed) in [
        ("https://app.example", true),
        ("tauri://localhost", true),
        ("http://tauri.localhost", true),
        ("https://evil.example", false),
    ] {
        let r = http
            .request(
                reqwest::Method::OPTIONS,
                format!("{}/v1/auth/device/start", prod.http),
            )
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type")
            .send()
            .await
            .expect("preflight");
        let echoed = r
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        assert_eq!(echoed.as_deref() == Some(origin), allowed, "{origin}");
    }
    let r = http
        .post(format!("{}/v1/auth/dev-token", prod.http))
        .json(&json!({"name":"x"}))
        .send()
        .await
        .expect("d");
    assert_eq!(r.status(), 404);
    let (tx, rx) = watch::channel(false);
    assert!(matches!(
        build_state(ServerConfig::default(), rx.clone()).await,
        Err(astra_server::StartupError::MissingJwtSecret)
    ));
    // A short secret could be guessed and every session forged: refused outside dev auth.
    assert!(matches!(
        build_state(
            ServerConfig {
                jwt_secret: Some("x".into()),
                ..ServerConfig::default()
            },
            rx.clone()
        )
        .await,
        Err(astra_server::StartupError::WeakJwtSecret)
    ));
    assert!(matches!(
        build_state(
            ServerConfig {
                jwt_secret: Some(astra_server::DEV_JWT_SECRET.into()),
                ..ServerConfig::default()
            },
            rx
        )
        .await,
        Err(astra_server::StartupError::DevJwtSecretInProduction)
    ));
    drop(tx);
}

#[tokio::test]
async fn github_device_flow_status_mapping() {
    use wiremock::matchers::{body_string_contains, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let gh = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/login/device/code"))
        .and(body_string_contains("client_id=gh-client"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "device_code": "dc", "user_code": "ABCD-1234", "verification_uri": "https://github.com/login/device",
            "expires_in": 899, "interval": 5
        })))
        .mount(&gh)
        .await;
    for (code, body) in [
        ("pending", json!({"error": "authorization_pending"})),
        ("slow", json!({"error": "slow_down", "interval": 10})),
        ("expired", json!({"error": "expired_token"})),
        ("denied", json!({"error": "access_denied"})),
        (
            "good",
            json!({"access_token": "gho_secret", "token_type": "bearer", "scope": "read:user"}),
        ),
    ] {
        Mock::given(method("POST"))
            .and(path("/login/oauth/access_token"))
            .and(body_string_contains(format!("device_code={code}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&gh)
            .await;
    }
    Mock::given(method("GET"))
        .and(path("/user"))
        .and(header("authorization", "Bearer gho_secret"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"login": "OctoCat", "name": "The Octocat", "id": 1})),
        )
        .mount(&gh)
        .await;

    let mut config = dev_config();
    config.providers.github_client_id = Some("gh-client".into());
    config.providers.github_oauth_base = gh.uri();
    config.providers.github_api_base = gh.uri();
    let s = start(config).await;
    let http = reqwest::Client::new();
    let start: Value = http
        .post(format!("{}/v1/auth/device/start", s.http))
        .json(&json!({"provider":"github"}))
        .send()
        .await
        .expect("start")
        .json()
        .await
        .expect("json");
    assert_eq!(
        start,
        json!({"deviceCode":"dc","userCode":"ABCD-1234","verificationUri":"https://github.com/login/device",
               "verificationUriComplete":null,"interval":5,"expiresIn":899})
    );
    let poll = |code: &str| {
        let http = http.clone();
        let url = format!("{}/v1/auth/device/poll", s.http);
        let code = code.to_string();
        async move {
            http.post(url)
                .json(&json!({"provider":"github","deviceCode":code}))
                .send()
                .await
                .expect("poll")
                .json::<Value>()
                .await
                .expect("json")
        }
    };
    assert_eq!(poll("pending").await, json!({"status":"pending"}));
    assert_eq!(
        poll("slow").await,
        json!({"status":"slowDown","interval":10})
    );
    assert_eq!(poll("expired").await, json!({"status":"expired"}));
    assert_eq!(poll("denied").await, json!({"status":"denied"}));
    let done = poll("good").await;
    assert_eq!(done["status"], "complete");
    let session = &done["session"];
    assert_eq!(session["workspaceId"], "ws-gh-octocat");
    assert_eq!(
        session["person"],
        json!({"kind":"person","id":"p-gh-octocat","name":"The Octocat","initials":"TO"})
    );
    assert!(session["expiresAt"].as_str().expect("exp").ends_with('Z'));
    let claims = s
        .state
        .jwt
        .verify(session["token"].as_str().expect("t"))
        .expect("valid");
    assert_eq!(
        (claims.sub.as_str(), claims.ws.as_str()),
        ("p-gh-octocat", "ws-gh-octocat")
    );
    // The person was put into the workspace log once (first sign-in only).
    poll("good").await;
    let ops = s
        .state
        .hub
        .log()
        .since("ws-gh-octocat", 0, 100)
        .await
        .expect("since");
    assert_eq!(ops.len(), 1);
    assert!(
        matches!(&ops[0].1.body, OpBody::Put { entity: Entity::Person(p) } if p.id == "p-gh-octocat")
    );
}

/// Reads JSON frames until one with tag `t` arrives (or the socket closes).
async fn next_frame<S>(sock: &mut S, t: &str) -> Option<Value>
where
    S: futures::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        match tokio::time::timeout(Duration::from_secs(5), sock.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                let v: Value = serde_json::from_str(&txt).expect("json");
                if v["t"] == t {
                    return Some(v);
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Err(_) => return None,
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(_))) => return None,
        }
    }
}

#[tokio::test]
async fn pushed_ops_cannot_claim_someone_else() {
    let s = start(dev_config()).await;
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();
    let me = session["person"]["id"]
        .as_str()
        .expect("person")
        .to_string();
    let hlc = |n: u64| format!("{:016}:000000:n-web", 1_732_180_000_000u64 + n);
    let command = |id: &str, actor: &str, n: u64| {
        json!({"id": id, "hlc": hlc(n), "actor": actor,
               "body": {"type":"command","node":"n-desktop","command":{"type":"approve","approvalId":"ap-1"}}})
    };

    let open = || async {
        let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
            .await
            .expect("connect");
        let hello =
            json!({"t":"hello","workspaceId":"ws-dev","nodeId":"n-web","cursor":0,"token":token});
        sock.send(Message::Text(hello.to_string().into()))
            .await
            .expect("send");
        assert!(next_frame(&mut sock, "welcome").await.is_some());
        sock
    };

    // A command forged as another person is refused, the socket closes, and nothing is stored.
    let mut sock = open().await;
    let forged = command("01JFORGED00000000000000000", "p-dev-lin", 1);
    sock.send(Message::Text(
        json!({"t":"push","ops":[forged]}).to_string().into(),
    ))
    .await
    .expect("push");
    let err = next_frame(&mut sock, "error").await.expect("error frame");
    assert!(
        err["message"]
            .as_str()
            .expect("message")
            .contains("claims actor p-dev-lin")
    );
    assert!(
        next_frame(&mut sock, "ack").await.is_none(),
        "forged op must not be acked"
    );

    // A command node ids may not issue commands either, even the connection's own node id.
    let mut sock = open().await;
    let as_node = command("01JASNODE00000000000000000", "n-web", 2);
    sock.send(Message::Text(
        json!({"t":"push","ops":[as_node]}).to_string().into(),
    ))
    .await
    .expect("push");
    assert!(next_frame(&mut sock, "error").await.is_some());

    // The signed-in person's command, and a node-authored patch from the connection's own node, are accepted.
    let mut sock = open().await;
    let mine = command("01JMINE0000000000000000000", &me, 3);
    let node_patch = json!({"id":"01JNODE0000000000000000000","hlc":hlc(4),"actor":"n-web",
        "body":{"type":"patch","entityKind":"person","id":me,"fields":{"name":"Mark C"}}});
    sock.send(Message::Text(
        json!({"t":"push","ops":[mine, node_patch]})
            .to_string()
            .into(),
    ))
    .await
    .expect("push");
    let ack = next_frame(&mut sock, "ack").await.expect("ack");
    assert_eq!(
        ack["ids"],
        json!(["01JMINE0000000000000000000", "01JNODE0000000000000000000"])
    );

    // Only the accepted ops are in the log.
    let replay_ids = {
        let mut fresh = open().await;
        let mut ids = Vec::new();
        while let Some(f) =
            tokio::time::timeout(Duration::from_millis(500), next_frame(&mut fresh, "ops"))
                .await
                .ok()
                .flatten()
        {
            for op in f["ops"].as_array().expect("ops") {
                ids.push(op["id"].as_str().expect("id").to_string());
            }
        }
        ids
    };
    assert!(replay_ids.contains(&"01JMINE0000000000000000000".to_string()));
    assert!(
        !replay_ids
            .iter()
            .any(|id| id.starts_with("01JFORGED") || id.starts_with("01JASNODE"))
    );
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn github_oauth_app_misconfiguration_is_reported() {
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let gh = MockServer::start().await;
    // What github.com answers for a client id it does not know (checked against the real endpoint).
    Mock::given(method("POST"))
        .and(path("/login/device/code"))
        .and(body_string_contains("client_id=unknown"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "Not Found"})))
        .mount(&gh)
        .await;
    Mock::given(method("POST"))
        .and(path("/login/device/code"))
        .and(body_string_contains("client_id=no-device-flow"))
        .respond_with(
            ResponseTemplate::new(400).set_body_json(json!({"error": "device_flow_disabled"})),
        )
        .mount(&gh)
        .await;
    Mock::given(method("POST"))
        .and(path("/login/oauth/access_token"))
        .and(body_string_contains("device_code=bogus"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"error": "incorrect_device_code"})),
        )
        .mount(&gh)
        .await;
    let http = reqwest::Client::new();
    for (client_id, status, body) in [
        ("unknown", 503, json!({"error": "badClientId"})),
        (
            "no-device-flow",
            503,
            json!({"error": "deviceFlowDisabled"}),
        ),
    ] {
        let mut config = dev_config();
        config.providers.github_client_id = Some(client_id.into());
        config.providers.github_oauth_base = gh.uri();
        config.providers.github_api_base = gh.uri();
        let s = start(config).await;
        let r = http
            .post(format!("{}/v1/auth/device/start", s.http))
            .json(&json!({"provider": "github"}))
            .send()
            .await
            .expect("start");
        assert_eq!(r.status(), status, "{client_id}");
        assert_eq!(r.json::<Value>().await.expect("json"), body, "{client_id}");
        if client_id == "no-device-flow" {
            // A device code GitHub does not recognise: start again, as for an expired one.
            let poll: Value = http
                .post(format!("{}/v1/auth/device/poll", s.http))
                .json(&json!({"provider": "github", "deviceCode": "bogus"}))
                .send()
                .await
                .expect("poll")
                .json()
                .await
                .expect("json");
            assert_eq!(poll, json!({"status": "expired"}));
        }
    }
}

#[tokio::test]
async fn github_redirect_flow_round_trip() {
    use wiremock::matchers::{body_string_contains, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let gh = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/login/oauth/access_token"))
        .and(body_string_contains("client_secret=gh-secret"))
        .and(body_string_contains("code=good"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"access_token": "gho_redirect", "token_type": "bearer", "scope": "read:user"}),
        ))
        .mount(&gh)
        .await;
    Mock::given(method("POST"))
        .and(path("/login/oauth/access_token"))
        .and(body_string_contains("code=used"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"error": "bad_verification_code"})),
        )
        .mount(&gh)
        .await;
    Mock::given(method("GET"))
        .and(path("/user"))
        .and(header("authorization", "Bearer gho_redirect"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"login": "Hubot", "name": "Hu Bot"})),
        )
        .mount(&gh)
        .await;

    let mut config = dev_config();
    config.dev_auth = false;
    config.allowed_origins = Some(vec!["https://app.example.com".into()]);
    config.providers.github_client_id = Some("gh-client".into());
    config.providers.github_oauth_base = gh.uri();
    config.providers.github_api_base = gh.uri();
    let s = start(config.clone()).await;
    // The browser's part: follow nothing automatically, so each hop can be checked.
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("client");
    let verifier = astra_server::auth::random_token(32);
    let challenge = astra_server::auth::pkce_challenge(&verifier);
    let begin = |redirect: &str, challenge: &str| {
        http.post(format!("{}/v1/auth/redirect/start", s.http))
            .json(&json!({"provider": "github", "redirect": redirect, "challenge": challenge}))
            .send()
    };

    // No client secret: the app falls back to the device flow.
    let r = begin("https://app.example.com/", &challenge)
        .await
        .expect("start");
    assert_eq!(r.status(), 503);
    assert_eq!(
        r.json::<Value>().await.expect("json")["error"],
        "redirectNotConfigured"
    );
    drop(s);

    config.providers.github_client_secret = Some("gh-secret".into());
    let s = start(config).await;
    let begin = |redirect: &str, challenge: &str| {
        http.post(format!("{}/v1/auth/redirect/start", s.http))
            .json(&json!({"provider": "github", "redirect": redirect, "challenge": challenge}))
            .send()
    };
    for (redirect, ch, want) in [
        (
            "https://evil.example.com/",
            challenge.as_str(),
            "badRedirect",
        ),
        ("https://app.example.com/", "short", "badChallenge"),
    ] {
        let r = begin(redirect, ch).await.expect("start");
        assert_eq!(r.status(), 400);
        assert_eq!(r.json::<Value>().await.expect("json")["error"], want);
    }

    // 1. The app asks for GitHub's authorize page.
    let r = begin("https://app.example.com/?from=welcome", &challenge)
        .await
        .expect("start");
    assert_eq!(r.status(), 200);
    let authorize = url::Url::parse(
        r.json::<Value>().await.expect("json")["url"]
            .as_str()
            .expect("url"),
    )
    .expect("authorize url");
    assert_eq!(authorize.path(), "/login/oauth/authorize");
    let q: std::collections::HashMap<_, _> = authorize.query_pairs().into_owned().collect();
    assert_eq!(q["client_id"], "gh-client");
    assert_eq!(
        q["redirect_uri"],
        format!("{}/v1/auth/redirect/callback", s.http)
    );
    let state = q["state"].clone();

    // 2. GitHub sends the browser to the relay's callback; the relay sends it on to the app.
    let callback = |query: String| {
        http.get(format!("{}/v1/auth/redirect/callback?{query}", s.http))
            .send()
    };
    let r = callback(format!("code=good&state={state}"))
        .await
        .expect("callback");
    assert_eq!(r.status(), 303);
    assert_eq!(r.headers()["cache-control"], "no-store");
    let back = url::Url::parse(r.headers()["location"].to_str().expect("location")).expect("back");
    assert_eq!(
        back.origin().ascii_serialization(),
        "https://app.example.com"
    );
    let params: std::collections::HashMap<_, _> = back.query_pairs().into_owned().collect();
    assert_eq!(params["from"], "welcome", "the app's own query survives");
    let code = params["astraCode"].clone();
    assert!(!back.as_str().contains("gho_redirect") && !back.as_str().contains("code=good"));

    // 3. The app trades the code in, with its verifier. Someone with the code alone gets nothing.
    let exchange = |code: &str, verifier: &str| {
        http.post(format!("{}/v1/auth/redirect/exchange", s.http))
            .json(&json!({"code": code, "verifier": verifier}))
            .send()
    };
    let r = exchange(&code, &verifier).await.expect("exchange");
    assert_eq!(r.status(), 200);
    let session = r.json::<Value>().await.expect("json")["session"].clone();
    assert_eq!(session["workspaceId"], "ws-gh-hubot");
    assert_eq!(session["person"]["name"], "Hu Bot");
    let me: Value = http
        .get(format!("{}/v1/me", s.http))
        .bearer_auth(session["token"].as_str().expect("token"))
        .send()
        .await
        .expect("me")
        .json()
        .await
        .expect("json");
    assert_eq!(me["person"]["id"], "p-gh-hubot");
    let r = exchange(&code, &verifier).await.expect("again");
    assert_eq!(r.status(), 400, "a code works once");

    let r = callback(format!("code=good&state={state}"))
        .await
        .expect("callback");
    let back = url::Url::parse(r.headers()["location"].to_str().expect("location")).expect("back");
    let stolen = back
        .query_pairs()
        .find(|(k, _)| k == "astraCode")
        .expect("code")
        .1
        .into_owned();
    let r = exchange(&stolen, &astra_server::auth::random_token(32))
        .await
        .expect("stolen");
    assert_eq!(r.status(), 400, "a code without its verifier is refused");

    // Denied on GitHub, a used code, and a forged state.
    for (query, want) in [
        (format!("error=access_denied&state={state}"), "denied"),
        (format!("code=used&state={state}"), "expired"),
    ] {
        let r = callback(query).await.expect("callback");
        let back =
            url::Url::parse(r.headers()["location"].to_str().expect("location")).expect("back");
        assert_eq!(
            back.query_pairs()
                .find(|(k, _)| k == "authError")
                .expect("error")
                .1,
            want
        );
    }
    let r = callback("code=good&state=forged".into())
        .await
        .expect("callback");
    assert_eq!(r.status(), 400);
    assert!(
        r.headers().get("location").is_none(),
        "a forged state never redirects"
    );
}

// ------------------------------------------------------------------------------------------------- Clerk

fn begin_url(http: &str, redirect: &str, challenge: &str) -> String {
    let mut u = url::Url::parse(&format!("{http}/v1/auth/clerk/begin")).expect("url");
    u.query_pairs_mut()
        .append_pair("redirect", redirect)
        .append_pair("challenge", challenge);
    u.into()
}

/// A Clerk-style session token signed with the test-only key the mock instance publishes.
fn clerk_token(issuer: &str, kid: &str, claims: Value) -> String {
    use jsonwebtoken::{Algorithm, EncodingKey, Header};
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(kid.into());
    let now = chrono::Utc::now().timestamp();
    let mut body = json!({"iss": issuer, "iat": now, "nbf": now - 5, "exp": now + 60, "v": 2});
    for (k, v) in claims.as_object().expect("object") {
        body[k] = v.clone();
    }
    // PKCS#1 DER; the matching public key is in clerk-test-only-jwks.json. Test-only, never used elsewhere.
    let key = EncodingKey::from_rsa_der(include_bytes!("fixtures/clerk-test-only-rsa.der"));
    jsonwebtoken::encode(&header, &body, &key).expect("sign")
}

#[tokio::test]
async fn clerk_tokens_become_astra_sessions() {
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let clerk = MockServer::start().await;
    let jwks: Value =
        serde_json::from_str(include_str!("fixtures/clerk-test-only-jwks.json")).expect("jwks");
    Mock::given(method("GET"))
        .and(path("/.well-known/jwks.json"))
        .respond_with(ResponseTemplate::new(200).set_body_json(jwks))
        .mount(&clerk)
        .await;
    // Backend API: one user signed in with GitHub, one with email only.
    Mock::given(method("GET"))
        .and(path("/v1/users/user_gh"))
        .and(header("authorization", "Bearer sk_test_relay"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "user_gh", "first_name": "Hu", "last_name": "Bot",
            "external_accounts": [{"provider": "oauth_github", "username": "Hubot", "verification": {"status": "verified"}}]
        })))
        .mount(&clerk)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/users/user_mail"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "user_mail", "first_name": "Lin", "last_name": "Park", "external_accounts": []
        })))
        .mount(&clerk)
        .await;

    let http = reqwest::Client::new();
    let post = |base: String, path: &'static str, body: Value| {
        let http = http.clone();
        async move {
            let r = http
                .post(format!("{base}{path}"))
                .json(&body)
                .send()
                .await
                .expect("send");
            let status = r.status().as_u16();
            (status, r.json::<Value>().await.unwrap_or(Value::Null))
        }
    };
    let iss = clerk.uri();

    // Not configured: the relay says so.
    let s = start(dev_config()).await;
    let (status, v) = post(
        s.http.clone(),
        "/v1/auth/clerk/exchange",
        json!({"token": "x"}),
    )
    .await;
    assert_eq!((status, v["error"].as_str()), (503, Some("notConfigured")));
    drop(s);

    let mut config = dev_config();
    config.dev_auth = false;
    config.allowed_origins = Some(vec!["https://app.example.com".into()]);
    config.clerk.issuer = Some(iss.clone());
    config.clerk.api_base = clerk.uri();
    config.clerk.secret_key = Some("sk_test_relay".into());
    let s = start(config).await;
    let exchange = |token: String| {
        post(
            s.http.clone(),
            "/v1/auth/clerk/exchange",
            json!({"token": token}),
        )
    };

    // A verified GitHub account keeps the person and workspace that GitHub sign-in made.
    let good = clerk_token(
        &iss,
        "ins_test",
        json!({"sub": "user_gh", "azp": "https://app.example.com", "sts": "active"}),
    );
    let (status, v) = exchange(good).await;
    assert_eq!(status, 200, "{v}");
    let session = &v["session"];
    assert_eq!(session["person"]["id"], "p-gh-hubot");
    assert_eq!(session["person"]["name"], "Hu Bot");
    assert_eq!(session["workspaceId"], "ws-gh-hubot");
    // The Astra session works like any other.
    let me: Value = http
        .get(format!("{}/v1/me", s.http))
        .bearer_auth(session["token"].as_str().expect("token"))
        .send()
        .await
        .expect("me")
        .json()
        .await
        .expect("json");
    assert_eq!(me["person"]["id"], "p-gh-hubot");

    // Email-only members get a person keyed by their Clerk id.
    let (status, v) = exchange(clerk_token(
        &iss,
        "ins_test",
        json!({"sub": "user_mail", "azp": "https://app.example.com"}),
    ))
    .await;
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["session"]["person"]["id"], "p-ck-user_mail");
    assert_eq!(v["session"]["person"]["initials"], "LP");
    assert_eq!(v["session"]["workspaceId"], "ws-ck-user_mail");

    // Refused: another origin, another issuer, expired, pending session, unknown key, garbage.
    let now = chrono::Utc::now().timestamp();
    for (why, token) in [
        (
            "azp",
            clerk_token(
                &iss,
                "ins_test",
                json!({"sub": "user_mail", "azp": "https://evil.example.com"}),
            ),
        ),
        (
            "iss",
            clerk_token(
                "https://other.clerk.dev",
                "ins_test",
                json!({"sub": "user_mail"}),
            ),
        ),
        (
            "exp",
            clerk_token(
                &iss,
                "ins_test",
                json!({"sub": "user_mail", "exp": now - 120}),
            ),
        ),
        (
            "sts",
            clerk_token(
                &iss,
                "ins_test",
                json!({"sub": "user_mail", "sts": "pending"}),
            ),
        ),
        (
            "kid",
            clerk_token(&iss, "ins_other", json!({"sub": "user_mail"})),
        ),
        (
            "sub",
            clerk_token(&iss, "ins_test", json!({"sub": "../p-gh-someone"})),
        ),
        ("garbage", "not.a.token".to_string()),
    ] {
        let (status, v) = exchange(token).await;
        assert_eq!(
            (status, v["error"].as_str()),
            (401, Some("invalidToken")),
            "{why}"
        );
    }
    // An HS256 token signed with the relay's own secret is not a Clerk token.
    let (own, _) = s
        .state
        .jwt
        .issue("p-gh-hubot", "ws-gh-hubot")
        .expect("issue");
    assert_eq!(exchange(own).await.0, 401);

    // The desktop opens the relay's begin page, which sends the browser on to the web app.
    let no_follow = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("client");
    let verifier = astra_server::auth::random_token(32);
    let challenge = astra_server::auth::pkce_challenge(&verifier);
    let r = no_follow
        .get(begin_url(
            &s.http,
            "http://127.0.0.1:53111/callback",
            &challenge,
        ))
        .send()
        .await
        .expect("begin");
    assert_eq!(r.status(), 303);
    let to = url::Url::parse(r.headers()["location"].to_str().expect("location")).expect("url");
    assert_eq!(to.origin().ascii_serialization(), "https://app.example.com");
    let q: std::collections::HashMap<_, _> = to.query_pairs().into_owned().collect();
    assert_eq!(q["astraHandoff"], "http://127.0.0.1:53111/callback");
    assert_eq!(q["astraChallenge"], challenge);
    let r = no_follow
        .get(begin_url(
            &s.http,
            "https://evil.example.com/cb",
            &challenge,
        ))
        .send()
        .await
        .expect("begin");
    assert_eq!(r.status(), 400);

    // The handoff: a one-time code for a loopback address only, traded in with the PKCE verifier.
    let verifier = astra_server::auth::random_token(32);
    let challenge = astra_server::auth::pkce_challenge(&verifier);
    let token = clerk_token(
        &iss,
        "ins_test",
        json!({"sub": "user_mail", "azp": "https://app.example.com"}),
    );
    let (status, v) = post(
        s.http.clone(),
        "/v1/auth/clerk/handoff",
        json!({"token": token, "redirect": "https://evil.example.com/cb", "challenge": challenge}),
    )
    .await;
    assert_eq!((status, v["error"].as_str()), (400, Some("badRedirect")));
    let (status, v) = post(
        s.http.clone(),
        "/v1/auth/clerk/handoff",
        json!({"token": token, "redirect": "http://127.0.0.1:53111/callback", "challenge": challenge}),
    )
    .await;
    assert_eq!(status, 200, "{v}");
    let url = url::Url::parse(v["url"].as_str().expect("url")).expect("parse");
    assert_eq!(url.host_str(), Some("127.0.0.1"));

    // The phone apps' callback gets a code the same way, and nothing else in that scheme does.
    let app = astra_server::auth::APP_CALLBACK;
    let r = no_follow
        .get(begin_url(&s.http, app, &challenge))
        .send()
        .await
        .expect("begin");
    assert_eq!(r.status(), 303);
    let (status, v) = post(
        s.http.clone(),
        "/v1/auth/clerk/handoff",
        json!({"token": token, "redirect": app, "challenge": challenge}),
    )
    .await;
    assert_eq!(status, 200, "{v}");
    assert!(
        v["url"]
            .as_str()
            .is_some_and(|u| u.starts_with("ai.mindify.astra:/signin?astraCode=")),
        "{v}"
    );
    let (status, _) = post(
        s.http.clone(),
        "/v1/auth/clerk/handoff",
        json!({"token": token, "redirect": "ai.mindify.astra:/other", "challenge": challenge}),
    )
    .await;
    assert_eq!(status, 400);

    let code = url
        .query_pairs()
        .find(|(k, _)| k == "astraCode")
        .map(|(_, v)| v.into_owned())
        .expect("code");
    let (status, v) = post(
        s.http.clone(),
        "/v1/auth/redirect/exchange",
        json!({"code": code, "verifier": verifier}),
    )
    .await;
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["session"]["person"]["id"], "p-ck-user_mail");
}

/// The `plan` entities in a workspace's log, oldest first.
async fn plans_in(s: &Server, workspace: &str) -> Vec<Plan> {
    s.state
        .hub
        .log()
        .since(workspace, 0, 10_000)
        .await
        .expect("log")
        .into_iter()
        .filter_map(|(_, op)| match op.body {
            OpBody::Put {
                entity: Entity::Plan(p),
            } => Some(p),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn memory_backend_stripe_billing_turns_astra_pro_on_and_off() {
    billing_scenario(dev_config()).await;
}

#[tokio::test]
async fn postgres_backend_stripe_billing_turns_astra_pro_on_and_off() {
    let Ok(url) = std::env::var("ASTRA_TEST_DATABASE_URL") else {
        eprintln!("ASTRA_TEST_DATABASE_URL not set; skipping Postgres test");
        return;
    };
    let _db = POSTGRES.lock().await;
    let pool = sqlx::PgPool::connect(&url).await.expect("connect");
    astra_server::pg::migrate(&pool).await.expect("migrate");
    sqlx::query("TRUNCATE subscriptions, ops, nodes, memberships, people, workspaces CASCADE")
        .execute(&pool)
        .await
        .expect("truncate");
    billing_scenario(ServerConfig {
        database_url: Some(url),
        ..dev_config()
    })
    .await;
    let row: (String, Option<String>, String) =
        sqlx::query_as("SELECT person_id, customer_id, tier FROM subscriptions")
            .fetch_one(&pool)
            .await
            .expect("row");
    assert_eq!(
        row,
        ("p-dev-mark".into(), Some("cus_1".into()), "free".into())
    );
}

/// Opens the sync socket and sends `hello`: the first frame's `t` (and `message`), and the close code if it closed.
async fn hello_outcome(s: &Server, ws: &str, token: &str) -> (Value, Option<u16>) {
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello = json!({"t":"hello","workspaceId":ws,"nodeId":"n-probe","cursor":0,"token":token});
    sock.send(Message::Text(hello.to_string().into()))
        .await
        .expect("send");
    let mut first = Value::Null;
    loop {
        match tokio::time::timeout(Duration::from_secs(5), sock.next()).await {
            Ok(Some(Ok(Message::Text(t)))) if first.is_null() => {
                first = serde_json::from_str(&t).expect("json");
                if first["t"] != "error" {
                    return (first, None);
                }
            }
            Ok(Some(Ok(Message::Close(c)))) => return (first, c.map(|c| u16::from(c.code))),
            Ok(Some(Ok(_))) => {}
            _ => return (first, None),
        }
    }
}

/// Where the relay sells Astra Member, only members sync; sign-in and billing stay open so people can subscribe.
#[tokio::test]
async fn sync_is_only_for_astra_members() {
    // Stripe knows of no subscription but the ones the webhook reports below.
    let stripe = wiremock::MockServer::start().await;
    let _none = stripe_lists(&stripe, None, vec![]).await;
    let s = start(ServerConfig {
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            // No sign-up trial: these people start without a membership.
            trial_days: 0,
            api_base: stripe.uri(),
            ..Default::default()
        },
        ..dev_config()
    })
    .await;
    let http = reqwest::Client::new();
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();
    let subscription = |status: &str, created: i64| {
        let event = json!({
            "id": format!("evt_{created}"), "type": "customer.subscription.updated", "created": created,
            "data": {"object": {
                "id": "sub_1", "object": "subscription", "customer": "cus_1", "status": status,
                "cancel_at_period_end": false, "cancel_at": null,
                "metadata": {"astra_person": "p-dev-mark"},
                "items": {"data": [{"price": {"id": "price_pro"}, "current_period_end": 1_798_761_600}]}
            }}
        });
        let body = event.to_string();
        let sig = astra_server::billing::sign(
            "whsec_test",
            body.as_bytes(),
            chrono::Utc::now().timestamp(),
        );
        http.post(format!("{}/v1/billing/webhook", s.http))
            .header("stripe-signature", sig)
            .header("content-type", "application/json")
            .body(body)
            .send()
    };

    // Not a member: the session is good (the HTTP API answers), but the sync socket is refused, with its own code.
    let me = http
        .get(format!("{}/v1/me", s.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("me");
    assert_eq!(me.status(), 200);
    let (frame, code) = hello_outcome(&s, "ws-dev", &token).await;
    assert_eq!(frame, json!({"t": "error", "message": "proRequired"}));
    assert_eq!(code, Some(astra_server::ws::CLOSE_PRO_REQUIRED));
    // A bad token is still `unauthorized`, not a membership matter.
    let (frame, code) = hello_outcome(&s, "ws-dev", "not-a-token").await;
    assert_eq!(frame["message"], "unauthorized");
    assert_eq!(code, Some(astra_server::ws::CLOSE_UNAUTHORIZED));

    // Subscribed: syncing works.
    assert_eq!(
        subscription("active", 100).await.expect("send").status(),
        200
    );
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello =
        json!({"t":"hello","workspaceId":"ws-dev","nodeId":"n-app","cursor":0,"token":token});
    sock.send(Message::Text(hello.to_string().into()))
        .await
        .expect("send");
    assert!(next_frame(&mut sock, "welcome").await.is_some());
    // Someone else, without a subscription, is still refused.
    let other = dev_session(&s, "Lin").await;
    let (frame, _) = hello_outcome(&s, "ws-dev", other["token"].as_str().expect("token")).await;
    assert_eq!(frame["message"], "proRequired");

    // The membership ends: the open connection is told why and closed, and a new one is refused.
    assert_eq!(
        subscription("canceled", 200).await.expect("send").status(),
        200
    );
    let end = next_frame(&mut sock, "error").await.expect("error frame");
    assert_eq!(end["message"], "proRequired");
    assert!(
        next_frame(&mut sock, "welcome").await.is_none(),
        "socket closed"
    );
    let (frame, code) = hello_outcome(&s, "ws-dev", &token).await;
    assert_eq!(frame["message"], "proRequired");
    assert_eq!(code, Some(astra_server::ws::CLOSE_PRO_REQUIRED));
    let _ = s.shutdown.send(true);
}

/// A Stripe subscription to the membership price, tagged with its person as Checkout tags it.
fn member_subscription(id: &str, person: &str, status: &str, period_end: i64) -> Value {
    json!({
        "id": id, "object": "subscription", "customer": format!("cus_{id}"), "status": status,
        "created": 1_700_000_000, "cancel_at_period_end": false, "cancel_at": null,
        "metadata": {"astra_person": person},
        "items": {"data": [{"price": {"id": "price_pro"}, "current_period_end": period_end}]}
    })
}

/// Stripe's subscription search answers `subs` for `person` (for anyone when `None`) while the guard lives.
async fn stripe_lists(
    stripe: &wiremock::MockServer,
    person: Option<&str>,
    subs: Vec<Value>,
) -> wiremock::MockGuard {
    use wiremock::matchers::{header, method, path, query_param};
    let mock = wiremock::Mock::given(method("GET"))
        .and(path("/v1/subscriptions/search"))
        .and(header("authorization", "Bearer sk_test_relay"));
    let mock = match person {
        Some(p) => mock.and(query_param(
            "query",
            format!("metadata[\"astra_person\"]:\"{p}\""),
        )),
        None => mock,
    };
    mock.respond_with(wiremock::ResponseTemplate::new(200).set_body_json(
        json!({"object": "search_result", "data": subs, "has_more": false, "next_page": null}),
    ))
    .mount_as_scoped(stripe)
    .await
}

/// Stripe is the source of truth: someone who paid, or is on the free trial, syncs although no webhook ever
/// reached the relay (a wrong signing secret, a lost delivery), and nobody is sold a second subscription.
#[tokio::test]
async fn memory_backend_someone_who_paid_syncs_without_the_webhook() {
    paid_without_webhook_scenario(dev_config()).await;
}

#[tokio::test]
async fn postgres_backend_someone_who_paid_syncs_without_the_webhook() {
    let Ok(url) = std::env::var("ASTRA_TEST_DATABASE_URL") else {
        eprintln!("ASTRA_TEST_DATABASE_URL not set; skipping Postgres test");
        return;
    };
    let _db = POSTGRES.lock().await;
    let pool = sqlx::PgPool::connect(&url).await.expect("connect");
    astra_server::pg::migrate(&pool).await.expect("migrate");
    sqlx::query("TRUNCATE subscriptions, ops, nodes, memberships, people, workspaces CASCADE")
        .execute(&pool)
        .await
        .expect("truncate");
    paid_without_webhook_scenario(ServerConfig {
        database_url: Some(url),
        ..dev_config()
    })
    .await;
}

async fn paid_without_webhook_scenario(base: ServerConfig) {
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    let stripe = MockServer::start().await;
    let s = start(ServerConfig {
        allowed_origins: Some(vec!["https://app.example.com".into()]),
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            // No sign-up trial: these people start without a membership.
            trial_days: 0,
            api_base: stripe.uri(),
            ..Default::default()
        },
        ..base
    })
    .await;
    let http = reqwest::Client::new();
    let now = chrono::Utc::now().timestamp();
    let week = 7 * 86_400;
    let checkout = |token: &str| {
        http.post(format!("{}/v1/billing/checkout", s.http))
            .bearer_auth(token)
            .json(&json!({"returnUrl": "https://app.example.com/settings"}))
            .send()
    };
    let sessions_started = || async {
        let requests = stripe.received_requests().await.expect("requests");
        requests
            .iter()
            .filter(|r| r.url.path() == "/v1/checkout/sessions")
            .count()
    };
    Mock::given(method("POST"))
        .and(path("/v1/checkout/sessions"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(
                json!({"id": "cs_1", "url": "https://checkout.stripe.com/c/pay/cs_1"}),
            ),
        )
        .mount(&stripe)
        .await;

    // Mark is not a member: refused, and sent to Checkout when he asks.
    let mark = dev_session(&s, "Mark").await["token"]
        .as_str()
        .expect("token")
        .to_string();
    let nothing = stripe_lists(&stripe, Some("p-dev-mark"), vec![]).await;
    let (frame, code) = hello_outcome(&s, "ws-dev", &mark).await;
    assert_eq!(frame["message"], "proRequired");
    assert_eq!(code, Some(astra_server::ws::CLOSE_PRO_REQUIRED));
    assert_eq!(checkout(&mark).await.expect("send").status(), 200);
    assert_eq!(sessions_started().await, 1);
    drop(nothing);

    // He starts the free trial on Stripe's page. The webhook never arrives, but his app's next `hello` (it keeps
    // retrying) finds the subscription at Stripe: he syncs, and his workspace gets the plan.
    let trial = member_subscription("sub_trial", "p-dev-mark", "trialing", now + week);
    let trialing = stripe_lists(&stripe, Some("p-dev-mark"), vec![trial.clone()]).await;
    let (frame, _) = hello_outcome(&s, "ws-dev", &mark).await;
    assert_eq!(frame["t"], "welcome", "{frame}");
    let plan = plans_in(&s, "ws-dev").await.pop().expect("plan");
    assert_eq!(plan.tier, PlanTier::Pro);
    assert!(plan.renews_at.is_some());
    let on_record = s
        .state
        .billing
        .get("p-dev-mark")
        .await
        .expect("billing")
        .expect("subscription");
    assert_eq!(on_record.subscription_id.as_deref(), Some("sub_trial"));
    // The customer is linked too, so the billing portal opens for him.
    assert_eq!(on_record.customer_id.as_deref(), Some("cus_sub_trial"));
    // A member is not sent to Checkout again.
    let r = checkout(&mark).await.expect("send");
    assert_eq!(r.status(), 409);
    assert_eq!(sessions_started().await, 1);
    drop(trialing);

    // Lin paid (an `active` subscription) before the relay heard anything, and presses BECOME A MEMBER again:
    // she is a member already, not charged twice, and syncs.
    let lin = dev_session(&s, "Lin").await["token"]
        .as_str()
        .expect("token")
        .to_string();
    let paid = member_subscription("sub_paid", "p-dev-lin", "active", now + 4 * week);
    let _lin = stripe_lists(&stripe, Some("p-dev-lin"), vec![paid]).await;
    let r = checkout(&lin).await.expect("send");
    assert_eq!(r.status(), 409);
    let v: Value = r.json().await.expect("json");
    assert_eq!(v["error"], "alreadyPro");
    assert_eq!(sessions_started().await, 1);
    let (frame, _) = hello_outcome(&s, "ws-dev", &lin).await;
    assert_eq!(frame["t"], "welcome", "{frame}");

    // Ada's membership ended at Stripe (her period is over, and no renewal or cancellation event came): the next
    // `hello` finds out, and sync is for members again.
    let webhook = |sub: &Value, created: i64| {
        let body = json!({"id": format!("evt_{created}"), "type": "customer.subscription.updated",
            "created": created, "data": {"object": sub}})
        .to_string();
        let sig = astra_server::billing::sign("whsec_test", body.as_bytes(), now);
        http.post(format!("{}/v1/billing/webhook", s.http))
            .header("stripe-signature", sig)
            .header("content-type", "application/json")
            .body(body)
            .send()
    };
    let ada = dev_session(&s, "Ada").await["token"]
        .as_str()
        .expect("token")
        .to_string();
    let lapsed = member_subscription("sub_ada", "p-dev-ada", "active", now - week);
    assert_eq!(webhook(&lapsed, 100).await.expect("send").status(), 200);
    let ended = member_subscription("sub_ada", "p-dev-ada", "canceled", now - week);
    let _ada = stripe_lists(&stripe, Some("p-dev-ada"), vec![ended]).await;
    let (frame, code) = hello_outcome(&s, "ws-dev", &ada).await;
    assert_eq!(frame["message"], "proRequired");
    assert_eq!(code, Some(astra_server::ws::CLOSE_PRO_REQUIRED));

    // Bea's period is over too, but Stripe's search doesn't list her subscription (it can lag): that is no
    // reason to end a membership, and neither is Stripe not answering.
    let bea = dev_session(&s, "Bea").await["token"]
        .as_str()
        .expect("token")
        .to_string();
    let lapsed = member_subscription("sub_bea", "p-dev-bea", "active", now - week);
    assert_eq!(webhook(&lapsed, 100).await.expect("send").status(), 200);
    let _bea = stripe_lists(&stripe, Some("p-dev-bea"), vec![]).await;
    let (frame, _) = hello_outcome(&s, "ws-dev", &bea).await;
    assert_eq!(frame["t"], "welcome", "{frame}");
    let cy = dev_session(&s, "Cy").await["token"]
        .as_str()
        .expect("token")
        .to_string();
    let lapsed = member_subscription("sub_cy", "p-dev-cy", "active", now - week);
    assert_eq!(webhook(&lapsed, 100).await.expect("send").status(), 200);
    let (frame, _) = hello_outcome(&s, "ws-dev", &cy).await;
    assert_eq!(frame["t"], "welcome", "{frame}");
    let _ = s.shutdown.send(true);
}

/// A relay that doesn't sell Astra Member (no Stripe keys) syncs for anyone signed in.
#[tokio::test]
async fn a_relay_without_billing_syncs_for_everyone() {
    let s = start(dev_config()).await;
    let session = dev_session(&s, "Mark").await;
    let (frame, _) = hello_outcome(&s, "ws-dev", session["token"].as_str().expect("token")).await;
    assert_eq!(frame["t"], "welcome");
    let _ = s.shutdown.send(true);
}

/// Checkout, signed webhooks, the portal, the server-only plan, and the desktop's upgrade link.
async fn billing_scenario(base: ServerConfig) {
    use wiremock::matchers::{body_string_contains, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    let stripe = MockServer::start().await;
    // Before Checkout the relay asks Stripe whether the person has a subscription it never heard of: none here.
    let _none = stripe_lists(&stripe, None, vec![]).await;
    let s = start(ServerConfig {
        allowed_origins: Some(vec!["https://app.example.com".into()]),
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            member_pro_price_id: None,
            member_max_price_id: None,
            automatic_tax: true,
            // The sign-up trial has its own test; here the person starts without a membership.
            trial_days: 0,
            portal_configuration: Some("bpc_astra".into()),
            api_base: stripe.uri(),
        },
        ..base
    })
    .await;
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("client");
    let post = |path: &str, body: Value, auth: bool| {
        let mut r = http.post(format!("{}{path}", s.http)).json(&body);
        if auth {
            r = r.bearer_auth(&token);
        }
        r.send()
    };
    let back = json!({"returnUrl": "https://app.example.com/settings"});

    // Checkout needs a session and a return address on an allowed origin.
    let r = post("/v1/billing/checkout", back.clone(), false)
        .await
        .expect("send");
    assert_eq!(r.status(), 401);
    let r = post(
        "/v1/billing/checkout",
        json!({"returnUrl": "https://evil.example.com/"}),
        true,
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 400);

    Mock::given(method("POST"))
        .and(path("/v1/checkout/sessions"))
        .and(header("authorization", "Bearer sk_test_relay"))
        .and(body_string_contains("mode=subscription"))
        .and(body_string_contains(
            "line_items%5B0%5D%5Bprice%5D=price_pro",
        ))
        .and(body_string_contains("client_reference_id=p-dev-mark"))
        .and(body_string_contains(
            "subscription_data%5Bmetadata%5D%5Bastra_person%5D=p-dev-mark",
        ))
        .and(body_string_contains("billing_address_collection=required"))
        .and(body_string_contains("tax_id_collection%5Benabled%5D=true"))
        .and(body_string_contains(
            "phone_number_collection%5Benabled%5D=true",
        ))
        .and(body_string_contains("allow_promotion_codes=true"))
        .and(body_string_contains("payment_method_collection=always"))
        .and(body_string_contains(
            "subscription_data%5Bmetadata%5D%5Bastra_level%5D=sync",
        ))
        // The trial is the relay's own, at sign-up: Checkout never adds one.
        .and(|req: &wiremock::Request| {
            !String::from_utf8_lossy(&req.body).contains("trial_period_days")
        })
        .and(body_string_contains("automatic_tax%5Benabled%5D=true"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(
                json!({"id": "cs_1", "url": "https://checkout.stripe.com/c/pay/cs_1"}),
            ),
        )
        .up_to_n_times(1)
        .expect(1)
        .mount(&stripe)
        .await;
    let r: Value = post("/v1/billing/checkout", back.clone(), true)
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(r["url"], "https://checkout.stripe.com/c/pay/cs_1");

    // The desktop and phone apps come back to the relay's own page instead (their shell opens Stripe's page in
    // the default browser): allowed on the host the request came to, though it is no allowed origin.
    Mock::given(method("POST"))
        .and(path("/v1/checkout/sessions"))
        .and(body_string_contains(
            "success_url=https%3A%2F%2Fsync.example.com%2Fv1%2Fbilling%2Fdone%3FastraBilling%3Dsuccess",
        ))
        .and(body_string_contains(
            "cancel_url=https%3A%2F%2Fsync.example.com%2Fv1%2Fbilling%2Fdone%3FastraBilling%3Dcancelled",
        ))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(
                json!({"id": "cs_app", "url": "https://checkout.stripe.com/c/pay/cs_app"}),
            ),
        )
        .up_to_n_times(1)
        .expect(1)
        .mount(&stripe)
        .await;
    let from_app = |host: &str, return_url: &str| {
        http.post(format!("{}/v1/billing/checkout", s.http))
            .header("host", host)
            .bearer_auth(&token)
            .json(&json!({"returnUrl": return_url}))
            .send()
    };
    let r: Value = from_app(
        "sync.example.com",
        "https://sync.example.com/v1/billing/done",
    )
    .await
    .expect("send")
    .json()
    .await
    .expect("json");
    assert_eq!(r["url"], "https://checkout.stripe.com/c/pay/cs_app");
    // Not that page on another host, and no other page on this one.
    for refused in [
        "https://evil.example.com/v1/billing/done",
        "https://sync.example.com/elsewhere",
    ] {
        let r = from_app("sync.example.com", refused).await.expect("send");
        assert_eq!(r.status(), 400, "{refused}");
        let v: Value = r.json().await.expect("json");
        assert_eq!(v["error"], "badRedirect", "{refused}");
    }

    // No customer yet: nothing to manage.
    let r = post("/v1/billing/portal", back.clone(), true)
        .await
        .expect("send");
    assert_eq!(r.status(), 404);

    let webhook = |event: Value, secret: &str| {
        let body = event.to_string();
        let sig =
            astra_server::billing::sign(secret, body.as_bytes(), chrono::Utc::now().timestamp());
        http.post(format!("{}/v1/billing/webhook", s.http))
            .header("stripe-signature", sig)
            .header("content-type", "application/json")
            .body(body)
            .send()
    };
    let subscription = |status: &str, created: i64, kind: &str| {
        json!({
            "id": format!("evt_{created}"), "type": kind, "created": created,
            "data": {"object": {
                "id": "sub_1", "object": "subscription", "customer": "cus_1", "status": status,
                "cancel_at_period_end": false, "cancel_at": null,
                "metadata": {"astra_person": "p-dev-mark"},
                "items": {"data": [{"price": {"id": "price_pro"}, "current_period_end": 1_798_761_600}]}
            }}
        })
    };

    // Another product's checkout on the same Stripe account (no `astra_person`): not linked to anyone.
    let r = webhook(
        json!({"id": "evt_other", "type": "checkout.session.completed", "created": 90,
            "data": {"object": {"id": "cs_other", "client_reference_id": "cortex-user-9",
                "customer": "cus_other", "subscription": null, "metadata": {}}}}),
        "whsec_test",
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 200);
    assert_eq!(
        s.state.billing.get("cortex-user-9").await.expect("billing"),
        None
    );
    assert_eq!(
        s.state
            .billing
            .person_of("cus_other")
            .await
            .expect("billing"),
        None
    );

    // A forged event (wrong secret) changes nothing.
    let r = webhook(
        subscription("active", 100, "customer.subscription.created"),
        "whsec_wrong",
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 400);
    assert!(plans_in(&s, "ws-dev").await.is_empty());

    // Subscribed: Astra Member, put into the person's workspace by the server.
    let r = webhook(
        subscription("active", 100, "customer.subscription.created"),
        "whsec_test",
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 200);
    let plans = plans_in(&s, "ws-dev").await;
    assert_eq!(
        plans.last(),
        Some(&Plan {
            id: "p-dev-mark".into(),
            person_id: "p-dev-mark".into(),
            tier: PlanTier::Pro,
            renews_at: Some("2027-01-01T00:00:00Z".into()),
            cancel_at_period_end: false,
            level: Some(PlanLevel::Sync),
            trial_ends_at: None,
        })
    );
    let ops = s
        .state
        .hub
        .log()
        .since("ws-dev", 0, 10_000)
        .await
        .expect("log");
    assert!(ops.iter().any(|(_, op)| matches!(
        &op.body,
        OpBody::Put {
            entity: Entity::Plan(_)
        }
    ) && op.actor == "server"));

    // Already Pro: no second checkout; the portal opens for the linked customer.
    let r = post("/v1/billing/checkout", back.clone(), true)
        .await
        .expect("send");
    assert_eq!(r.status(), 409);
    Mock::given(method("POST"))
        .and(path("/v1/billing_portal/sessions"))
        .and(body_string_contains("configuration=bpc_astra"))
        .and(body_string_contains("customer=cus_1"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"url": "https://billing.stripe.com/p/session/1"})),
        )
        .expect(1)
        .mount(&stripe)
        .await;
    let r: Value = post("/v1/billing/portal", back.clone(), true)
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(r["url"], "https://billing.stripe.com/p/session/1");

    // An older event delivered late does not undo the newer state.
    let r = webhook(
        subscription("incomplete", 50, "customer.subscription.updated"),
        "whsec_test",
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 200);
    assert_eq!(plans_in(&s, "ws-dev").await.len(), 1);
    // Nor does the subscription's first, unpaid state when it comes after the paid one from the same second
    // (Stripe sends `created` and `updated` in any order).
    let r = webhook(
        subscription("incomplete", 100, "customer.subscription.created"),
        "whsec_test",
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 200);
    assert_eq!(plans_in(&s, "ws-dev").await.len(), 1);
    let on_record = s.state.billing.get("p-dev-mark").await.expect("billing");
    assert_eq!(on_record.map(|b| b.tier), Some(PlanTier::Pro));

    // A client can never write a plan through the relay, not even its own.
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello =
        json!({"t":"hello","workspaceId":"ws-dev","nodeId":"n-web","cursor":0,"token":token});
    sock.send(Message::Text(hello.to_string().into()))
        .await
        .expect("send");
    assert!(next_frame(&mut sock, "welcome").await.is_some());
    let forged = json!({"id":"01JPLANFORGED0000000000000","hlc":"0001900000000000:000000:n-web",
        "actor":"p-dev-mark","body":{"type":"patch","entityKind":"plan","id":"p-dev-mark",
        "fields":{"tier":"pro"}}});
    sock.send(Message::Text(
        json!({"t":"push","ops":[forged]}).to_string().into(),
    ))
    .await
    .expect("push");
    let err = next_frame(&mut sock, "error").await.expect("error frame");
    assert!(
        err["message"]
            .as_str()
            .expect("message")
            .contains("only the server writes plans")
    );

    // Signing in again puts the plan into the workspace again.
    dev_session(&s, "Mark").await;
    assert_eq!(plans_in(&s, "ws-dev").await.len(), 2);

    // Cancelled: back to free.
    let r = webhook(
        subscription("canceled", 200, "customer.subscription.deleted"),
        "whsec_test",
    )
    .await
    .expect("send");
    assert_eq!(r.status(), 200);
    let last = plans_in(&s, "ws-dev").await.pop().expect("plan");
    assert_eq!(last.tier, PlanTier::Free);
    assert_eq!(last.renews_at, None);

    // Coming back: checkout reuses their Stripe customer and saves the billing details on it for invoices. They
    // have had their trial, so this one is paid from the first day; promotion codes still apply.
    Mock::given(method("POST"))
        .and(path("/v1/checkout/sessions"))
        .and(body_string_contains("customer=cus_1"))
        .and(body_string_contains("allow_promotion_codes=true"))
        .and(|req: &wiremock::Request| {
            !String::from_utf8_lossy(&req.body).contains("trial_period_days")
        })
        .and(body_string_contains("customer_update%5Baddress%5D=auto"))
        .and(body_string_contains("customer_update%5Bname%5D=auto"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(
                json!({"id": "cs_2", "url": "https://checkout.stripe.com/c/pay/cs_2"}),
            ),
        )
        .expect(1)
        .mount(&stripe)
        .await;
    let r: Value = post("/v1/billing/checkout", back.clone(), true)
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(r["url"], "https://checkout.stripe.com/c/pay/cs_2");

    // The desktop app's upgrade link goes to the web app.
    let r = http
        .get(format!("{}/v1/billing/begin?action=upgrade", s.http))
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 303);
    assert_eq!(
        r.headers()["location"],
        "https://app.example.com/settings?astraBilling=upgrade"
    );
    let r = http
        .get(format!("{}/v1/billing/begin?action=steal", s.http))
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 400);

    // The desktop and phone apps send Stripe back to the relay's own page, which says to go back to Astra.
    for (result, says) in [
        ("?astraBilling=success", "Thank you"),
        ("?astraBilling=cancelled", "Nothing was charged"),
        ("", "Go back to Astra"),
        ("?astraBilling=%3Cscript%3E", "All done"),
    ] {
        let r = http
            .get(format!("{}/v1/billing/done{result}", s.http))
            .send()
            .await
            .expect("send");
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["cache-control"], "no-store");
        let page = r.text().await.expect("text");
        assert!(page.contains(says), "{result}: {page}");
        assert!(!page.contains("<script"));
    }
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn billing_without_stripe_is_not_configured() {
    let s = start(dev_config()).await;
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token");
    let http = reqwest::Client::new();
    let r = http
        .post(format!("{}/v1/billing/checkout", s.http))
        .bearer_auth(token)
        .json(&json!({"returnUrl": "http://127.0.0.1:5173/"}))
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 503);
    let body: Value = r.json().await.expect("json");
    assert_eq!(body["error"], "notConfigured");
    let r = http
        .post(format!("{}/v1/billing/webhook", s.http))
        .body("{}")
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 503);
    let _ = s.shutdown.send(true);
}

// ------------------------------------------------------------------------------------- shared workspaces

/// Signs `login` in as GitHub sign-in does: `p-gh-<login>` in their own `ws-gh-<login>`.
async fn github_session(s: &Server, login: &str, name: &str) -> Value {
    let person = Person {
        id: format!("p-gh-{login}"),
        name: name.into(),
        initials: astra_server::auth::initials(name, login),
    };
    let session =
        astra_server::auth::sign_in(&s.state, person, "gh", login, &format!("ws-gh-{login}"))
            .await
            .expect("sign in");
    serde_json::to_value(session).expect("json")
}

async fn post(s: &Server, path: &str, token: Option<&str>, body: Value) -> (u16, Value) {
    let mut req = reqwest::Client::new()
        .post(format!("{}{path}", s.http))
        .json(&body);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let r = req.send().await.expect("send");
    let status = r.status().as_u16();
    (status, r.json().await.unwrap_or(Value::Null))
}

/// True when the relay refuses a hello with this token for `ws` (error frame, close 4401).
async fn hello_refused(s: &Server, ws: &str, token: &str) -> bool {
    hello_refused_for_node(s, ws, token, "n-probe").await
}

async fn hello_refused_for_node(s: &Server, ws: &str, token: &str, node: &str) -> bool {
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello = json!({"t":"hello","workspaceId":ws,"nodeId":node,"cursor":0,"token":token});
    sock.send(Message::Text(hello.to_string().into()))
        .await
        .expect("send");
    while let Some(Ok(m)) = sock.next().await {
        match m {
            Message::Text(t) => {
                let v: Value = serde_json::from_str(&t).expect("json");
                return v["t"] == "error";
            }
            Message::Close(_) => return true,
            _ => {}
        }
    }
    true
}

fn store_for(ws: &str, me: &str) -> Arc<Mutex<Store>> {
    let mut st = Store::open_in_memory().expect("store");
    st.set_identity(ws, me).expect("identity");
    Arc::new(Mutex::new(st))
}

/// Two people who signed in separately (each in their own workspace) share one: an invite, then live sync both
/// ways, including a member who joined while the other was already connected.
async fn shared_workspace_scenario(config: ServerConfig) {
    let s = start(config).await;
    let alice = github_session(&s, "alice", "Alice Ng").await;
    let bob = github_session(&s, "bob", "Bob Ray").await;
    let carol = github_session(&s, "carol", "Carol Wu").await;
    let alice_token = alice["token"].as_str().expect("token").to_string();
    let bob_token = bob["token"].as_str().expect("token").to_string();
    let carol_token = carol["token"].as_str().expect("token").to_string();
    assert_eq!(bob["workspaceId"], "ws-gh-bob");

    // A signed token alone does not establish a current membership.
    let (stale, _) = s.state.jwt.issue("p-gh-bob", "ws-gh-alice").expect("issue");
    assert!(hello_refused(&s, "ws-gh-alice", &stale).await);
    assert!(hello_refused_for_node(&s, "ws-gh-alice", &alice_token, "server").await);

    // Before an invite, Bob cannot reach Alice's workspace.
    assert!(hello_refused(&s, "ws-gh-alice", &bob_token).await);
    let (status, v) = post(
        &s,
        "/v1/workspaces/switch",
        Some(&bob_token),
        json!({"workspaceId": "ws-gh-alice"}),
    )
    .await;
    assert_eq!((status, v), (403, json!({"error": "notMember"})));

    // Alice is online in her workspace, with a mission.
    let alice_store = store_for("ws-gh-alice", "p-gh-alice");
    let alice_node = connect(
        &s,
        alice_store.clone(),
        "n-alice",
        &alice_token,
        "ws-gh-alice",
    );
    let mut alice_clock = HlcClock::new("n-alice");
    let mission_put = Op::new(
        alice_clock.tick(),
        "p-gh-alice",
        OpBody::put(Person {
            id: "p-marker".into(),
            name: "Before Bob".into(),
            initials: "BB".into(),
        }),
    );
    alice_store
        .lock()
        .expect("lock")
        .append(&[mission_put], Origin::Local)
        .expect("append");
    alice_node.handle.notify_local();

    // Alice makes an invite to mission m-1 with watch access.
    let (status, invite) = post(
        &s,
        "/v1/invites",
        Some(&alice_token),
        json!({"missionId": "m-1", "access": "watch"}),
    )
    .await;
    assert_eq!(status, 200, "{invite}");
    assert_eq!(invite["workspaceId"], "ws-gh-alice");
    let code = invite["code"].as_str().expect("code").to_string();
    let (status, _) = post(
        &s,
        "/v1/invites",
        Some(&alice_token),
        json!({"missionId": "m-1", "access": "owner"}),
    )
    .await;
    assert_eq!(status, 400, "owner access can't be given away");

    // Garbage and session tokens are not invites; accepting needs a session.
    for bad in ["garbage", alice_token.as_str()] {
        let (status, v) = post(
            &s,
            "/v1/invites/accept",
            Some(&bob_token),
            json!({"code": bad}),
        )
        .await;
        assert_eq!((status, v), (400, json!({"error": "invalidInvite"})));
    }
    let (status, _) = post(&s, "/v1/invites/accept", None, json!({"code": code})).await;
    assert_eq!(status, 401);

    let body = json!({"code": code});
    assert_eq!(
        post(&s, "/v1/invites/preview", None, body.clone()).await.0,
        401
    );
    assert_eq!(
        post(&s, "/v1/invites/preview", Some(&bob_token), body.clone()).await,
        (
            200,
            json!({"workspaceId": "ws-gh-alice", "inviterId": "p-gh-alice"})
        )
    );
    assert!(hello_refused(&s, "ws-gh-alice", &stale).await);

    // Bob accepts: he gets a session for Alice's workspace.
    let (status, joined) = post(
        &s,
        "/v1/invites/accept",
        Some(&bob_token),
        json!({"code": code}),
    )
    .await;
    assert_eq!(status, 200, "{joined}");
    assert_eq!(joined["joined"], true);
    let shared_session = &joined["session"];
    assert_eq!(shared_session["workspaceId"], "ws-gh-alice");
    assert_eq!(shared_session["person"]["id"], "p-gh-bob");
    let bob_shared = shared_session["token"].as_str().expect("token").to_string();

    // Alice, already connected, sees Bob arrive live, with his mission membership.
    eventually("alice sees bob join", || {
        let st = shared(&alice_store);
        st.people.contains_key("p-gh-bob")
            && st
                .memberships
                .get("m-1:p-gh-bob")
                .is_some_and(|m| m.access == Access::Watch)
    })
    .await;

    // Bob syncs the workspace: he catches up on what was there before him.
    let bob_store = store_for("ws-gh-alice", "p-gh-bob");
    let bob_web = connect(
        &s,
        bob_store.clone(),
        "n-web-bob",
        &bob_shared,
        "ws-gh-alice",
    );
    eventually("bob catches up", || {
        let st = shared(&bob_store);
        st.people
            .get("p-marker")
            .is_some_and(|p| p.name == "Before Bob")
            && st.people.contains_key("p-gh-alice")
    })
    .await;

    // Live, both ways.
    let mut bob_clock = HlcClock::new("n-web-bob");
    let from_bob = Op::new(
        bob_clock.tick(),
        "p-gh-bob",
        OpBody::patch(
            EntityKind::Person,
            "p-marker",
            [("name", json!("Bob was here"))],
        ),
    );
    bob_store
        .lock()
        .expect("lock")
        .append(&[from_bob], Origin::Local)
        .expect("append");
    bob_web.handle.notify_local();
    eventually("alice gets bob's edit", || {
        shared(&alice_store)
            .people
            .get("p-marker")
            .is_some_and(|p| p.name == "Bob was here")
    })
    .await;
    let from_alice = Op::new(
        alice_clock.tick(),
        "p-gh-alice",
        OpBody::patch(EntityKind::Person, "p-marker", [("initials", json!("AB"))]),
    );
    alice_store
        .lock()
        .expect("lock")
        .append(&[from_alice], Origin::Local)
        .expect("append");
    alice_node.handle.notify_local();
    eventually("converged", || {
        let (a, b) = (shared(&alice_store), shared(&bob_store));
        a == b && b.people.get("p-marker").is_some_and(|p| p.initials == "AB")
    })
    .await;

    // Presence crosses too, stamped with the signed-in person.
    bob_web.handle.set_presence(vec![Presence {
        person_id: "spoofed".into(),
        mission_id: Some("m-1".into()),
        activity: "Reading result B".into(),
        at: now_rfc3339(),
    }]);
    eventually("presence", || {
        alice_node
            .host
            .presence
            .lock()
            .expect("lock")
            .iter()
            .any(|p| p.person_id == "p-gh-bob" && p.activity == "Reading result B")
    })
    .await;

    // Bob lists both workspaces and can switch between them; Carol, never invited, cannot get in.
    let r = reqwest::Client::new()
        .get(format!("{}/v1/workspaces", s.http))
        .bearer_auth(&bob_token)
        .send()
        .await
        .expect("send");
    let list: Value = r.json().await.expect("json");
    assert_eq!(list["current"], "ws-gh-bob");
    assert_eq!(
        list["workspaces"],
        json!([
            {"id": "ws-gh-alice", "name": "Alice Ng", "role": "member"},
            {"id": "ws-gh-bob", "name": "Bob Ray", "role": "owner"},
        ])
    );
    let (status, v) = post(
        &s,
        "/v1/workspaces/switch",
        Some(&bob_shared),
        json!({"workspaceId": "ws-gh-bob"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(v["session"]["workspaceId"], "ws-gh-bob");
    assert!(hello_refused(&s, "ws-gh-alice", &carol_token).await);
    let (status, _) = post(
        &s,
        "/v1/workspaces/switch",
        Some(&carol_token),
        json!({"workspaceId": "ws-gh-alice"}),
    )
    .await;
    assert_eq!(status, 403);
    // Carol's token is for her own workspace; she can't mint invites to Alice's.
    let (_, v) = post(&s, "/v1/invites", Some(&carol_token), json!({})).await;
    assert_eq!(v["workspaceId"], "ws-gh-carol");

    for path in ["/v1/invites", "/v1/invites/revoke"] {
        assert_eq!(
            post(&s, path, Some(&bob_shared), json!({})).await,
            (403, json!({"error": "ownerRequired"}))
        );
    }
    let invalid = (400, json!({"error": "invalidInvite"}));
    for path in ["/v1/invites/preview", "/v1/invites/accept"] {
        assert_eq!(
            post(&s, path, Some(&carol_token), body.clone()).await,
            invalid
        );
    }

    // Even the original recipient cannot spend a link twice.
    let head = s.state.hub.log().head("ws-gh-alice").await.expect("head");
    let (status, again) = post(
        &s,
        "/v1/invites/accept",
        Some(&bob_token),
        json!({"code": code}),
    )
    .await;
    assert_eq!((status, again), invalid);
    assert_eq!(
        s.state.hub.log().head("ws-gh-alice").await.expect("head"),
        head
    );
    // Revocation is limited to the owner's current workspace. Issuing a fresh link still works.
    let (_, unused) = post(&s, "/v1/invites", Some(&alice_token), json!({})).await;
    let (_, other) = post(&s, "/v1/invites", Some(&bob_token), json!({})).await;
    assert_eq!(
        post(&s, "/v1/invites/revoke", Some(&alice_token), json!({}))
            .await
            .0,
        200
    );
    for path in ["/v1/invites/preview", "/v1/invites/accept"] {
        assert_eq!(
            post(&s, path, Some(&carol_token), json!({"code":unused["code"]})).await,
            invalid
        );
    }
    assert_eq!(
        post(
            &s,
            "/v1/invites/preview",
            Some(&carol_token),
            json!({"code":other["code"]})
        )
        .await
        .0,
        200
    );
    assert!(!hello_refused(&s, "ws-gh-alice", &bob_shared).await);
    let (_, fresh) = post(&s, "/v1/invites", Some(&alice_token), json!({})).await;
    let (_, existing) = post(
        &s,
        "/v1/invites/accept",
        Some(&alice_token),
        json!({"code":fresh["code"]}),
    )
    .await;
    assert_eq!(existing["joined"], false);
    assert_eq!(
        s.state
            .directory
            .role("ws-gh-alice", "p-gh-alice")
            .await
            .expect("role")
            .as_deref(),
        Some("owner")
    );

    // Two different recipients, one claim. Exercise both storage backends.
    let claim = json!({"code": other["code"]});
    let (one, two) = tokio::join!(
        post(&s, "/v1/invites/accept", Some(&alice_token), claim.clone()),
        post(&s, "/v1/invites/accept", Some(&carol_token), claim.clone())
    );
    let (winner, loser) = if one.0 == 200 { (one, two) } else { (two, one) };
    assert_eq!(winner.0, 200);
    assert_eq!(winner.1["joined"], true);
    assert_eq!(loser, invalid);
    let mut count = 0;
    for person in ["p-gh-alice", "p-gh-carol"] {
        if s.state
            .directory
            .role("ws-gh-bob", person)
            .await
            .expect("role")
            .is_some()
        {
            count += 1;
        }
    }
    assert_eq!(count, 1);
    let _ = s.shutdown.send(true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn memory_backend_members_share_a_workspace_live() {
    shared_workspace_scenario(ServerConfig {
        web_url: Some("https://app.astra.test".into()),
        ..dev_config()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn postgres_backend_members_share_a_workspace_live() {
    let Ok(url) = std::env::var("ASTRA_TEST_DATABASE_URL") else {
        eprintln!("ASTRA_TEST_DATABASE_URL not set; skipping Postgres test");
        return;
    };
    let _db = POSTGRES.lock().await;
    let pool = sqlx::PgPool::connect(&url).await.expect("connect");
    astra_server::pg::migrate(&pool).await.expect("migrate");
    sqlx::query("TRUNCATE ops, nodes, memberships, people, workspaces CASCADE")
        .execute(&pool)
        .await
        .expect("truncate");
    shared_workspace_scenario(ServerConfig {
        database_url: Some(url),
        ..dev_config()
    })
    .await;
}

#[tokio::test]
async fn invite_links_point_at_the_web_app() {
    let s = start(ServerConfig {
        web_url: Some("https://app.astra.test/".into()),
        ..dev_config()
    })
    .await;
    let alice = github_session(&s, "alice", "Alice").await;
    let (status, v) = post(
        &s,
        "/v1/invites",
        alice["token"].as_str(),
        json!({"missionId": null, "access": null}),
    )
    .await;
    assert_eq!(status, 200);
    let code = v["code"].as_str().expect("code");
    assert_eq!(
        v["url"],
        format!("https://app.astra.test/#astraInvite={code}")
    );
    let (status, v) = post(&s, "/v1/invites", None, json!({})).await;
    assert_eq!((status, v), (401, json!({"error": "unauthorized"})));
}

/// A socket that never says hello is closed as unauthorized once `HELLO_TIMEOUT` passes, so idle
/// unauthenticated sockets can't pile up on the relay.
#[tokio::test]
async fn sockets_without_a_hello_are_closed() {
    let s = start(dev_config()).await;
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let started = std::time::Instant::now();
    let limit = astra_server::ws::HELLO_TIMEOUT + Duration::from_secs(5);
    let code = loop {
        match tokio::time::timeout(limit, sock.next()).await {
            Ok(Some(Ok(Message::Close(c)))) => break c.map(|c| u16::from(c.code)),
            Ok(Some(Ok(_))) => {}
            other => panic!("expected a close frame, got {other:?}"),
        }
    };
    assert_eq!(code, Some(astra_server::ws::CLOSE_UNAUTHORIZED));
    assert!(started.elapsed() >= astra_server::ws::HELLO_TIMEOUT);
    let _ = s.shutdown.send(true);
}

/// `ASTRA_DISABLE_INVITES` turns invites off: none can be made, and none made before can be accepted.
#[tokio::test]
async fn invites_can_be_turned_off() {
    let on = start(dev_config()).await;
    let alice = github_session(&on, "alice", "Alice Ng").await;
    let alice_token = alice["token"].as_str().expect("token").to_string();
    let (status, invite) = post(&on, "/v1/invites", Some(&alice_token), json!({})).await;
    assert_eq!(status, 200, "{invite}");
    let code = invite["code"].as_str().expect("code").to_string();
    let _ = on.shutdown.send(true);

    let off = start(ServerConfig {
        disable_invites: true,
        ..dev_config()
    })
    .await;
    let alice = github_session(&off, "alice", "Alice Ng").await;
    let bob = github_session(&off, "bob", "Bob Ray").await;
    let alice_token = alice["token"].as_str().expect("token").to_string();
    let bob_token = bob["token"].as_str().expect("token").to_string();
    let disabled = json!({"error": "invitesDisabled"});
    let made = post(&off, "/v1/invites", Some(&alice_token), json!({})).await;
    assert_eq!(made, (403, disabled.clone()));
    let accepted = post(
        &off,
        "/v1/invites/accept",
        Some(&bob_token),
        json!({"code": code}),
    )
    .await;
    assert_eq!(accepted, (403, disabled));
    let _ = off.shutdown.send(true);
}

// ------------------------------------------------------------------------- credit and the Claude gateway

const RELAY_KEY: &str = "sk-ant-the-relays-own-key";

fn credit_config(anthropic: &str) -> ServerConfig {
    ServerConfig {
        llm: astra_server::llm::LlmConfig {
            api_key: Some(RELAY_KEY.into()),
            api_base: anthropic.into(),
            ..Default::default()
        },
        ..dev_config()
    }
}

fn sse_events(events: &[Value]) -> String {
    events
        .iter()
        .map(|e| {
            format!(
                "event: {}\ndata: {e}\n\n",
                e["type"].as_str().expect("type")
            )
        })
        .collect()
}

/// A whole streamed reply: 300 prompt tokens, 200 of output.
fn streamed_reply() -> String {
    sse_events(&[
        json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant",
            "usage": {"input_tokens": 300, "output_tokens": 1}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Done."}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 200}}),
        json!({"type": "message_stop"}),
    ])
}

/// What had streamed of a reply that never finished, as one text.
const CUT_TEXT: &str = "This reply stops before the provider reports its final token counts.";

fn cut_reply() -> String {
    sse_events(&[
        json!({"type": "message_start", "message": {"id": "msg_2", "role": "assistant",
            "usage": {"input_tokens": 300, "output_tokens": 1}}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": CUT_TEXT}}),
    ])
}

fn plain_reply() -> Value {
    json!({
        "id": "msg_0", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
        "content": [{"type": "text", "text": "Hello."}], "stop_reason": "end_turn",
        "usage": {
            "input_tokens": 1000, "output_tokens": 500,
            "cache_read_input_tokens": 2000, "cache_creation_input_tokens": 400,
            "cache_creation": {"ephemeral_5m_input_tokens": 400, "ephemeral_1h_input_tokens": 0},
        },
    })
}

/// 1000 × $2 + 500 × $10 + 2000 × $0.10 + 400 × $2.50, per million tokens.
const PLAIN_COST: i64 = 2_000 + 5_000 + 200 + 1_000;
/// 300 × $2 + 200 × $10, per million tokens.
const STREAMED_COST: i64 = 600 + 2_000;

/// A stand-in for Anthropic. The default model answers (plainly, or as a stream when asked to), the large one
/// stops mid-stream, and the small one is overloaded.
async fn fake_anthropic() -> wiremock::MockServer {
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .and(body_string_contains("claude-sonnet-5-5"))
        .and(body_string_contains("\"stream\":true"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("request-id", "req_stream")
                .set_body_raw(streamed_reply(), "text/event-stream"),
        )
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .and(body_string_contains("claude-sonnet-5-5"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("request-id", "req_plain")
                .insert_header("anthropic-ratelimit-requests-remaining", "49")
                .set_body_json(plain_reply()),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .and(body_string_contains("claude-opus-5-5"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(cut_reply(), "text/event-stream"))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .and(body_string_contains("claude-haiku-5-5"))
        .respond_with(
            ResponseTemplate::new(529)
                .insert_header("retry-after", "7")
                .set_body_json(
                    json!({"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}),
                ),
        )
        .mount(&server)
        .await;
    server
}

async fn credit_of(s: &Server, token: &str) -> (u16, Value) {
    let r = reqwest::Client::new()
        .get(format!("{}/v1/credit", s.http))
        .bearer_auth(token)
        .send()
        .await
        .expect("send");
    let status = r.status().as_u16();
    (status, r.json().await.unwrap_or(Value::Null))
}

async fn gateway_token(s: &Server, session: &str) -> String {
    let (status, body) = post(s, "/v1/llm/token", Some(session), json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert!(body["expiresAt"].as_str().is_some_and(|t| t.ends_with('Z')));
    body["token"].as_str().expect("token").to_string()
}

fn ask(model: &str, stream: bool) -> Value {
    json!({
        "model": model, "max_tokens": 128_000, "stream": stream,
        "system": "You are a coding agent.",
        "messages": [{"role": "user", "content": "Add a health check."}],
        "tools": [{"name": "read", "description": "Read a file.", "input_schema": {"type": "object"}}],
        "thinking": {"type": "adaptive"},
        "metadata": {"user_id": "set-by-the-caller"},
    })
}

/// One request to the gateway, with the token where an Anthropic key goes.
async fn call(s: &Server, token: &str, body: &Value) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{}/v1/llm/anthropic/v1/messages?beta=true", s.http))
        .header("x-api-key", token)
        .header("anthropic-version", "2023-06-01")
        .header("anthropic-beta", "interleaved-thinking-2025-05-14")
        .json(body)
        .send()
        .await
        .expect("send")
}

/// Waits for the balance to become `micros`: a streamed reply is charged just after its last byte.
async fn balance_becomes(s: &Server, session: &str, micros: i64) -> Value {
    let mut last = Value::Null;
    for _ in 0..400 {
        last = credit_of(s, session).await.1;
        if last["balanceMicros"] == json!(micros) {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("the balance never became {micros}: {last}");
}

fn member_of(person: &str) -> astra_server::billing::Subscription {
    astra_server::billing::Subscription {
        person_id: person.into(),
        customer_id: None,
        subscription_id: Some("sub_1".into()),
        tier: PlanTier::Pro,
        renews_at: None,
        cancel_at_period_end: false,
        level: None,
        trial_ends_at: None,
        event_at: 1,
    }
}

fn charge_of(person: &str, micros: i64) -> astra_server::llm::UsageRecord {
    astra_server::llm::UsageRecord {
        id: format!("test-{person}-{micros}"),
        person_id: person.into(),
        model: "claude-sonnet-5-5".into(),
        usage: Default::default(),
        cost_micros: micros,
        member_micros: 0,
        estimated: false,
    }
}

#[tokio::test]
async fn memory_backend_credit_pays_for_the_gateway() {
    let anthropic = fake_anthropic().await;
    credit_scenario(credit_config(&anthropic.uri()), &anthropic).await;
}

#[tokio::test]
async fn postgres_backend_credit_pays_for_the_gateway() {
    let Ok(url) = std::env::var("ASTRA_TEST_DATABASE_URL") else {
        eprintln!("ASTRA_TEST_DATABASE_URL not set; skipping Postgres test");
        return;
    };
    let _db = POSTGRES.lock().await;
    let pool = sqlx::PgPool::connect(&url).await.expect("connect");
    astra_server::pg::migrate(&pool).await.expect("migrate");
    sqlx::query(
        "TRUNCATE credit_accounts, credit_usage, credit_days, subscriptions, ops, nodes, memberships, people,
             workspaces CASCADE",
    )
    .execute(&pool)
    .await
    .expect("truncate");
    let anthropic = fake_anthropic().await;
    credit_scenario(
        ServerConfig {
            database_url: Some(url),
            ..credit_config(&anthropic.uri())
        },
        &anthropic,
    )
    .await;
    let rows: Vec<(String, i64, i64, bool)> = sqlx::query_as(
        "SELECT model, cost_micros, member_micros, estimated FROM credit_usage
         WHERE person_id = 'p-dev-mark' ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .expect("rows");
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0], ("claude-sonnet-5-5".into(), PLAIN_COST, 0, false));
    assert!(rows[2].3, "the cut-off reply is marked as estimated");
    assert_eq!(
        rows[3].2, PLAIN_COST,
        "a member's request is paid from the allowance"
    );
    let (day_total,): (i64,) =
        sqlx::query_as("SELECT COALESCE(SUM(grant_micros), 0)::BIGINT FROM credit_days")
            .fetch_one(&pool)
            .await
            .expect("days");
    assert_eq!(day_total, rows[0].1 + rows[1].1 + rows[2].1 + 4_999_900);
}

async fn credit_scenario(config: ServerConfig, anthropic: &wiremock::MockServer) {
    use astra_server::llm;
    let s = start(config).await;
    let http = reqwest::Client::new();
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    let grant = 5_000_000;

    // Anyone can ask what the relay offers; a balance needs a session.
    let offer: Value = http
        .get(format!("{}/v1/credit/offer", s.http))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(offer["enabled"], true);
    assert_eq!(offer["grantMicros"], grant);
    assert_eq!(offer["memberMonthlyMicros"], grant);
    let r = http
        .get(format!("{}/v1/credit", s.http))
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 401);
    let (status, credit) = credit_of(&s, session).await;
    assert_eq!(status, 200);
    assert_eq!(
        credit,
        json!({
            "enabled": true, "balanceMicros": grant, "grantedMicros": grant, "usedMicros": 0,
            "member": null, "paused": false,
            "models": [
                {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "default": true},
                {"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "default": false},
                {"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5", "default": false},
            ],
        })
    );

    // The gateway token is not a session, and a session is not a gateway token.
    let (status, _) = post(&s, "/v1/llm/token", None, json!({})).await;
    assert_eq!(status, 401);
    let token = gateway_token(&s, session).await;
    let r = http
        .get(format!("{}/v1/me", s.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 401);
    assert_eq!(credit_of(&s, &token).await.0, 401);
    assert_eq!(
        post(&s, "/v1/llm/token", Some(&token), json!({})).await.0,
        401
    );
    assert!(hello_refused(&s, "ws-dev", &token).await);
    for bad in [session, "not-a-token", ""] {
        let r = call(&s, bad, &ask("claude-sonnet-5-5", false)).await;
        assert_eq!(r.status(), 401);
        let body: Value = r.json().await.expect("json");
        assert_eq!(body["type"], "error");
        assert_eq!(body["error"]["type"], "authentication_error");
    }
    assert_eq!(
        anthropic.received_requests().await.expect("requests").len(),
        0
    );

    // A plain request: the reply comes back as it was, and costs what the provider charges for it.
    let r = call(&s, &token, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["request-id"], "req_plain");
    assert!(
        r.headers()
            .get("anthropic-ratelimit-requests-remaining")
            .is_none()
    );
    assert_eq!(r.json::<Value>().await.expect("json"), plain_reply());
    let credit = balance_becomes(&s, session, grant - PLAIN_COST).await;
    assert_eq!(credit["usedMicros"], PLAIN_COST);

    // What went upstream: the relay's key and never the caller's token, the caller's version and feature flags,
    // an output limit the relay chose, and an id that says nothing about the person.
    let sent = anthropic.received_requests().await.expect("requests");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].headers["x-api-key"], RELAY_KEY);
    assert!(sent[0].headers.get("authorization").is_none());
    assert_eq!(sent[0].headers["anthropic-version"], "2023-06-01");
    assert_eq!(
        sent[0].headers["anthropic-beta"],
        "interleaved-thinking-2025-05-14"
    );
    assert_eq!(sent[0].url.query(), Some("beta=true"));
    assert!(!String::from_utf8_lossy(&sent[0].body).contains(&token));
    let upstream: Value = serde_json::from_slice(&sent[0].body).expect("json");
    assert_eq!(upstream["max_tokens"], llm::MAX_OUTPUT_TOKENS);
    let user_id = upstream["metadata"]["user_id"].as_str().expect("user id");
    assert!(
        user_id.starts_with("astra_") && !user_id.contains("mark"),
        "{user_id}"
    );
    assert_eq!(upstream["tools"], ask("claude-sonnet-5-5", false)["tools"]);
    assert_eq!(upstream["thinking"], json!({"type": "adaptive"}));

    // A streamed request, with the token as a bearer: every byte is passed on, and the counts at its end are charged.
    let r = http
        .post(format!("{}/v1/llm/anthropic/v1/messages", s.http))
        .bearer_auth(&token)
        .json(&ask("claude-sonnet-5-5", true))
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "text/event-stream");
    assert_eq!(r.text().await.expect("text"), streamed_reply());
    balance_becomes(&s, session, grant - PLAIN_COST - STREAMED_COST).await;
    let sent = anthropic.received_requests().await.expect("requests");
    assert_eq!(
        sent[1].headers["anthropic-version"],
        llm::DEFAULT_ANTHROPIC_VERSION
    );
    assert_eq!(sent[1].url.query(), None);

    // A reply that stops before its final counts is charged for its prompt and what had streamed.
    let r = call(&s, &token, &ask("claude-opus-5-5", true)).await;
    assert_eq!(r.status(), 200);
    assert_eq!(r.text().await.expect("text"), cut_reply());
    let cut_cost = (300 * 4_000 + CUT_TEXT.len().div_ceil(3) as i64 * 20_000) / 1_000;
    let spent = PLAIN_COST + STREAMED_COST + cut_cost;
    balance_becomes(&s, session, grant - spent).await;

    // The provider's own errors come back as they are and cost nothing.
    let r = call(&s, &token, &ask("claude-haiku-5-5", false)).await;
    assert_eq!(r.status(), 529);
    assert_eq!(r.headers()["retry-after"], "7");
    let body: Value = r.json().await.expect("json");
    assert_eq!(body["error"]["type"], "overloaded_error");
    // Requests the meter can't price never leave the relay.
    let mut fast = ask("claude-sonnet-5-5", false);
    fast["speed"] = json!("fast");
    let mut searching = ask("claude-sonnet-5-5", false);
    searching["tools"] = json!([{"type": "web_search_20260318", "name": "web_search"}]);
    for refused in [ask("claude-fable-5-2", false), fast, searching] {
        let r = call(&s, &token, &refused).await;
        assert_eq!(r.status(), 400);
        let body: Value = r.json().await.expect("json");
        assert_eq!(body["error"]["type"], "invalid_request_error");
    }
    let r = http
        .post(format!("{}/v1/llm/anthropic/v1/messages", s.http))
        .header("x-api-key", &token)
        .body("not json")
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 400);
    assert_eq!(
        anthropic.received_requests().await.expect("requests").len(),
        4
    );
    assert_eq!(
        credit_of(&s, session).await.1["balanceMicros"],
        grant - spent
    );
    // Nothing is left set aside once the requests are over.
    assert_eq!(s.state.llm.inflight.of("p-dev-mark"), (0, 0));

    let usage = s.state.credit.usage("p-dev-mark").await.expect("usage");
    assert_eq!(
        usage
            .iter()
            .map(|u| (u.model.as_str(), u.cost_micros, u.estimated))
            .collect::<Vec<_>>(),
        [
            ("claude-sonnet-5-5", PLAIN_COST, false),
            ("claude-sonnet-5-5", STREAMED_COST, false),
            ("claude-opus-5-5", cut_cost, true),
        ]
    );

    // An Astra Member has an allowance for the month, spent before the grant.
    assert!(
        s.state
            .billing
            .record(&member_of("p-dev-mark"))
            .await
            .expect("record")
    );
    let now = chrono::Utc::now();
    let period = llm::period_of(now);
    let (_, credit) = credit_of(&s, session).await;
    assert_eq!(credit["balanceMicros"], grant - spent + grant);
    assert_eq!(
        credit["member"],
        json!({
            "period": period, "grantedMicros": grant, "usedMicros": 0,
            "resetsAt": llm::next_period_start(now).to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        })
    );
    let r = call(&s, &token, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 200);
    let credit = balance_becomes(&s, session, grant - spent + grant - PLAIN_COST).await;
    assert_eq!(credit["member"]["usedMicros"], PLAIN_COST);
    assert_eq!(credit["usedMicros"], spent);
    // What was left of an earlier month is not carried over: a new month starts whole.
    s.state
        .credit
        .open_member_period("p-dev-mark", "2000-01", 7)
        .await
        .expect("open");
    let (_, credit) = credit_of(&s, session).await;
    assert_eq!(credit["member"]["period"], period);
    assert_eq!(credit["member"]["grantedMicros"], grant);
    assert_eq!(credit["member"]["usedMicros"], 0);

    // Someone with almost nothing left is told so, in the provider's error shape, before anything is sent.
    let lin = dev_session(&s, "Lin").await;
    let lin_session = lin["token"].as_str().expect("token");
    assert_eq!(credit_of(&s, lin_session).await.1["balanceMicros"], grant);
    s.state
        .credit
        .debit(
            &charge_of("p-dev-lin", grant - 100),
            None,
            &llm::day_of(now),
        )
        .await
        .expect("debit");
    assert_eq!(credit_of(&s, lin_session).await.1["balanceMicros"], 100);
    let lin_token = gateway_token(&s, lin_session).await;
    let before = anthropic.received_requests().await.expect("requests").len();
    let r = call(&s, &lin_token, &ask("claude-sonnet-5-5", true)).await;
    assert_eq!(r.status(), 402);
    assert_eq!(
        r.json::<Value>().await.expect("json"),
        json!({"type": "error", "error": {"type": "billing_error", "message": llm::USED_UP}})
    );
    assert_eq!(
        anthropic.received_requests().await.expect("requests").len(),
        before
    );
    // Mark's balance is his own.
    assert_eq!(
        credit_of(&s, session).await.1["balanceMicros"],
        grant - spent + grant
    );
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn the_output_limit_follows_the_balance() {
    let anthropic = fake_anthropic().await;
    let s = start(credit_config(&anthropic.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    let token = gateway_token(&s, session).await;
    let grant = 5_000_000;
    credit_of(&s, session).await;
    // Twenty cents left: the prompt is set aside first, and the rest buys output at $10 a million tokens.
    s.state
        .credit
        .debit(
            &charge_of("p-dev-mark", grant - 200_000),
            None,
            &astra_server::llm::day_of(chrono::Utc::now()),
        )
        .await
        .expect("debit");
    let body = ask("claude-sonnet-5-5", false);
    let r = call(&s, &token, &body).await;
    assert_eq!(r.status(), 200);
    let sent = anthropic.received_requests().await.expect("requests");
    let upstream: Value = serde_json::from_slice(&sent[0].body).expect("json");
    let prompt_tokens = serde_json::to_vec(&body).expect("json").len() as i64 / 3;
    assert_eq!(
        upstream["max_tokens"],
        (200_000_000 - prompt_tokens * 2_000) / 10_000
    );
    assert!(upstream["max_tokens"].as_i64().expect("n") < astra_server::llm::MAX_OUTPUT_TOKENS);
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn the_daily_budget_pauses_grants_but_not_allowances() {
    let anthropic = fake_anthropic().await;
    let mut config = credit_config(&anthropic.uri());
    config.llm.daily_budget_micros = Some(PLAIN_COST);
    let s = start(config).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    let token = gateway_token(&s, session).await;
    let grant = 5_000_000;

    // The first request of the day fits the budget; with it the budget is spent.
    assert_eq!(credit_of(&s, session).await.1["paused"], false);
    let r = call(&s, &token, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 200);
    let credit = balance_becomes(&s, session, grant - PLAIN_COST).await;
    assert_eq!(credit["paused"], true);
    let r = call(&s, &token, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 402);
    let body: Value = r.json().await.expect("json");
    assert_eq!(body["error"]["message"], astra_server::llm::PAUSED);
    assert_eq!(
        anthropic.received_requests().await.expect("requests").len(),
        1
    );

    // A member's allowance is paid for, so it still works, and the grant is left alone.
    assert!(
        s.state
            .billing
            .record(&member_of("p-dev-mark"))
            .await
            .expect("record")
    );
    let (_, credit) = credit_of(&s, session).await;
    assert_eq!(credit["paused"], false);
    let r = call(&s, &token, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 200);
    let credit = balance_becomes(&s, session, grant - PLAIN_COST + grant - PLAIN_COST).await;
    assert_eq!(credit["usedMicros"], PLAIN_COST);
    assert_eq!(credit["member"]["usedMicros"], PLAIN_COST);
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn credit_without_a_provider_key_is_not_configured() {
    let s = start(dev_config()).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    let offer: Value = reqwest::Client::new()
        .get(format!("{}/v1/credit/offer", s.http))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(
        offer,
        json!({
            "enabled": false, "grantMicros": 0, "memberMonthlyMicros": 0, "models": [], "astraAgent": false,
            "decisions": false,
            "levels": {"sync": {"monthlyMicros": 0}, "pro": {"monthlyMicros": 0}, "max": {"monthlyMicros": 0}},
        })
    );
    assert_eq!(
        credit_of(&s, session).await,
        (503, json!({"error": "notConfigured"}))
    );
    assert_eq!(
        post(&s, "/v1/llm/token", Some(session), json!({})).await,
        (503, json!({"error": "notConfigured"}))
    );
    let r = call(&s, session, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 503);
    let body: Value = r.json().await.expect("json");
    assert_eq!(body["error"]["type"], "api_error");
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn a_refused_relay_key_is_not_shown_to_the_caller() {
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let anthropic = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(401).set_body_json(
            json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}),
        ))
        .mount(&anthropic)
        .await;
    let s = start(credit_config(&anthropic.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    let token = gateway_token(&s, session).await;
    let r = call(&s, &token, &ask("claude-sonnet-5-5", false)).await;
    assert_eq!(r.status(), 502);
    let text = r.text().await.expect("text");
    assert!(
        text.contains("api_error") && !text.contains("x-api-key"),
        "{text}"
    );
    assert_eq!(credit_of(&s, session).await.1["balanceMicros"], 5_000_000);
    assert_eq!(s.state.llm.inflight.of("p-dev-mark"), (0, 0));
    let _ = s.shutdown.send(true);
}

// ------------------------------------------------------------------------------- Astra Agent on Astra Cloud

const VIORANT_KEY: &str = "vio-relay-run-key-0000";

fn agent_config(viorant: &str) -> ServerConfig {
    ServerConfig {
        agent: astra_server::agent::AgentConfig {
            run_key: Some(VIORANT_KEY.into()),
            endpoint: viorant.into(),
            daily_runs: None,
        },
        ..dev_config()
    }
}

async fn agent_run(s: &Server, token: Option<&str>, body: Value) -> (u16, Value) {
    post(s, "/v1/agent/run", token, body).await
}

async fn agent_get(s: &Server, token: Option<&str>) -> (u16, Value) {
    let mut req = reqwest::Client::new().get(format!("{}/v1/agent", s.http));
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let r = req.send().await.expect("send");
    (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
}

/// The relay runs Astra Agent with its own key, at its own endpoint, for whoever is signed in; a request
/// carries only the task.
#[tokio::test]
async fn astra_agent_runs_on_the_relays_key() {
    use wiremock::matchers::{body_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let viorant = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(header(
            "authorization",
            format!("Bearer {VIORANT_KEY}").as_str(),
        ))
        .and(body_json(json!({"task": "Benchmark dynamic routing"})))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"outputs": {"result": "12% faster"}})),
        )
        .expect(1)
        .mount(&viorant)
        .await;
    Mock::given(method("POST"))
        .and(path("/run"))
        .and(body_json(json!({"task": "fail"})))
        .respond_with(ResponseTemplate::new(500).set_body_string(format!("bad key {VIORANT_KEY}")))
        .mount(&viorant)
        .await;
    let s = start(agent_config(&viorant.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");

    // Anyone can see that it is offered; nothing says where it runs.
    let offer: Value = reqwest::Client::new()
        .get(format!("{}/v1/credit/offer", s.http))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(offer["astraAgent"], true);
    assert!(!offer.to_string().contains(&viorant.uri()));

    assert_eq!(
        agent_get(&s, None).await,
        (401, json!({"error": "unauthorized"}))
    );
    assert_eq!(
        agent_get(&s, Some(session)).await,
        (200, json!({"enabled": true}))
    );
    assert_eq!(
        agent_run(&s, None, json!({"task": "x"})).await,
        (401, json!({"error": "unauthorized"}))
    );
    for bad in [
        json!({}),
        json!({"task": ""}),
        json!({"task": "   "}),
        json!({"task": 3}),
    ] {
        assert_eq!(
            agent_run(&s, Some(session), bad).await,
            (400, json!({"error": "badRequest"}))
        );
    }
    let long = "x".repeat(astra_server::agent::MAX_TASK_BYTES + 1);
    assert_eq!(
        agent_run(&s, Some(session), json!({"task": long})).await.0,
        400
    );

    // A run: the agent's reply comes back as it was. An endpoint in the request changes nothing.
    assert_eq!(
        agent_run(
            &s,
            Some(session),
            json!({"task": "Benchmark dynamic routing", "endpoint": "https://evil.example"})
        )
        .await,
        (200, json!({"outputs": {"result": "12% faster"}}))
    );
    // The agent's error is passed on, without the key.
    let (status, body) = agent_run(&s, Some(session), json!({"task": "fail"})).await;
    assert_eq!(status, 502);
    assert_eq!(body["error"], "upstream");
    assert_eq!(body["status"], 500);
    assert_eq!(body["detail"], "bad key ***");
    assert!(!body.to_string().contains(VIORANT_KEY));
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn astra_agent_without_a_run_key_is_not_configured() {
    let s = start(dev_config()).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    assert_eq!(
        agent_get(&s, Some(session)).await,
        (503, json!({"error": "notConfigured"}))
    );
    assert_eq!(
        agent_run(&s, Some(session), json!({"task": "go"})).await,
        (503, json!({"error": "notConfigured"}))
    );
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn astra_agent_caps_the_days_runs() {
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let viorant = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"output": "ok"})))
        .mount(&viorant)
        .await;
    let mut config = agent_config(&viorant.uri());
    config.agent.daily_runs = Some(1);
    let s = start(config).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    assert_eq!(
        agent_run(&s, Some(session), json!({"task": "one"})).await.0,
        200
    );
    assert_eq!(
        agent_run(&s, Some(session), json!({"task": "two"})).await,
        (429, json!({"error": "dailyLimit"}))
    );
    let _ = s.shutdown.send(true);
}

/// Where the relay sells Astra Member, Astra Agent comes with it, the free trial included.
#[tokio::test]
async fn astra_agent_is_for_members_and_the_trial() {
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let viorant = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"output": "ok"})))
        .mount(&viorant)
        .await;
    let stripe = MockServer::start().await;
    let _none = stripe_lists(&stripe, None, vec![]).await;
    let s = start(ServerConfig {
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            // No sign-up trial here, so the person starts without a membership; that trial has its own test.
            trial_days: 0,
            api_base: stripe.uri(),
            ..Default::default()
        },
        ..agent_config(&viorant.uri())
    })
    .await;
    let http = reqwest::Client::new();
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();

    assert_eq!(
        agent_get(&s, Some(&token)).await,
        (403, json!({"error": "proRequired"}))
    );
    assert_eq!(
        agent_run(&s, Some(&token), json!({"task": "go"})).await,
        (403, json!({"error": "proRequired"}))
    );

    // The free trial starts.
    let created = chrono::Utc::now().timestamp();
    let event = json!({
        "id": format!("evt_{created}"), "type": "customer.subscription.updated", "created": created,
        "data": {"object": {
            "id": "sub_1", "object": "subscription", "customer": "cus_1", "status": "trialing",
            "cancel_at_period_end": false, "cancel_at": null,
            "metadata": {"astra_person": "p-dev-mark"},
            "items": {"data": [{"price": {"id": "price_pro"}, "current_period_end": 1_798_761_600}]}
        }}
    });
    let body = event.to_string();
    let sig = astra_server::billing::sign("whsec_test", body.as_bytes(), created);
    let r = http
        .post(format!("{}/v1/billing/webhook", s.http))
        .header("stripe-signature", sig)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .expect("webhook");
    assert!(r.status().is_success(), "{}", r.status());

    assert_eq!(
        agent_get(&s, Some(&token)).await,
        (200, json!({"enabled": true}))
    );
    assert_eq!(
        agent_run(&s, Some(&token), json!({"task": "go"})).await,
        (200, json!({"output": "ok"}))
    );
    let _ = s.shutdown.send(true);
}

/// A Stripe subscription at `price`, tagged with its person as Checkout tags it.
fn priced_subscription(id: &str, person: &str, price: &str, period_end: i64) -> Value {
    json!({
        "id": id, "object": "subscription", "customer": format!("cus_{id}"), "status": "active",
        "created": 1_700_000_000, "cancel_at_period_end": false, "cancel_at": null,
        "metadata": {"astra_person": person},
        "items": {"data": [{"price": {"id": price}, "current_period_end": period_end}]}
    })
}

/// Signing up starts a 7-day trial of Sync with no card: syncing and the Astra agent work at once. Subscribing
/// during it keeps the days left; Pro and Max come with larger monthly credit; a trial is once per person, and
/// its end stops syncing.
#[tokio::test]
async fn signing_up_starts_a_no_card_trial_and_levels_set_the_allowance() {
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    let stripe = MockServer::start().await;
    let _none = stripe_lists(&stripe, None, vec![]).await;
    let s = start(ServerConfig {
        allowed_origins: Some(vec!["https://app.example.com".into()]),
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_sync".into()),
            member_pro_price_id: Some("price_pro20".into()),
            member_max_price_id: None,
            api_base: stripe.uri(),
            ..Default::default()
        },
        llm: astra_server::llm::LlmConfig {
            api_key: Some(RELAY_KEY.into()),
            api_base: "http://127.0.0.1:9".into(),
            ..Default::default()
        },
        // Astra Agent on Astra Cloud: the check below never starts a run, so nothing listens here.
        ..agent_config("http://127.0.0.1:9")
    })
    .await;

    // What is on offer, before anyone signs in: Sync and Pro (Max has no price here), and a 7-day trial of Sync.
    let offer: Value = reqwest::get(format!("{}/v1/billing/offer", s.http))
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(
        offer,
        json!({"enabled": true, "levels": ["sync", "pro"], "trialDays": 7, "trialLevel": "sync"})
    );
    let credit_offer: Value = reqwest::get(format!("{}/v1/credit/offer", s.http))
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(credit_offer["levels"]["sync"]["monthlyMicros"], 5_000_000);
    assert_eq!(credit_offer["levels"]["pro"]["monthlyMicros"], 15_000_000);
    assert_eq!(credit_offer["levels"]["max"]["monthlyMicros"], 90_000_000);

    // Signing up: the trial starts, and its plan is in the workspace.
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();
    let plan = plans_in(&s, "ws-dev").await.pop().expect("plan");
    assert_eq!(plan.tier, PlanTier::Pro);
    assert_eq!(plan.level, Some(PlanLevel::Sync));
    assert!(
        plan.cancel_at_period_end,
        "a trial ends unless they subscribe"
    );
    let ends =
        chrono::DateTime::parse_from_rfc3339(plan.trial_ends_at.as_deref().expect("trial end"))
            .expect("time")
            .timestamp();
    let week = 7 * 86_400;
    assert!((ends - chrono::Utc::now().timestamp() - week).abs() < 60);
    assert_eq!(plan.renews_at, plan.trial_ends_at);

    // Syncing works on the trial; the trial spends the one-time grant and has no monthly allowance.
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello =
        json!({"t":"hello","workspaceId":"ws-dev","nodeId":"n-app","cursor":0,"token":token});
    sock.send(Message::Text(hello.to_string().into()))
        .await
        .expect("send");
    assert!(next_frame(&mut sock, "welcome").await.is_some());
    let (status, credit) = credit_of(&s, &token).await;
    assert_eq!(status, 200, "{credit}");
    assert_eq!(credit["member"], Value::Null);
    assert_eq!(credit["balanceMicros"], 5_000_000);
    // Astra Agent comes with the trial.
    assert_eq!(
        agent_get(&s, Some(&token)).await,
        (200, json!({"enabled": true}))
    );

    // Signing in again does not start a second trial.
    dev_session(&s, "Mark").await;
    let again = plans_in(&s, "ws-dev").await.pop().expect("plan");
    assert_eq!(again.trial_ends_at, plan.trial_ends_at);

    // Subscribing to Pro during the trial: the first payment waits for the trial's end.
    let checkout = |level: Option<&str>| {
        let mut body = json!({"returnUrl": "https://app.example.com/settings"});
        if let Some(l) = level {
            body["level"] = json!(l);
        }
        reqwest::Client::new()
            .post(format!("{}/v1/billing/checkout", s.http))
            .bearer_auth(&token)
            .json(&body)
            .send()
    };
    Mock::given(method("POST"))
        .and(path("/v1/checkout/sessions"))
        .and(body_string_contains(
            "line_items%5B0%5D%5Bprice%5D=price_pro20",
        ))
        .and(body_string_contains(
            "subscription_data%5Bmetadata%5D%5Bastra_level%5D=pro",
        ))
        .and(body_string_contains(format!(
            "subscription_data%5Btrial_end%5D={ends}"
        )))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(
                json!({"id": "cs_t", "url": "https://checkout.stripe.com/c/pay/cs_t"}),
            ),
        )
        .expect(1)
        .mount(&stripe)
        .await;
    let r: Value = checkout(Some("pro"))
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(r["url"], "https://checkout.stripe.com/c/pay/cs_t");
    // Max has no price here, and a level that does not exist is refused.
    let r = checkout(Some("max")).await.expect("send");
    assert_eq!(r.status(), 503);
    let r = checkout(Some("ultra")).await.expect("send");
    assert_eq!(r.status(), 400);

    // Stripe reports the Pro subscription: Pro, with Pro's monthly allowance spent before the grant.
    let event = json!({
        "id": "evt_pro", "type": "customer.subscription.created",
        "created": chrono::Utc::now().timestamp() + 1,
        "data": {"object": priced_subscription("sub_pro", "p-dev-mark", "price_pro20", 1_798_761_600)}
    });
    let body = event.to_string();
    let sig = astra_server::billing::sign(
        "whsec_test",
        body.as_bytes(),
        chrono::Utc::now().timestamp(),
    );
    let r = reqwest::Client::new()
        .post(format!("{}/v1/billing/webhook", s.http))
        .header("stripe-signature", sig)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 200);
    let plan = plans_in(&s, "ws-dev").await.pop().expect("plan");
    assert_eq!(plan.level, Some(PlanLevel::Pro));
    assert!(!plan.cancel_at_period_end);
    assert_eq!(
        plan.trial_ends_at, again.trial_ends_at,
        "the trial stays on record"
    );
    let (_, credit) = credit_of(&s, &token).await;
    assert_eq!(credit["member"]["grantedMicros"], 15_000_000);
    assert_eq!(credit["balanceMicros"], 20_000_000);

    // Someone else whose trial is over: back to free, and syncing stops.
    let lin = dev_session(&s, "Lin").await;
    let lin_token = lin["token"].as_str().expect("token").to_string();
    let mut over = s
        .state
        .billing
        .get("p-dev-lin")
        .await
        .expect("billing")
        .expect("trial");
    assert!(over.on_trial());
    over.trial_ends_at = Some("2020-01-01T00:00:00Z".into());
    over.event_at += 1;
    assert!(s.state.billing.record(&over).await.expect("record"));
    let (frame, code) = hello_outcome(&s, "ws-dev", &lin_token).await;
    assert_eq!(frame["message"], "proRequired");
    assert_eq!(code, Some(astra_server::ws::CLOSE_PRO_REQUIRED));
    let ended = s
        .state
        .billing
        .get("p-dev-lin")
        .await
        .expect("billing")
        .expect("state");
    assert_eq!(ended.tier, PlanTier::Free);
    assert_eq!(ended.trial_ends_at.as_deref(), Some("2020-01-01T00:00:00Z"));
    // Signing in again gives no second trial.
    dev_session(&s, "Lin").await;
    let (frame, _) = hello_outcome(&s, "ws-dev", &lin_token).await;
    assert_eq!(frame["message"], "proRequired");
    let _ = s.shutdown.send(true);
}

/// A Stripe price as `GET /v1/prices/{id}` answers it: monthly, in US dollars.
fn monthly_price(id: &str, cents: i64) -> Value {
    json!({
        "id": id, "object": "price", "active": true, "currency": "usd", "type": "recurring",
        "billing_scheme": "per_unit", "unit_amount": cents,
        "recurring": {"interval": "month", "interval_count": 1, "usage_type": "licensed"}
    })
}

/// A request body that does not contain `0`: tells a plain portal session from a plan switch.
struct Without(&'static str);

impl wiremock::Match for Without {
    fn matches(&self, request: &wiremock::Request) -> bool {
        !String::from_utf8_lossy(&request.body).contains(self.0)
    }
}

/// Each plan has its own Checkout page at its own price, a level whose Stripe price is wrong is neither offered
/// nor sold, and a paying member who picks another plan gets the portal's page to switch to exactly that one.
#[tokio::test]
async fn each_plan_checks_out_at_its_own_stripe_price() {
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    let stripe = MockServer::start().await;
    let _none = stripe_lists(&stripe, None, vec![]).await;
    for (id, cents) in [
        ("price_sync", 1_000),
        ("price_pro20", 2_000),
        ("price_max", 5_000),
    ] {
        Mock::given(method("GET"))
            .and(path(format!("/v1/prices/{id}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(monthly_price(id, cents)))
            .mount(&stripe)
            .await;
    }
    let s = start(ServerConfig {
        allowed_origins: Some(vec!["https://app.example.com".into()]),
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_sync".into()),
            member_pro_price_id: Some("price_pro20".into()),
            // Set up by mistake at US$50 a month: the apps say US$100.
            member_max_price_id: Some("price_max".into()),
            portal_configuration: Some("bpc_astra".into()),
            trial_days: 0,
            api_base: stripe.uri(),
            ..Default::default()
        },
        ..dev_config()
    })
    .await;
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();
    let http = reqwest::Client::new();
    let post = |route: &str, level: &str| {
        http.post(format!("{}{route}", s.http))
            .bearer_auth(&token)
            .json(&json!({"returnUrl": "https://app.example.com/settings", "level": level}))
            .send()
    };

    // Max is priced wrong on Stripe: no Checkout page for it, and it leaves the offer.
    let r = post("/v1/billing/checkout", "max").await.expect("send");
    assert_eq!(r.status(), 503);
    let offer: Value = reqwest::get(format!("{}/v1/billing/offer", s.http))
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(offer["levels"], json!(["sync", "pro"]));

    // Sync and Pro each get their own page, naming the plan and its price.
    for (level, price, words) in [
        (
            "sync",
            "price_sync",
            "Astra+Member+Sync+%C2%B7+%2410+a+month+%28USD%29",
        ),
        (
            "pro",
            "price_pro20",
            "Astra+Member+Pro+%C2%B7+%2420+a+month+%28USD%29",
        ),
    ] {
        let page = format!("https://checkout.stripe.com/c/pay/cs_{level}");
        Mock::given(method("POST"))
            .and(path("/v1/checkout/sessions"))
            .and(body_string_contains(format!(
                "line_items%5B0%5D%5Bprice%5D={price}&"
            )))
            .and(body_string_contains(format!(
                "subscription_data%5Bmetadata%5D%5Bastra_level%5D={level}"
            )))
            .and(body_string_contains(format!(
                "custom_text%5Bsubmit%5D%5Bmessage%5D={words}"
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"url": page})))
            .expect(1)
            .mount(&stripe)
            .await;
        let r: Value = post("/v1/billing/checkout", level)
            .await
            .expect("send")
            .json()
            .await
            .expect("json");
        assert_eq!(r["url"], page, "{level}");
    }

    // Mark pays for Sync.
    let sub = json!({
        "id": "sub_1", "object": "subscription", "customer": "cus_1", "status": "active",
        "created": 1_700_000_000, "cancel_at_period_end": false, "cancel_at": null,
        "metadata": {"astra_person": "p-dev-mark"},
        "items": {"data": [{"id": "si_1", "price": {"id": "price_sync"}, "current_period_end": 1_798_761_600}]}
    });
    let event = json!({
        "id": "evt_sync", "type": "customer.subscription.created",
        "created": chrono::Utc::now().timestamp(), "data": {"object": sub.clone()}
    })
    .to_string();
    let sig = astra_server::billing::sign(
        "whsec_test",
        event.as_bytes(),
        chrono::Utc::now().timestamp(),
    );
    let r = http
        .post(format!("{}/v1/billing/webhook", s.http))
        .header("stripe-signature", sig)
        .header("content-type", "application/json")
        .body(event)
        .send()
        .await
        .expect("send");
    assert_eq!(r.status(), 200);
    Mock::given(method("GET"))
        .and(path("/v1/subscriptions/sub_1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(sub))
        .mount(&stripe)
        .await;

    // Picking Pro: the portal's page to switch that subscription item to Pro's price, and back to Settings.
    Mock::given(method("POST"))
        .and(path("/v1/billing_portal/sessions"))
        .and(body_string_contains(
            "flow_data%5Btype%5D=subscription_update_confirm",
        ))
        .and(body_string_contains(
            "flow_data%5Bsubscription_update_confirm%5D%5Bsubscription%5D=sub_1",
        ))
        .and(body_string_contains(
            "flow_data%5Bsubscription_update_confirm%5D%5Bitems%5D%5B0%5D%5Bid%5D=si_1",
        ))
        .and(body_string_contains(
            "flow_data%5Bsubscription_update_confirm%5D%5Bitems%5D%5B0%5D%5Bprice%5D=price_pro20",
        ))
        .and(body_string_contains("configuration=bpc_astra"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"url": "https://billing.stripe.com/p/session/switch"})),
        )
        .expect(1)
        .mount(&stripe)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/billing_portal/sessions"))
        .and(Without("flow_data"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"url": "https://billing.stripe.com/p/session/home"})),
        )
        .expect(2)
        .mount(&stripe)
        .await;
    let url = |r: Value| r["url"].as_str().unwrap_or_default().to_string();
    let r: Value = post("/v1/billing/portal", "pro")
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(url(r), "https://billing.stripe.com/p/session/switch");
    // Already on Sync, or Max (priced wrong): the portal's home, never a switch to the wrong price.
    for level in ["sync", "max"] {
        let r: Value = post("/v1/billing/portal", level)
            .await
            .expect("send")
            .json()
            .await
            .expect("json");
        assert_eq!(
            url(r),
            "https://billing.stripe.com/p/session/home",
            "{level}"
        );
    }
    let r = post("/v1/billing/portal", "ultra").await.expect("send");
    assert_eq!(r.status(), 400);
    let _ = s.shutdown.send(true);
}

// ------------------------------------------------------------------------------------- Topology decisions

const TYPESAFE_KEY: &str = "ts-relay-key-0000";

fn decide_config(typesafe: &str) -> ServerConfig {
    ServerConfig {
        decide: astra_server::decide::DecideConfig {
            api_key: Some(TYPESAFE_KEY.into()),
            endpoint: format!("{typesafe}/v1/systemone"),
            ..Default::default()
        },
        ..dev_config()
    }
}

fn jev_reply() -> Value {
    json!({
        "model": "jev-1.14.0",
        "answers": {
            "topology": {
                "type": "choice", "choice": "swarm", "confidence": 0.44,
                "probabilities": {"solo": 0.02, "pipeline": 0.41, "swarm": 0.46, "race": 0.03, "loop": 0.08}
            },
            "size": {"type": "score", "score": 3.0, "confidence": 0.9},
            "risk": {"type": "score", "score": 0.0, "confidence": 0.9},
            "needs_tests": {"type": "noul", "noul": 0.5}
        },
        "usage": {"input_tokens": 500, "output_tokens": 70}
    })
}

async fn decisions_get(s: &Server, token: Option<&str>) -> (u16, Value) {
    let mut req = reqwest::Client::new().get(format!("{}/v1/decisions", s.http));
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let r = req.send().await.expect("send");
    (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
}

/// The relay asks the decision model with its own key and its own questions; a request carries only the prompt,
/// and the answer comes back typed.
#[tokio::test]
async fn a_topology_decision_is_asked_on_the_relays_key() {
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let typesafe = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/systemone"))
        .and(header(
            "authorization",
            format!("Bearer {TYPESAFE_KEY}").as_str(),
        ))
        .and(body_partial_json(json!({
            "model": "jev-1.14.0",
            "state": {
                "task": "Paginate every list endpoint",
                "done_when": ["Each endpoint takes a cursor"],
                "constraints": [],
                "agents_available": 3
            },
            "questions": {"topology": {"type": "choice"}, "needs_tests": {"type": "noul"}}
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(jev_reply()))
        .expect(1)
        .mount(&typesafe)
        .await;
    Mock::given(method("POST"))
        .and(body_partial_json(json!({"state": {"task": "fail"}})))
        .respond_with(
            ResponseTemplate::new(401)
                .set_body_string(format!("bad key {TYPESAFE_KEY} for task fail")),
        )
        .mount(&typesafe)
        .await;
    Mock::given(method("POST"))
        .and(body_partial_json(json!({"state": {"task": "nonsense"}})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "answers": {"topology": {"type": "choice", "choice": "mesh"}}
        })))
        .mount(&typesafe)
        .await;
    let s = start(decide_config(&typesafe.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");

    // Anyone can see that it is offered; nothing says where it is asked.
    let offer: Value = reqwest::Client::new()
        .get(format!("{}/v1/credit/offer", s.http))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(offer["decisions"], true);
    assert!(!offer.to_string().contains(&typesafe.uri()));

    assert_eq!(
        decisions_get(&s, None).await,
        (401, json!({"error": "unauthorized"}))
    );
    assert_eq!(
        decisions_get(&s, Some(session)).await,
        (200, json!({"enabled": true}))
    );
    let ask = |goal: &str| json!({"goal": goal, "doneWhen": [], "constraints": [], "agents": 3});
    assert_eq!(
        post(&s, "/v1/decisions", None, ask("x")).await,
        (401, json!({"error": "unauthorized"}))
    );
    for bad in [
        json!({}),
        ask(""),
        ask("   "),
        json!({"goal": 3, "doneWhen": [], "constraints": [], "agents": 1}),
        json!({"goal": "x", "doneWhen": "all of it", "constraints": [], "agents": 1}),
        ask(&"x".repeat(astra_server::decide::MAX_GOAL_BYTES + 1)),
    ] {
        assert_eq!(
            post(&s, "/v1/decisions", Some(session), bad).await,
            (400, json!({"error": "badRequest"}))
        );
    }
    // A body that is not JSON, or does not say it is, is refused the same way.
    for (kind, body) in [("application/json", "not json"), ("text/plain", "{}")] {
        let r = reqwest::Client::new()
            .post(format!("{}/v1/decisions", s.http))
            .bearer_auth(session)
            .header("content-type", kind)
            .body(body)
            .send()
            .await
            .expect("send");
        assert_eq!(r.status().as_u16(), 400);
        assert_eq!(
            r.json::<Value>().await.expect("json"),
            json!({"error": "badRequest"})
        );
    }

    // A decision: whole percents, most likely first. A model or an endpoint in the request changes nothing.
    let (status, answer) = post(
        &s,
        "/v1/decisions",
        Some(session),
        json!({
            "goal": "Paginate every list endpoint",
            "doneWhen": ["Each endpoint takes a cursor"],
            "constraints": [],
            "agents": 3,
            "model": "other/model",
            "endpoint": "https://evil.example"
        }),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        answer,
        json!({
            "topology": "swarm",
            "confidence": 44,
            "probabilities": [
                {"topology": "swarm", "p": 46},
                {"topology": "pipeline", "p": 41},
                {"topology": "loop", "p": 8},
                {"topology": "race", "p": 3},
                {"topology": "solo", "p": 2}
            ],
            "size": 100,
            "risk": 0,
            "needsTests": 50,
            "model": "jev-1.14.0"
        })
    );
    // The provider's error is not passed on: neither the key nor the prompt comes back.
    let (status, body) = post(&s, "/v1/decisions", Some(session), ask("fail")).await;
    assert_eq!(status, 502);
    assert_eq!(body, json!({"error": "upstream", "status": 401}));
    // A reply that is not one of the five topologies is refused, never guessed at.
    assert_eq!(
        post(&s, "/v1/decisions", Some(session), ask("nonsense")).await,
        (502, json!({"error": "badReply"}))
    );
    let _ = s.shutdown.send(true);
}

#[tokio::test]
async fn topology_decisions_without_a_key_are_not_configured() {
    let s = start(dev_config()).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    assert_eq!(
        decisions_get(&s, Some(session)).await,
        (503, json!({"error": "notConfigured"}))
    );
    assert_eq!(
        post(
            &s,
            "/v1/decisions",
            Some(session),
            json!({"goal": "go", "doneWhen": [], "constraints": [], "agents": 1})
        )
        .await,
        (503, json!({"error": "notConfigured"}))
    );
    let offer: Value = reqwest::Client::new()
        .get(format!("{}/v1/credit/offer", s.http))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(offer["decisions"], false);
    let _ = s.shutdown.send(true);
}

/// The day's cap counts every person's decisions; where the relay sells Astra Member, decisions come with it.
#[tokio::test]
async fn topology_decisions_are_capped_and_for_members() {
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let typesafe = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(jev_reply()))
        .mount(&typesafe)
        .await;
    let ask = json!({"goal": "go", "doneWhen": [], "constraints": [], "agents": 1});

    let mut config = decide_config(&typesafe.uri());
    config.decide.daily = Some(1);
    let s = start(config).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    assert_eq!(
        post(&s, "/v1/decisions", Some(session), ask.clone())
            .await
            .0,
        200
    );
    assert_eq!(
        post(&s, "/v1/decisions", Some(session), ask.clone()).await,
        (429, json!({"error": "dailyLimit"}))
    );
    let _ = s.shutdown.send(true);

    let stripe = MockServer::start().await;
    let _none = stripe_lists(&stripe, None, vec![]).await;
    let s = start(ServerConfig {
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            trial_days: 0,
            api_base: stripe.uri(),
            ..Default::default()
        },
        ..decide_config(&typesafe.uri())
    })
    .await;
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token");
    assert_eq!(
        decisions_get(&s, Some(token)).await,
        (403, json!({"error": "proRequired"}))
    );
    assert_eq!(
        post(&s, "/v1/decisions", Some(token), ask).await,
        (403, json!({"error": "proRequired"}))
    );
    let _ = s.shutdown.send(true);
}

// ------------------------------------------------------------------- Astra Agent: model routing and compaction

/// Astra Agent's router asks the decision model which Claude model fits a step, and whether to compact, on the
/// relay's key and with the relay's own questions; the runner sends only the step and how full its context is.
#[tokio::test]
async fn astra_agents_model_and_compaction_are_decided_on_the_relays_key() {
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let typesafe = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/systemone"))
        .and(header("authorization", format!("Bearer {TYPESAFE_KEY}").as_str()))
        .and(body_partial_json(json!({
            "state": {"task": "Rename the config flag"},
            "questions": {"model": {"type": "choice"}}
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "model": "jev-1.14.0",
            "answers": {"model": {"type": "choice", "choice": "claude-haiku-5-5", "confidence": 0.88}}
        })))
        .expect(1)
        .mount(&typesafe)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/systemone"))
        .and(body_partial_json(json!({
            "state": {"context_used_percent": 64},
            "questions": {"compact": {"type": "noul"}}
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "answers": {"compact": {"type": "noul", "noul": 0.81}}
        })))
        .expect(1)
        .mount(&typesafe)
        .await;
    let s = start(decide_config(&typesafe.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let session = mark["token"].as_str().expect("token");
    let http = reqwest::Client::new();
    let post = |at: &str, token: Option<&str>, body: Value| {
        let mut req = http.post(format!("{}{at}", s.http)).json(&body);
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        async move {
            let r = req.send().await.expect("send");
            (
                r.status().as_u16(),
                r.json::<Value>().await.unwrap_or(Value::Null),
            )
        }
    };

    assert_eq!(
        post("/v1/agent/model", None, json!({"task": "x"})).await.0,
        401
    );
    assert_eq!(
        post(
            "/v1/agent/model",
            Some(session),
            json!({"task": "Rename the config flag"})
        )
        .await,
        (
            200,
            json!({"model": "claude-haiku-5-5", "confidence": 88, "decidedBy": "jev-1.14.0"})
        )
    );
    // Only the step: a caller cannot add a question or choose the model that answers.
    assert_eq!(
        post(
            "/v1/agent/model",
            Some(session),
            json!({"task": "x", "questions": {}})
        )
        .await,
        (400, json!({"error": "badRequest"}))
    );
    assert_eq!(
        post(
            "/v1/agent/compact",
            Some(session),
            json!({"task": "Ship it", "contextPercent": 64, "lastStep": "edit src/a.rs", "steps": 12})
        )
        .await,
        (
            200,
            json!({"compact": true, "p": 81, "decidedBy": "jev-1.14.0"})
        )
    );
    assert_eq!(
        post(
            "/v1/agent/compact",
            Some(session),
            json!({"task": "Ship it", "contextPercent": 101, "lastStep": null, "steps": 0})
        )
        .await
        .0,
        400
    );
}

async fn get_json(s: &Server, path: &str, token: Option<&str>) -> (u16, Value) {
    let mut req = reqwest::Client::new().get(format!("{}{path}", s.http));
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let r = req.send().await.expect("send");
    let status = r.status().as_u16();
    (status, r.json().await.unwrap_or(Value::Null))
}

fn note_op(n: u32, actor: &str, body: Value) -> Value {
    json!({"id": format!("01J000000000000000000NOTE{n:02}"), "hlc": format!("{:016}:000000:n-guest", 1_732_180_000_000u64 + u64::from(n)), "actor": actor, "body": body})
}

/// A note shared outside its workspace: a public link is read by anyone and written only by people who sign
/// in, within the link's role; an invite link needs an account and records who opened it; nothing but the
/// shared note can be reached or changed; turning the link off ends it.
#[tokio::test]
async fn notes_are_shared_by_link_with_roles_the_relay_enforces() {
    let s = start(dev_config()).await;
    let alice = github_session(&s, "alice", "Alice").await;
    let bob = github_session(&s, "bob", "Bob").await;
    let carol = github_session(&s, "carol", "Carol").await;
    let bob_token = bob["token"].as_str().expect("token").to_string();
    let carol_token = carol["token"].as_str().expect("token").to_string();
    let alice_token = alice["token"].as_str().expect("token").to_string();
    let ws = "ws-gh-alice";

    // What Alice's client would sync: two notes, and a public view link and an invite comment link to one.
    let member = |n: u32, body: Value| -> Op {
        serde_json::from_value(note_op(n, "p-gh-alice", body)).expect("op")
    };
    let put = |entity: Value| json!({"type": "put", "entity": entity});
    let share = |id: &str, role: &str, scope: &str| {
        put(
            json!({"kind":"noteShare","id":id,"noteId":"nt-1","role":role,"scope":scope,"personId":null,
            "personName":null,"createdBy":"p-gh-alice","createdAt":"2026-11-21T09:00:00Z"}),
        )
    };
    let seeded = vec![
        member(
            1,
            put(
                json!({"kind":"note","id":"nt-1","title":"Plan","ownerId":"p-gh-alice","createdAt":"2026-11-21T09:00:00Z","updatedAt":"2026-11-21T09:00:00Z"}),
            ),
        ),
        member(
            2,
            put(
                json!({"kind":"noteBlock","id":"nb-2","noteId":"nt-1","pos":"k","body":"{\"type\":\"paragraph\"}"}),
            ),
        ),
        member(
            3,
            put(
                json!({"kind":"noteBlock","id":"nb-1","noteId":"nt-1","pos":"V","body":"{\"type\":\"heading\"}"}),
            ),
        ),
        member(
            4,
            put(
                json!({"kind":"note","id":"nt-secret","title":"Private","ownerId":"p-gh-alice","createdAt":"2026-11-21T09:00:00Z","updatedAt":"2026-11-21T09:00:00Z"}),
            ),
        ),
        member(
            5,
            put(
                json!({"kind":"noteBlock","id":"nb-secret","noteId":"nt-secret","pos":"V","body":"{\"type\":\"paragraph\"}"}),
            ),
        ),
        member(6, share("ns-public", "view", "public")),
        member(7, share("ns-invite", "comment", "invite")),
    ];
    s.state
        .hub
        .append_server_ops(ws, &seeded)
        .await
        .expect("seed");
    let public = "ns-public~nt-1~ws-gh-alice";
    let invite = "ns-invite~nt-1~ws-gh-alice";
    let read = |code: &str| format!("/v1/shared/note?code={code}");

    // Anyone reads the public link: the note and its blocks in order, no comments, nothing of the other note.
    let (status, v) = get_json(&s, &read(public), None).await;
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["role"], "view");
    assert_eq!(v["me"], Value::Null);
    assert_eq!(v["note"]["title"], "Plan");
    let ids: Vec<&str> = v["blocks"]
        .as_array()
        .expect("blocks")
        .iter()
        .filter_map(|b| b["id"].as_str())
        .collect();
    assert_eq!(ids, ["nb-1", "nb-2"]);
    assert!(!v.to_string().contains("secret"), "{v}");
    assert!(
        !v.to_string().contains("ns-invite"),
        "shares are not shown to guests"
    );
    // Asking again with the cursor says nothing changed and sends no note.
    let cursor = v["cursor"].as_u64().expect("cursor");
    let (_, again) = get_json(&s, &format!("{}&after={cursor}", read(public)), None).await;
    assert_eq!(again["unchanged"], true);
    assert_eq!(again["note"], Value::Null);

    // Wrong secrets, the wrong note for a secret, and another workspace all look the same: not there.
    for code in [
        "ns-nope~nt-1~ws-gh-alice",
        "ns-public~nt-secret~ws-gh-alice",
        "ns-public~nt-1~ws-gh-bob",
        "junk",
    ] {
        let (status, v) = get_json(&s, &read(code), None).await;
        assert_eq!(
            (status, v["error"].as_str()),
            (404, Some("notFound")),
            "{code}"
        );
    }

    // A view link lets no one write, signed in or not.
    let comment = |n: u32, id: &str, author: &str| {
        note_op(
            n,
            author,
            put(
                json!({"kind":"noteComment","id":id,"noteId":"nt-1","blockId":"nb-1","authorId":author,
            "authorName":"Bob","body":"Looks right","createdAt":"2026-11-21T10:00:00Z","resolved":false}),
            ),
        )
    };
    let write = |code: &str, ops: Vec<Value>| json!({"code": code, "ops": ops});
    let (status, _) = post(
        &s,
        "/v1/shared/note/ops",
        None,
        write(public, vec![comment(10, "nc-1", "p-gh-bob")]),
    )
    .await;
    assert_eq!(status, 401);
    let (status, v) = post(
        &s,
        "/v1/shared/note/ops",
        Some(&bob_token),
        write(public, vec![comment(10, "nc-1", "p-gh-bob")]),
    )
    .await;
    assert_eq!((status, v["error"].as_str()), (403, Some("forbidden")));

    // The invite link needs an account, and records who opened it.
    let (status, v) = get_json(&s, &read(invite), None).await;
    assert_eq!((status, v["error"].as_str()), (401, Some("signInRequired")));
    let (status, v) = get_json(&s, &read(invite), Some(&bob_token)).await;
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["role"], "comment");
    assert_eq!(v["me"]["id"], "p-gh-bob");
    let log = s.state.hub.log().since(ws, 0, 100).await.expect("log");
    let recorded: Vec<&Op> = log.iter().map(|(_, op)| op).filter(|op| matches!(&op.body, OpBody::Put { entity: Entity::NoteShare(sh) } if sh.person_id.as_deref() == Some("p-gh-bob"))).collect();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].actor, "server");
    get_json(&s, &read(invite), Some(&bob_token)).await;
    assert_eq!(
        s.state.hub.log().head(ws).await.expect("head"),
        log.len() as u64,
        "recorded once"
    );
    // Opening a note does not make Bob a member of the workspace.
    assert!(hello_refused(&s, ws, &bob_token).await);

    // A commenter comments as themselves, and the comment joins the workspace's log under their name.
    let (status, v) = post(
        &s,
        "/v1/shared/note/ops",
        Some(&bob_token),
        write(invite, vec![comment(11, "nc-1", "p-gh-bob")]),
    )
    .await;
    assert_eq!(status, 200, "{v}");
    let (_, v) = get_json(&s, &read(invite), Some(&bob_token)).await;
    assert_eq!(v["comments"][0]["body"], "Looks right");
    let (_, op) = s
        .state
        .hub
        .log()
        .since(ws, 0, 100)
        .await
        .expect("log")
        .pop()
        .expect("last");
    assert_eq!(op.actor, "p-gh-bob");
    assert_eq!(
        op.hlc.node, "server",
        "stamped by the relay, not by the guest's clock"
    );
    // A viewer of the public link still sees no comments.
    let (_, v) = get_json(&s, &read(public), None).await;
    assert_eq!(v["comments"], json!([]));

    // What a commenter may not do: speak for someone else, edit the note, reach another note, re-role themselves.
    let patch = |n: u32, kind: &str, id: &str, fields: Value| {
        note_op(
            n,
            "p-gh-bob",
            json!({"type":"patch","entityKind":kind,"id":id,"fields":fields}),
        )
    };
    let refused = vec![
        comment(12, "nc-2", "p-gh-alice"),
        patch(13, "noteBlock", "nb-1", json!({"body": "{}"})),
        patch(14, "note", "nt-1", json!({"title": "Mine"})),
        note_op(
            15,
            "p-gh-bob",
            json!({"type":"delete","entityKind":"noteBlock","id":"nb-1"}),
        ),
        patch(16, "noteShare", "ns-nt-1-p-gh-bob", json!({"role": "edit"})),
        note_op(
            17,
            "p-gh-bob",
            put(
                json!({"kind":"noteShare","id":"ns-x","noteId":"nt-1","role":"edit","scope":"public","personId":null,"personName":null,"createdBy":"p-gh-bob","createdAt":"2026-11-21T09:00:00Z"}),
            ),
        ),
        note_op(
            18,
            "p-gh-bob",
            put(json!({"kind":"person","id":"p-gh-bob","name":"Bob","initials":"B"})),
        ),
    ];
    let head = s.state.hub.log().head(ws).await.expect("head");
    for op in refused {
        let (status, v) = post(
            &s,
            "/v1/shared/note/ops",
            Some(&bob_token),
            write(invite, vec![op.clone()]),
        )
        .await;
        assert_eq!(
            (status, v["error"].as_str()),
            (403, Some("forbidden")),
            "{op}"
        );
    }
    // One bad op refuses the whole request.
    let (status, _) = post(
        &s,
        "/v1/shared/note/ops",
        Some(&bob_token),
        write(
            invite,
            vec![
                comment(19, "nc-3", "p-gh-bob"),
                patch(20, "note", "nt-1", json!({"title": "Mine"})),
            ],
        ),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(
        s.state.hub.log().head(ws).await.expect("head"),
        head,
        "nothing refused was written"
    );

    // Alice makes Bob an editor: he edits this note's blocks and title, and still nothing else.
    let promote: Op = serde_json::from_value(note_op(30, "p-gh-alice", json!({"type":"patch","entityKind":"noteShare","id":"ns-nt-1-p-gh-bob","fields":{"role":"edit"}}))).expect("op");
    let promote = Op {
        hlc: s.state.clock.lock().expect("clock").tick(),
        ..promote
    };
    s.state
        .hub
        .append_server_ops(ws, &[promote])
        .await
        .expect("promote");
    let edits = vec![
        note_op(
            31,
            "p-gh-bob",
            put(
                json!({"kind":"noteBlock","id":"nb-3","noteId":"nt-1","pos":"s","body":"{\"type\":\"paragraph\"}"}),
            ),
        ),
        patch(
            32,
            "noteBlock",
            "nb-3",
            json!({"body": "{\"type\":\"blockquote\"}"}),
        ),
        patch(
            33,
            "note",
            "nt-1",
            json!({"title": "Plan, with Bob", "updatedAt": "2026-11-21T11:00:00Z"}),
        ),
        note_op(
            34,
            "p-gh-bob",
            json!({"type":"delete","entityKind":"noteBlock","id":"nb-2"}),
        ),
    ];
    let (status, v) = post(
        &s,
        "/v1/shared/note/ops",
        Some(&bob_token),
        write(invite, edits),
    )
    .await;
    assert_eq!(status, 200, "{v}");
    let (_, v) = get_json(&s, &read(invite), Some(&bob_token)).await;
    assert_eq!(v["role"], "edit");
    assert_eq!(v["note"]["title"], "Plan, with Bob");
    let blocks = v["blocks"].as_array().expect("blocks");
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[1]["body"], "{\"type\":\"blockquote\"}");
    for op in [
        patch(40, "noteBlock", "nb-secret", json!({"body": "{}"})),
        note_op(
            41,
            "p-gh-bob",
            json!({"type":"delete","entityKind":"noteBlock","id":"nb-secret"}),
        ),
        note_op(
            42,
            "p-gh-bob",
            put(json!({"kind":"noteBlock","id":"nb-secret","noteId":"nt-1","pos":"a","body":"{}"})),
        ),
        note_op(
            43,
            "p-gh-bob",
            put(json!({"kind":"noteBlock","id":"nb-9","noteId":"nt-secret","pos":"a","body":"{}"})),
        ),
        patch(44, "note", "nt-secret", json!({"title": "Got you"})),
        patch(45, "note", "nt-1", json!({"ownerId": "p-gh-bob"})),
        note_op(
            46,
            "p-gh-bob",
            json!({"type":"delete","entityKind":"note","id":"nt-1"}),
        ),
    ] {
        let (status, _) = post(
            &s,
            "/v1/shared/note/ops",
            Some(&bob_token),
            write(invite, vec![op.clone()]),
        )
        .await;
        assert_eq!(status, 403, "{op}");
    }

    // A member of the workspace who opens a link edits, whatever the link says.
    let (_, v) = get_json(&s, &read(public), Some(&alice_token)).await;
    assert_eq!(v["role"], "edit");

    // Alice turns the invite link off: Carol can't use it, Bob keeps the access recorded for him; she removes
    // Bob, and he is out too.
    let delete = |n: u32, id: &str| -> Op {
        let op: Op = serde_json::from_value(note_op(
            n,
            "p-gh-alice",
            json!({"type":"delete","entityKind":"noteShare","id":id}),
        ))
        .expect("op");
        Op {
            hlc: s.state.clock.lock().expect("clock").tick(),
            ..op
        }
    };
    s.state
        .hub
        .append_server_ops(ws, &[delete(50, "ns-invite")])
        .await
        .expect("off");
    let (status, _) = get_json(&s, &read(invite), Some(&carol_token)).await;
    assert_eq!(status, 404);
    let (status, v) = get_json(&s, &read(invite), Some(&bob_token)).await;
    assert_eq!((status, v["role"].as_str()), (200, Some("edit")));
    s.state
        .hub
        .append_server_ops(ws, &[delete(51, "ns-nt-1-p-gh-bob")])
        .await
        .expect("remove");
    let (status, _) = get_json(&s, &read(invite), Some(&bob_token)).await;
    assert_eq!(status, 404);
    let (status, _) = post(
        &s,
        "/v1/shared/note/ops",
        Some(&bob_token),
        write(invite, vec![comment(60, "nc-9", "p-gh-bob")]),
    )
    .await;
    assert_eq!(status, 404);
    s.shutdown.send(true).ok();
}

fn sandbox_config(cloud: &str) -> ServerConfig {
    ServerConfig {
        sandbox: astra_server::sandbox::SandboxConfig {
            job: Some("projects/astra-test/locations/us-central1/jobs/astra-sandbox".into()),
            relay_url: Some("https://sync.example.test".into()),
            api_base: cloud.into(),
            metadata_base: cloud.into(),
            ..Default::default()
        },
        ..dev_config()
    }
}

async fn sandbox_get(s: &Server, token: Option<&str>) -> (u16, Value) {
    let mut req = reqwest::Client::new().get(format!("{}/v1/sandbox", s.http));
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let r = req.send().await.expect("send");
    (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
}

/// Google's side of a sandbox: the metadata server's token, and Cloud Run's run and cancel.
async fn sandbox_cloud() -> wiremock::MockServer {
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let cloud = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(
            "/computeMetadata/v1/instance/service-accounts/default/token",
        ))
        .and(header("Metadata-Flavor", "Google"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token": "ya29.relay", "expires_in": 3600})),
        )
        .mount(&cloud)
        .await;
    Mock::given(method("POST"))
        .and(path(
            "/v2/projects/astra-test/locations/us-central1/jobs/astra-sandbox:run",
        ))
        .and(header("authorization", "Bearer ya29.relay"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "name": "projects/astra-test/locations/us-central1/operations/op-1",
            "metadata": {
                "name": "projects/astra-test/locations/us-central1/jobs/astra-sandbox/executions/astra-sandbox-x1"
            }
        })))
        .mount(&cloud)
        .await;
    Mock::given(method("POST"))
        .and(path(
            "/v2/projects/astra-test/locations/us-central1/jobs/astra-sandbox/executions/astra-sandbox-x1:cancel",
        ))
        .and(header("authorization", "Bearer ya29.relay"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&cloud)
        .await;
    cloud
}

/// The relay starts one sandbox a person as a Cloud Run job execution that signs in as them, sees it running
/// once its node syncs, and stops it by cancelling the execution.
#[tokio::test]
async fn a_cloud_sandbox_starts_syncs_and_stops() {
    let cloud = sandbox_cloud().await;
    let s = start(sandbox_config(&cloud.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let token = mark["token"].as_str().expect("token");

    assert_eq!(
        sandbox_get(&s, None).await,
        (401, json!({"error": "unauthorized"}))
    );
    let (code, off) = sandbox_get(&s, Some(token)).await;
    assert_eq!(code, 200);
    assert_eq!(
        off,
        json!({
            "enabled": true, "allowed": true, "minLevel": "sync", "state": "off",
            "nodeId": "n-sandbox-p-dev-mark", "workspaceId": null, "startedAt": null,
            "endsAt": null, "remainingMinutes": null,
            "idleMinutes": 15, "sessionMinutes": 240, "dailyMinutes": 720, "usedMinutes": 0, "error": null,
        })
    );

    // Only in a workspace the person belongs to.
    assert_eq!(
        post(
            &s,
            "/v1/sandbox/start",
            Some(token),
            json!({"workspaceId": "ws-other"})
        )
        .await,
        (403, json!({"error": "notAMember"}))
    );
    assert_eq!(
        post(
            &s,
            "/v1/sandbox/start",
            None,
            json!({"workspaceId": "ws-dev"})
        )
        .await
        .0,
        401
    );

    let (code, starting) = post(
        &s,
        "/v1/sandbox/start",
        Some(token),
        json!({"workspaceId": "ws-dev"}),
    )
    .await;
    assert_eq!(code, 200, "{starting}");
    assert_eq!(starting["state"], "starting");
    assert_eq!(starting["workspaceId"], "ws-dev");
    assert!(starting["endsAt"].as_str().is_some());
    assert_eq!(starting["remainingMinutes"], 240);
    assert_eq!(starting["sessionMinutes"], 240);

    // What Cloud Run was asked: one task, a timeout, and astrad's settings; the session is the person's own,
    // good for this workspace and no longer than the run.
    let runs: Vec<Value> = cloud
        .received_requests()
        .await
        .expect("requests")
        .iter()
        .filter(|r| r.url.path().ends_with(":run"))
        .map(|r| serde_json::from_slice(&r.body).expect("json"))
        .collect();
    assert_eq!(runs.len(), 1);
    let overrides = &runs[0]["overrides"];
    assert_eq!(overrides["taskCount"], 1);
    assert_eq!(overrides["timeout"], "14400s");
    let env: std::collections::HashMap<String, String> = overrides["containerOverrides"][0]["env"]
        .as_array()
        .expect("env")
        .iter()
        .map(|e| {
            (
                e["name"].as_str().expect("name").to_string(),
                e["value"].as_str().expect("value").to_string(),
            )
        })
        .collect();
    assert_eq!(env["ASTRA_RELAY_URL"], "wss://sync.example.test/v1/sync");
    assert_eq!(env["ASTRA_WORKSPACE"], "ws-dev");
    assert_eq!(env["ASTRA_NODE_ID"], "n-sandbox-p-dev-mark");
    assert_eq!(env["ASTRA_ME"], "p-dev-mark");
    assert_eq!(env["ASTRA_EXIT_WHEN_IDLE_MINS"], "15");
    assert_eq!(env["ASTRA_SANDBOX_MAX_SECS"], "14340");
    assert_eq!(env["ASTRA_CLONE_ROOT"], "/workspace");
    let claims = s.state.jwt.verify(&env["ASTRA_TOKEN"]).expect("a session");
    assert_eq!(
        (claims.sub.as_str(), claims.ws.as_str()),
        ("p-dev-mark", "ws-dev")
    );
    assert!(claims.exp - claims.iat <= 14_400 + 300);

    // A second start while it comes up answers with the same sandbox, and asks Cloud Run for nothing.
    let (_, again) = post(
        &s,
        "/v1/sandbox/start",
        Some(token),
        json!({"workspaceId": "ws-dev"}),
    )
    .await;
    assert_eq!(again["state"], "starting");

    // The sandbox's astrad syncs with the session it was given: now it is running.
    let node = connect(
        &s,
        new_store(),
        "n-sandbox-p-dev-mark",
        &env["ASTRA_TOKEN"],
        "ws-dev",
    );
    let mut running = false;
    for _ in 0..200 {
        if sandbox_get(&s, Some(token)).await.1["state"] == "running" {
            running = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(running, "the sandbox's node syncing makes it running");

    // Someone else's sandbox is their own.
    let lin = dev_session(&s, "Lin").await;
    let (_, lins) = sandbox_get(&s, lin["token"].as_str()).await;
    assert_eq!(
        (lins["state"].as_str(), lins["nodeId"].as_str()),
        (Some("off"), Some("n-sandbox-p-dev-lin"))
    );

    let (code, stopped) = post(&s, "/v1/sandbox/stop", Some(token), json!({})).await;
    assert_eq!(code, 200);
    assert_eq!(stopped["state"], "off");
    let requests = cloud.received_requests().await.expect("requests");
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.path().ends_with(":cancel"))
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.path().ends_with(":run"))
            .count(),
        1
    );
    node.handle.shutdown();
    let _ = s.shutdown.send(true);
}

/// The sandbox comes with the membership: not on the free tier, and for as long a day as the plan allows.
#[tokio::test]
async fn the_cloud_sandbox_is_for_members_within_their_day() {
    use wiremock::MockServer;
    let cloud = sandbox_cloud().await;
    let stripe = MockServer::start().await;
    let _none = stripe_lists(&stripe, None, vec![]).await;
    let base = sandbox_config(&cloud.uri());
    let s = start(ServerConfig {
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            trial_days: 0,
            api_base: stripe.uri(),
            ..Default::default()
        },
        sandbox: astra_server::sandbox::SandboxConfig {
            // Sync's day is shorter than the shortest run worth starting.
            daily_mins: [4, 180, 720],
            ..base.sandbox.clone()
        },
        ..base
    })
    .await;
    let http = reqwest::Client::new();
    let session = dev_session(&s, "Mark").await;
    let token = session["token"].as_str().expect("token").to_string();

    let (_, free) = sandbox_get(&s, Some(&token)).await;
    assert_eq!(
        (free["enabled"].as_bool(), free["allowed"].as_bool()),
        (Some(true), Some(false))
    );
    assert_eq!(free["minLevel"], "sync");
    assert_eq!(
        post(
            &s,
            "/v1/sandbox/start",
            Some(&token),
            json!({"workspaceId": "ws-dev"})
        )
        .await,
        (403, json!({"error": "proRequired"}))
    );

    // They subscribe to Sync.
    let created = chrono::Utc::now().timestamp();
    let event = json!({
        "id": format!("evt_{created}"), "type": "customer.subscription.updated", "created": created,
        "data": {"object": priced_subscription("sub_1", "p-dev-mark", "price_pro", 1_798_761_600)}
    });
    let body = event.to_string();
    let sig = astra_server::billing::sign("whsec_test", body.as_bytes(), created);
    let r = http
        .post(format!("{}/v1/billing/webhook", s.http))
        .header("stripe-signature", sig)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .expect("webhook");
    assert!(r.status().is_success(), "{}", r.status());

    let (_, member) = sandbox_get(&s, Some(&token)).await;
    assert_eq!(
        (member["allowed"].as_bool(), member["dailyMinutes"].as_u64()),
        (Some(true), Some(4))
    );
    assert_eq!(
        post(
            &s,
            "/v1/sandbox/start",
            Some(&token),
            json!({"workspaceId": "ws-dev"})
        )
        .await,
        (429, json!({"error": "dailyLimit"}))
    );
    let requests = cloud.received_requests().await.expect("requests");
    assert!(requests.iter().all(|r| !r.url.path().ends_with(":run")));
    let _ = s.shutdown.send(true);
}

/// A relay without the job offers no sandbox, and one whose Cloud Run refuses says it is unavailable.
#[tokio::test]
async fn a_cloud_sandbox_needs_the_job_and_cloud_run() {
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};
    let s = start(dev_config()).await;
    let mark = dev_session(&s, "Mark").await;
    let token = mark["token"].as_str().expect("token");
    assert_eq!(
        sandbox_get(&s, Some(token)).await,
        (200, json!({"enabled": false}))
    );
    assert_eq!(
        post(
            &s,
            "/v1/sandbox/start",
            Some(token),
            json!({"workspaceId": "ws-dev"})
        )
        .await,
        (503, json!({"error": "notConfigured"}))
    );
    let _ = s.shutdown.send(true);

    let cloud = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token": "ya29.relay", "expires_in": 3600})),
        )
        .mount(&cloud)
        .await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(403).set_body_json(
            json!({"error": {"message": "Permission 'run.jobs.runWithOverrides' denied"}}),
        ))
        .mount(&cloud)
        .await;
    let s = start(sandbox_config(&cloud.uri())).await;
    let mark = dev_session(&s, "Mark").await;
    let token = mark["token"].as_str().expect("token");
    assert_eq!(
        post(
            &s,
            "/v1/sandbox/start",
            Some(token),
            json!({"workspaceId": "ws-dev"})
        )
        .await,
        (502, json!({"error": "unavailable"}))
    );
    let (_, after) = sandbox_get(&s, Some(token)).await;
    assert_eq!(
        (after["state"].as_str(), after["error"].as_str()),
        (Some("off"), Some("startFailed"))
    );
    let _ = s.shutdown.send(true);
}

// ------------------------------------------------------------------------------------------------ usage

#[tokio::test]
async fn usage_is_for_admins_only() {
    let s = start(ServerConfig {
        admins: vec!["p-dev-mark".into()],
        ..dev_config()
    })
    .await;
    let url = "/v1/admin/usage";
    let mark = dev_session(&s, "Mark").await;
    let lin = dev_session(&s, "Lin").await;
    let token = |v: &Value| v["token"].as_str().expect("token").to_string();

    assert_eq!(get_json(&s, url, None).await.0, 401);
    let (status, body) = get_json(&s, url, Some(&token(&lin))).await;
    assert_eq!((status, &body["error"]), (403, &json!("forbidden")));
    // The in-memory backend keeps nothing to count.
    let (status, body) = get_json(&s, url, Some(&token(&mark))).await;
    assert_eq!((status, &body["error"]), (503, &json!("noDatabase")));
    // What a cloud sandbox holds for the same person is not enough: agents run beside it.
    let (sandbox, _) = s
        .state
        .jwt
        .issue_for("p-dev-mark", "ws-dev", 4 * 3600)
        .expect("jwt");
    assert_eq!(get_json(&s, url, Some(&sandbox)).await.0, 403);

    assert_eq!(
        get_json(&s, "/v1/me", Some(&token(&mark))).await.1["admin"],
        true
    );
    assert_eq!(
        get_json(&s, "/v1/me", Some(&token(&lin))).await.1["admin"],
        false
    );
    let _ = s.shutdown.send(true);

    // Without the setting nobody is an admin.
    let s = start(dev_config()).await;
    let mark = dev_session(&s, "Mark").await;
    assert_eq!(
        get_json(&s, "/v1/admin/usage", Some(&token(&mark))).await.0,
        403
    );
}

#[tokio::test]
async fn postgres_backend_usage_counts_what_people_did_and_none_of_its_text() {
    let Ok(url) = std::env::var("ASTRA_TEST_DATABASE_URL") else {
        eprintln!("ASTRA_TEST_DATABASE_URL not set; skipping Postgres test");
        return;
    };
    let _db = POSTGRES.lock().await;
    let pool = sqlx::PgPool::connect(&url).await.expect("connect");
    astra_server::pg::migrate(&pool).await.expect("migrate");
    sqlx::query(
        "TRUNCATE credit_accounts, credit_usage, credit_days, subscriptions, ops, nodes, memberships, people,
             workspaces CASCADE",
    )
    .execute(&pool)
    .await
    .expect("truncate");
    let s = start(ServerConfig {
        database_url: Some(url),
        admins: vec!["p-dev-mark".into()],
        ..dev_config()
    })
    .await;
    let mark = dev_session(&s, "Mark").await;
    dev_session(&s, "Lin").await;

    // The demo workspace's own mission, message and merge, written the way clients and nodes write them.
    let seed: Value =
        serde_json::from_str(include_str!("../../../fixtures/seed.json")).expect("seed");
    let entity = |kind: &str, with: &str, change: Value| -> Entity {
        let mut e = seed["entities"]
            .as_array()
            .expect("entities")
            .iter()
            .find(|e| e["kind"] == kind && (with.is_empty() || e["author"]["type"] == with))
            .unwrap_or_else(|| panic!("a {kind} in the seed"))
            .clone();
        for (k, v) in change.as_object().expect("object") {
            e[k] = v.clone();
        }
        serde_json::from_value(e).expect("entity")
    };
    let mission = entity(
        "mission",
        "",
        json!({"id": "m-1", "ownerId": "p-dev-mark", "goal": "SECRET GOAL", "topology": null}),
    );
    let says = |id: &str, author: Value| {
        entity(
            "message",
            author["type"].as_str().expect("type"),
            json!({"id": id, "author": author, "body": "SECRET MESSAGE"}),
        )
    };
    let me = json!({"type": "person", "personId": "p-dev-mark"});
    let agent = json!({"type": "agent", "missionAgentId": "ma-1"});
    let merge = entity(
        "merge",
        "",
        json!({"id": "mg-1", "missionId": "m-1", "approvedBy": "p-dev-mark"}),
    );
    let mut clock = HlcClock::new("n-mark");
    let mut op = |actor: &str, body: OpBody| Op::new(clock.tick(), actor, body);
    let ops = vec![
        op("p-dev-mark", OpBody::put(mission.clone())),
        // Written again by the runner node: still one mission.
        op("n-mark", OpBody::put(mission)),
        op(
            "n-mark",
            OpBody::patch(EntityKind::Mission, "m-1", [("topology", json!("swarm"))]),
        ),
        op("p-dev-mark", OpBody::put(says("msg-1", me.clone()))),
        op("p-dev-mark", OpBody::put(says("msg-2", me))),
        op("n-mark", OpBody::put(says("msg-3", agent))),
        op(
            "p-dev-mark",
            OpBody::Command {
                node: "n-mark".into(),
                command: Command::Approve {
                    approval_id: "ap-1".into(),
                },
            },
        ),
        op("n-mark", OpBody::put(merge)),
        op(
            "p-dev-lin",
            OpBody::put(entity("person", "", json!({"id": "p-dev-lin"}))),
        ),
    ];
    s.state
        .hub
        .append_server_ops("ws-dev", &ops)
        .await
        .expect("append");
    sqlx::query(
        "INSERT INTO credit_usage (id, person_id, model, input_tokens, output_tokens, cost_micros)
         VALUES ('u-1', 'p-dev-mark', 'model-a', 100, 20, 700), ('u-2', 'p-dev-mark', 'model-a', 10, 5, 50)",
    )
    .execute(&pool)
    .await
    .expect("credit");
    sqlx::query(
        "INSERT INTO subscriptions (person_id, tier, level, trial_ends_at)
         VALUES ('p-dev-mark', 'pro', 'pro', '2099-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .expect("trial");

    let (status, r) = get_json(&s, "/v1/admin/usage?days=7", mark["token"].as_str()).await;
    assert_eq!(status, 200, "{r}");
    assert_eq!((&r["people"], &r["days"]), (&json!(2), &json!(7)));
    assert_eq!(
        r["now"],
        json!({"newPeople": 2, "activePeople": 1, "missions": 1, "merges": 1, "messages": 2, "creditMicros": 750})
    );
    // Lin only signed in, which puts them in the workspace: that is not activity.
    assert_eq!(r["activeDay"], 1);
    assert_eq!(
        r["funnel"],
        json!({"joined": 2, "active": 1, "startedMission": 1, "merged": 1})
    );
    assert_eq!(
        r["topologies"],
        json!([{"name": "swarm", "count": 1, "people": 1}])
    );
    let actions: Vec<(&str, i64)> = r["actions"]
        .as_array()
        .expect("actions")
        .iter()
        .map(|a| {
            (
                a["name"].as_str().expect("name"),
                a["count"].as_i64().expect("count"),
            )
        })
        .collect();
    assert_eq!(
        actions,
        [
            ("put:message", 2),
            ("command:approve", 1),
            ("put:mission", 1)
        ]
    );
    assert_eq!(r["models"][0]["tokens"], 135);
    assert_eq!(r["list"][0]["id"], "p-dev-mark");
    assert_eq!(r["list"][0]["plan"], "trial");
    assert!(!r.to_string().contains("SECRET"), "{r}");
    let _ = s.shutdown.send(true);
}
