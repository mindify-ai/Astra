//! Remote access through the relay (docs/PROTOCOL.md "Remote access"): a laptop offers its local workspace, a
//! phone signed in as the same person pairs with a pairing key and syncs it from anywhere. The relay only
//! splices Noise ciphertext; it is gated on Astra Member when it sells it.

use std::sync::Arc;
use std::time::Duration;

use astra_node::noise::{self, StaticKey};
use astra_node::pairing::{LanFiles, fingerprint_matches, pairing_key, parse_pairing_key};
use astra_node::remote::{RelayDialConnector, RemoteHost, RemoteHostConfig, RemoteHostStatus};
use astra_node::{Node, NodeConfig};
use astra_protocol::*;
use astra_server::{ServerConfig, build_state, serve};
use serde_json::{Value, json};
use tokio::sync::watch;

async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..800 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("timed out: {what}");
}

struct Relay {
    http: String,
    state: astra_server::AppState,
    _shutdown: watch::Sender<bool>,
}

async fn relay(config: ServerConfig) -> Relay {
    let (tx, rx) = watch::channel(false);
    let state = build_state(config, rx.clone()).await.expect("state");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(serve(listener, state.clone(), rx));
    Relay {
        http: format!("http://{addr}"),
        state,
        _shutdown: tx,
    }
}

fn dev_config() -> ServerConfig {
    ServerConfig {
        dev_auth: true,
        jwt_secret: Some("test-secret-at-least-32-bytes-long".into()),
        ..ServerConfig::default()
    }
}

/// A dev session token for `name` (person `p-dev-<name>`).
async fn token(r: &Relay, name: &str) -> String {
    let v: Value = reqwest::Client::new()
        .post(format!("{}/v1/auth/dev-token", r.http))
        .json(&json!({"name": name}))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    v["session"]["token"].as_str().expect("token").to_string()
}

async fn hosts(r: &Relay, token: &str) -> (u16, Value) {
    let res = reqwest::Client::new()
        .get(format!("{}/v1/remote/hosts", r.http))
        .bearer_auth(token)
        .send()
        .await
        .expect("send");
    let status = res.status().as_u16();
    (status, res.json().await.unwrap_or(Value::Null))
}

struct Laptop {
    node: Node,
    files: LanFiles,
    fp: String,
    host: RemoteHost,
}

async fn laptop(dir: &std::path::Path, r: &Relay, token: &str) -> Laptop {
    let node = Node::open(NodeConfig::new(dir, "n-laptop", "ws-local-mark", "p-mark"))
        .await
        .expect("laptop node");
    let files = LanFiles::new(dir);
    let key = files.key().expect("key");
    let fp = noise::fingerprint(&key.public);
    let host = RemoteHost::start(
        node.clone(),
        files.clone(),
        key,
        RemoteHostConfig {
            relay_url: r.http.clone(),
            token: token.into(),
            name: "Mark's MacBook".into(),
        },
    );
    Laptop {
        node,
        files,
        fp,
        host,
    }
}

fn person(node: &Node, id: &str, name: &str) -> Op {
    node.make_op(
        "p-mark",
        OpBody::put(Person {
            id: id.into(),
            name: name.into(),
            initials: name[..2].to_uppercase(),
        }),
    )
}

