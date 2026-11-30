//! A node syncing through a LAN hub at runtime (`Node::connect_peer`), as the desktop does through an SSH
//! tunnel to `astrad` on a remote host; and `astrad pair --json`.

use std::sync::Arc;
use std::time::Duration;

use astra_node::noise::{self, NoiseWsConnector, StaticKey};
use astra_node::{Node, NodeConfig};
use astra_protocol::*;
use astrad::lan::{LanState, router};
use astrad::pairing::LanFiles;

async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..600 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("timed out: {what}");
}

struct Hub {
    node: Node,
    files: LanFiles,
    url: String,
    fp: String,
}

async fn hub(dir: &std::path::Path, node_id: &str) -> Hub {
    let node = Node::open(NodeConfig::new(dir, node_id, "ws-local", "p-me"))
        .await
        .expect("hub node");
    let files = LanFiles::new(dir);
    let key = files.key().expect("key");
    let fp = noise::fingerprint(&key.public);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("ws://{}/v1/lan", listener.local_addr().expect("addr"));
    tokio::spawn(
        axum::serve(
            listener,
            router(LanState::new(node.clone(), files.clone(), key)),
        )
        .into_future(),
    );
    Hub {
        node,
        files,
        url,
        fp,
    }
}

fn person(node: &Node, id: &str, name: &str) -> Op {
    node.make_op(
        "p-me",
        OpBody::put(Person {
            id: id.into(),
            name: name.into(),
            initials: name[..2].to_uppercase(),
        }),
    )
}

fn connect(desk: &Node, hub: &Hub, key: &StaticKey) {
    let code = hub.files.create_code(60).expect("code");
    desk.connect_peer(
        &hub.fp,
        Arc::new(NoiseWsConnector {
            url: hub.url.clone(),
            fingerprint: hub.fp.clone(),
            key: key.clone(),
        }),
        Some(format!("pair:{code}")),
    )
    .expect("connect peer");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connects_to_a_peer_at_runtime_and_switches_peers() {
    let tmp = tempfile::tempdir().expect("tmp");
    let desk = Node::open(NodeConfig::new(
        tmp.path().join("desk"),
        "n-desk",
        "ws-local",
        "p-me",
    ))
    .await
    .expect("desk");
    let key = noise::generate_key().expect("key");
    let a = hub(&tmp.path().join("a"), "n-ssh-a").await;
    let b = hub(&tmp.path().join("b"), "n-ssh-b").await;

    // The desktop has history from before it ever connected; host A has its own.
    desk.apply_ops(vec![person(&desk, "p-desk", "Desk")])
        .expect("apply");
    a.node
        .apply_ops(vec![person(&a.node, "p-a", "Alpha")])
        .expect("apply");
    assert!(!desk.connectivity().online);

    connect(&desk, &a, &key);
    eventually("desk and A sync both ways", || {
        desk.with_state(|s| s.people.contains_key("p-a"))
            && a.node.with_state(|s| s.people.contains_key("p-desk"))
    })
    .await;
    eventually("online", || desk.connectivity().online).await;
    assert_eq!(a.files.devices().len(), 1, "the desktop paired with A");

    // Live changes flow while connected.
    desk.apply_ops(vec![person(&desk, "p-live", "Live")])
        .expect("apply");
    eventually("live op reaches A", || {
        a.node.with_state(|s| s.people.contains_key("p-live"))
    })
    .await;

    // A connected peer cannot be set while a relay owns the slot.
    let relayed = {
        let mut c = NodeConfig::new(tmp.path().join("relayed"), "n-r", "ws-local", "p-me");
        c.relay = Some(astra_node::RelayConfig {
            url: "ws://127.0.0.1:9/v1/sync".into(),
            token: "t".into(),
        });
        Node::open(c).await.expect("relayed node")
    };
    assert!(
        relayed
            .connect_peer(
                &a.fp,
                Arc::new(NoiseWsConnector {
                    url: a.url.clone(),
                    fingerprint: a.fp.clone(),
                    key: key.clone(),
                }),
                None,
            )
            .is_err()
    );
    relayed.shutdown();

    // Switch to B: the cursor resets, so B gets every local op and the desktop gets all of B.
    b.node
        .apply_ops(vec![person(&b.node, "p-b", "Bravo")])
        .expect("apply");
    connect(&desk, &b, &key);
    eventually("desk and B catch up both ways", || {
        desk.with_state(|s| s.people.contains_key("p-b"))
            && b.node
                .with_state(|s| s.people.contains_key("p-desk") && s.people.contains_key("p-live"))
    })
    .await;
    assert!(
        b.node.with_state(|s| !s.people.contains_key("p-a")),
        "ops the desktop received from A are A's, not the desktop's: they stay there"
    );

    // Disconnecting stops syncing.
    desk.disconnect_peer();
    eventually("offline", || !desk.connectivity().online).await;
    desk.apply_ops(vec![person(&desk, "p-after", "After")])
        .expect("apply");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(b.node.with_state(|s| !s.people.contains_key("p-after")));

    // Reconnecting to B (already paired: no code needed) resumes and sends what was missed.
    desk.connect_peer(
        &b.fp,
        Arc::new(NoiseWsConnector {
            url: b.url.clone(),
            fingerprint: b.fp.clone(),
            key: key.clone(),
        }),
        None,
    )
    .expect("reconnect");
    eventually("missed op reaches B", || {
        b.node.with_state(|s| s.people.contains_key("p-after"))
    })
    .await;
    desk.shutdown();
    a.node.shutdown();
    b.node.shutdown();
}

#[test]
fn pair_json_prints_one_machine_readable_line() {
    let tmp = tempfile::tempdir().expect("tmp");
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_astrad"))
        .args(["pair", "--json", "--host", "127.0.0.1", "--port", "7444"])
        .arg("--data-dir")
        .arg(tmp.path())
        .output()
        .expect("run astrad pair");
    assert!(out.status.success(), "{out:?}");
    let text = String::from_utf8(out.stdout).expect("utf8");
    assert_eq!(text.trim().lines().count(), 1, "{text}");
    let v: serde_json::Value = serde_json::from_str(text.trim()).expect("json");
    assert_eq!(v["host"], "127.0.0.1");
    assert_eq!(v["port"], 7444);
    let code = v["code"].as_str().expect("code");
    assert_eq!(code.len(), 8);
    let files = LanFiles::new(tmp.path());
    assert_eq!(
        v["fingerprint"],
        noise::fingerprint(&files.key().expect("key").public)
    );
    assert!(files.consume_code(code), "the printed code is live");
}
