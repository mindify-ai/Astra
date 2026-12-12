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
        json!({"person": session["person"], "workspaceId": "ws-dev"})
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
            automatic_tax: true,
            trial_days: astra_server::billing::DEFAULT_TRIAL_DAYS,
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
        // Never subscribed: a 7-day free trial.
        .and(body_string_contains(
            "subscription_data%5Btrial_period_days%5D=7",
        ))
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
    let (mut sock, _) = tokio_tungstenite::connect_async(format!("{}?format=json", s.ws))
        .await
        .expect("connect");
    let hello = json!({"t":"hello","workspaceId":ws,"nodeId":"n-probe","cursor":0,"token":token});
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

    // Accepting again changes nothing in the op log.
    let head = s.state.hub.log().head("ws-gh-alice").await.expect("head");
    let (status, again) = post(
        &s,
        "/v1/invites/accept",
        Some(&bob_token),
        json!({"code": code}),
    )
    .await;
    assert_eq!((status, &again["joined"]), (200, &json!(false)));
    assert_eq!(
        s.state.hub.log().head("ws-gh-alice").await.expect("head"),
        head
    );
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
        format!("https://app.astra.test/?astraInvite={code}")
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