/// A phone's replica of the laptop's workspace, syncing through the relay.
async fn phone(
    dir: &std::path::Path,
    r: &Relay,
    token: &str,
    host: &Value,
    fingerprint: &str,
    key: &StaticKey,
    pair: Option<String>,
) -> Node {
    let node = Node::open(NodeConfig::new(
        dir,
        "n-phone",
        host["workspaceId"].as_str().expect("ws"),
        host["personId"].as_str().expect("person"),
    ))
    .await
    .expect("phone node");
    node.connect_peer(
        fingerprint,
        Arc::new(RelayDialConnector {
            relay_url: r.http.clone(),
            token: token.into(),
            node_id: host["nodeId"].as_str().expect("node").into(),
            fingerprint: fingerprint.into(),
            key: key.clone(),
        }),
        pair.map(|c| format!("pair:{c}")),
    )
    .expect("connect");
    node
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn phone_reaches_the_laptop_workspace_through_the_relay() {
    let tmp = tempfile::tempdir().expect("tmp");
    let r = relay(dev_config()).await;
    let mark = token(&r, "mark").await;
    let lin = token(&r, "lin").await;

    let laptop = laptop(&tmp.path().join("laptop"), &r, &mark).await;
    // Local threads from before remote access was on.
    laptop
        .node
        .apply_ops(vec![person(&laptop.node, "p-local", "Local")])
        .expect("apply");
    let mut status = laptop.host.watch();
    tokio::time::timeout(
        Duration::from_secs(10),
        status.wait_for(|s| matches!(s, RemoteHostStatus::Online { devices: 0 })),
    )
    .await
    .expect("online in time")
    .expect("status");

    // The phone lists Mark's computers; Lin sees none of them.
    let (code, listed) = hosts(&r, &mark).await;
    assert_eq!(code, 200);
    let host = listed["hosts"][0].clone();
    assert_eq!(host["nodeId"], "n-laptop");
    assert_eq!(host["name"], "Mark's MacBook");
    assert_eq!(host["workspaceId"], "ws-local-mark");
    assert_eq!(host["personId"], "p-mark");
    assert_eq!(host["fingerprint"], laptop.fp.as_str());
    assert_eq!(hosts(&r, &lin).await.1["hosts"], json!([]));

    // The laptop shows a pairing key; the phone checks the listed fingerprint against it.
    let pair_code = laptop.files.create_code(600).expect("code");
    let typed = pairing_key(&pair_code, &laptop.fp);
    let (code_part, prefix) = parse_pairing_key(&typed).expect("pairing key");
    assert!(fingerprint_matches(
        host["fingerprint"].as_str().expect("fp"),
        &prefix
    ));

    let phone_key = noise::generate_key().expect("key");
    let phone_node = phone(
        &tmp.path().join("phone"),
        &r,
        &mark,
        &host,
        &laptop.fp,
        &phone_key,
        Some(code_part),
    )
    .await;
    eventually("the phone has the laptop's local threads", || {
        phone_node.with_state(|s| s.people.contains_key("p-local"))
    })
    .await;
    assert_eq!(laptop.files.devices().len(), 1, "the phone is paired");
    assert!(
        matches!(
            laptop.host.status(),
            RemoteHostStatus::Online { devices: 1 }
        ),
        "{:?}",
        laptop.host.status()
    );

    // Live, both ways: the phone steers, the laptop answers.
    phone_node
        .apply_ops(vec![person(&phone_node, "p-from-phone", "Phone")])
        .expect("apply");
    eventually("the phone's change reaches the laptop", || {
        laptop
            .node
            .with_state(|s| s.people.contains_key("p-from-phone"))
    })
    .await;
    laptop
        .node
        .apply_ops(vec![person(&laptop.node, "p-from-laptop", "Laptop")])
        .expect("apply");
    eventually("the laptop's change reaches the phone", || {
        phone_node.with_state(|s| s.people.contains_key("p-from-laptop"))
    })
    .await;
    // The relay stored none of it: no op reached its log.
    assert_eq!(
        r.state
            .hub
            .log()
            .head("ws-local-mark")
            .await
            .expect("relay log head"),
        0
    );
    phone_node.disconnect_peer();

    // Paired once: later connections need no code.
    let again = phone(
        &tmp.path().join("phone2"),
        &r,
        &mark,
        &host,
        &laptop.fp,
        &phone_key,
        None,
    )
    .await;
    eventually("a paired phone reconnects without a code", || {
        again.with_state(|s| s.people.contains_key("p-from-laptop"))
    })
    .await;
    again.disconnect_peer();

    // A phone that is not paired gets nothing, and neither does a fingerprint the laptop doesn't have.
    let stranger = phone(
        &tmp.path().join("stranger"),
        &r,
        &mark,
        &host,
        &laptop.fp,
        &noise::generate_key().expect("key"),
        None,
    )
    .await;
    let wrong_fp = phone(
        &tmp.path().join("wrongfp"),
        &r,
        &mark,
        &host,
        &"0".repeat(64),
        &phone_key,
        None,
    )
    .await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(!stranger.with_state(|s| s.people.contains_key("p-local")));
    assert!(!wrong_fp.with_state(|s| s.people.contains_key("p-local")));
    stranger.disconnect_peer();
    wrong_fp.disconnect_peer();

    // Lin cannot dial Mark's laptop, even with its node id.
    let res = reqwest::Client::new()
        .get(format!("{}/v1/remote/dial?nodeId=n-laptop", r.http))
        .bearer_auth(&lin)
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .expect("send");
    assert_eq!(res.status().as_u16(), 404);

    // Forgetting the phone cuts it off; it must pair again.
    let device = laptop.files.devices()[0].public_key.clone();
    assert!(laptop.files.remove_device(&device).expect("forget"));
    assert!(laptop.files.devices().is_empty());

    // Turning remote access off takes the laptop off the list.
    laptop.host.stop();
    eventually("the laptop leaves the list", || {
        r.state.remote.hosts_of("p-dev-mark").is_empty()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_access_needs_astra_pro_where_the_relay_sells_it() {
    let tmp = tempfile::tempdir().expect("tmp");
    let r = relay(ServerConfig {
        stripe: astra_server::billing::StripeConfig {
            secret_key: Some("sk_test_relay".into()),
            webhook_secret: Some("whsec_test".into()),
            pro_price_id: Some("price_pro".into()),
            member_pro_price_id: None,
            member_max_price_id: None,
            automatic_tax: false,
            trial_days: 0,
            portal_configuration: None,
            api_base: "http://127.0.0.1:9".into(),
        },
        ..dev_config()
    })
    .await;
    let mark = token(&r, "mark").await;

    // Free: refused, and the laptop says so.
    assert_eq!(hosts(&r, &mark).await.0, 403);
    assert_eq!(hosts(&r, &mark).await.1["error"], "proRequired");
    assert_eq!(hosts(&r, "not-a-token").await.0, 401);
    let laptop = laptop(&tmp.path().join("laptop"), &r, &mark).await;
    let mut status = laptop.host.watch();
    tokio::time::timeout(
        Duration::from_secs(10),
        status.wait_for(|s| *s == RemoteHostStatus::ProRequired),
    )
    .await
    .expect("refused in time")
    .expect("status");
    laptop.host.stop();

    // On Astra Member: allowed.
    r.state
        .billing
        .record(&astra_server::billing::Subscription {
            person_id: "p-dev-mark".into(),
            customer_id: Some("cus_1".into()),
            subscription_id: Some("sub_1".into()),
            tier: PlanTier::Pro,
            renews_at: None,
            cancel_at_period_end: false,
            level: None,
            trial_ends_at: None,
            event_at: 1,
        })
        .await
        .expect("record");
    assert_eq!(hosts(&r, &mark).await.0, 200);
    let laptop2 = self::laptop(&tmp.path().join("laptop2"), &r, &mark).await;
    let mut status = laptop2.host.watch();
    tokio::time::timeout(
        Duration::from_secs(10),
        status.wait_for(|s| matches!(s, RemoteHostStatus::Online { .. })),
    )
    .await
    .expect("online in time")
    .expect("status");

    // An expired session is not retried.
    let bad = RemoteHost::start(
        laptop2.node.clone(),
        laptop2.files.clone(),
        laptop2.files.key().expect("key"),
        RemoteHostConfig {
            relay_url: r.http.clone(),
            token: "expired".into(),
            name: "Mac".into(),
        },
    );
    let mut status = bad.watch();
    tokio::time::timeout(
        Duration::from_secs(10),
        status.wait_for(|s| *s == RemoteHostStatus::Unauthorized),
    )
    .await
    .expect("refused in time")
    .expect("status");
}

/// Opens the dial WebSocket the way a browser must: no `Authorization` header, the session offered as a
/// subprotocol. Returns the socket and the subprotocol the relay selected, or the HTTP status of a refusal.
async fn browser_dial(
    r: &Relay,
    node_id: &str,
    protocols: &str,
) -> Result<
    (
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        Option<String>,
    ),
    u16,
> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let url = format!(
        "{}/v1/remote/dial?nodeId={node_id}",
        r.http.replace("http://", "ws://")
    );
    let mut req = url.into_client_request().expect("request");
    req.headers_mut()
        .insert("sec-websocket-protocol", protocols.parse().expect("header"));
    match tokio_tungstenite::connect_async(req).await {
        Ok((ws, res)) => {
            let selected = res
                .headers()
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            Ok((ws, selected))
        }
        Err(tokio_tungstenite::tungstenite::Error::Http(res)) => Err(res.status().as_u16()),
        Err(e) => panic!("dial failed: {e}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_browser_dials_with_its_session_in_a_subprotocol() {
    use futures::{SinkExt, StreamExt};

    let tmp = tempfile::tempdir().expect("tmp");
    let r = relay(dev_config()).await;
    let mark = token(&r, "mark").await;
    let lin = token(&r, "lin").await;
    let laptop = laptop(&tmp.path().join("laptop"), &r, &mark).await;
    let mut status = laptop.host.watch();
    tokio::time::timeout(
        Duration::from_secs(10),
        status.wait_for(|s| matches!(s, RemoteHostStatus::Online { devices: 0 })),
    )
    .await
    .expect("online in time")
    .expect("status");

    // No session, a bad one, someone else's, or a token without the named subprotocol: refused before upgrade.
    assert_eq!(
        browser_dial(&r, "n-laptop", "astra-remote").await.err(),
        Some(401)
    );
    assert_eq!(
        browser_dial(&r, "n-laptop", "astra-remote, bearer.not-a-token")
            .await
            .err(),
        Some(401)
    );
    assert_eq!(
        browser_dial(&r, "n-laptop", &format!("bearer.{mark}"))
            .await
            .err(),
        Some(401)
    );
    assert_eq!(
        browser_dial(&r, "n-laptop", &format!("astra-remote, bearer.{lin}"))
            .await
            .err(),
        Some(404),
        "Lin cannot reach Mark's computer"
    );

    // Mark's browser gets through, and the relay names the subprotocol it selected (never the token).
    let (ws, selected) = browser_dial(&r, "n-laptop", &format!("astra-remote, bearer.{mark}"))
        .await
        .expect("dial");
    assert_eq!(selected.as_deref(), Some("astra-remote"));

    // The same Noise session and pairing as a phone, end to end with the laptop.
    let code = laptop.files.create_code(600).expect("code");
    let key = noise::generate_key().expect("key");
    let mut t = noise::noise_transport(ws, &laptop.fp, &key)
        .await
        .expect("noise");
    t.sink
        .send(ClientFrame::Hello {
            workspace_id: "ws-local-mark".into(),
            node_id: "n-web-1".into(),
            cursor: 0,
            token: Some(format!("pair:{code}")),
        })
        .await
        .expect("hello");
    let first = tokio::time::timeout(Duration::from_secs(10), t.stream.next())
        .await
        .expect("answer in time")
        .expect("frame")
        .expect("decoded");
    assert!(matches!(first, ServerFrame::Welcome { .. }), "{first:?}");
    assert_eq!(laptop.files.devices().len(), 1, "the browser is paired");
}
