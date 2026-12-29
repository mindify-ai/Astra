//! The phone core against a real relay: sign in, sync, work offline, catch up.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use astra_mobile::{
    Astra, AstraError, CodeProgress, Connection, MissionLine, MissionStatus, Session, Tone,
    Workspace, WorkspaceListener, WorkspaceView,
};
use astra_node::{Node, NodeConfig, RelayConfig};
use astra_protocol::{Entity, EntityKind, OpBody, Seed};
use astra_server::{ServerConfig, build_state, serve};
use tokio::sync::watch;

struct Relay {
    url: String,
    /// Keeps the server running.
    _stop: watch::Sender<bool>,
    state: astra_server::AppState,
}

async fn relay() -> Relay {
    let (stop, rx) = watch::channel(false);
    let config = ServerConfig {
        dev_auth: true,
        jwt_secret: Some("test-secret-at-least-32-bytes-long".into()),
        ..ServerConfig::default()
    };
    let state = build_state(config, rx.clone()).await.expect("state");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(serve(listener, state.clone(), rx));
    Relay {
        url: format!("http://{addr}"),
        _stop: stop,
        state,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Link {
    Up,
    /// Every connection is closed, and new ones too.
    Down,
    /// Open connections carry nothing any more and never say so: what a phone finds when it wakes.
    Dead,
}

/// The phone's network: everything it sends to the relay goes through here.
async fn network(relay: &Relay) -> (String, watch::Sender<Link>) {
    let to = relay.url.trim_start_matches("http://").to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("addr"));
    let (link, state) = watch::channel(Link::Up);
    tokio::spawn(async move {
        while let Ok((mut phone, _)) = listener.accept().await {
            let mut state = state.clone();
            let to = to.clone();
            tokio::spawn(async move {
                if *state.borrow_and_update() == Link::Down {
                    return;
                }
                let mut relay = tokio::net::TcpStream::connect(to).await.expect("relay");
                tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut phone, &mut relay) => return,
                    _ = state.changed() => {}
                }
                if *state.borrow() == Link::Dead {
                    std::future::pending::<()>().await;
                }
            });
        }
    });
    (url, link)
}

struct Changes(Sender<()>);
impl WorkspaceListener for Changes {
    fn workspace_changed(&self) {
        let _ = self.0.send(());
    }
}

fn changes() -> (Arc<dyn WorkspaceListener>, Receiver<()>) {
    let (tx, rx) = channel();
    (Arc::new(Changes(tx)), rx)
}

/// Waits the way an app does: reads the view again only when told that it changed.
fn until(
    workspace: &Workspace,
    changed: &Receiver<()>,
    what: &str,
    ok: impl Fn(&WorkspaceView) -> bool,
) -> WorkspaceView {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let view = workspace.view();
        if ok(&view) {
            return view;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(
            changed.recv_timeout(left).is_ok(),
            "{what}: never happened; last view {view:?}"
        );
    }
}

/// The person's computer, signed in to the same workspace, holding the demo missions.
async fn computer(relay: &Relay, session: &Session, dir: &std::path::Path) -> (Node, usize) {
    let mut config = NodeConfig::new(dir, "n-computer", &session.workspace_id, &session.person_id);
    config.relay = Some(RelayConfig {
        url: relay.url.clone(),
        token: session.token.clone(),
    });
    let node = Node::open(config).await.expect("computer");
    let seed: Seed =
        serde_json::from_str(include_str!("../../../fixtures/seed.json")).expect("seed");
    let mut missions = 0;
    let ops = seed
        .entities
        .into_iter()
        .filter(|e| {
            missions += usize::from(matches!(e, Entity::Mission(_)));
            matches!(
                e,
                Entity::Repository(_)
                    | Entity::Mission(_)
                    | Entity::MissionAgent(_)
                    | Entity::Result(_)
            )
        })
        .map(|entity| {
            let actor = match entity {
                Entity::Result(_) => node.node_id().to_string(),
                _ => session.person_id.clone(),
            };
            node.make_op(actor, OpBody::Put { entity })
        })
        .collect();
    node.apply_ops(ops).expect("apply");
    (node, missions)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signs_in_syncs_works_offline_and_catches_up() {
    let relay = relay().await;
    let (url, link) = network(&relay).await;
    let phone = tempfile::tempdir().expect("dir");
    let desk = tempfile::tempdir().expect("dir");
    let path = phone.path().to_string_lossy().into_owned();
    let astra = Astra::new(path.clone()).expect("core");

    let session = astra
        .developer_sign_in(url, "Lin".into())
        .await
        .expect("sign in");
    assert_eq!(session.person_name, "Lin");

    // Nothing there yet: online, waiting for a repository.
    let (listener, changed) = changes();
    let workspace = astra.open(session.clone(), listener).await.expect("open");
    assert_ne!(workspace.view().connection, Connection::Offline);
    let view = until(&workspace, &changed, "online", |v| {
        v.connection == Connection::Online
    });
    assert!(!view.has_repository);

    // The computer's missions arrive, and so does a change to one.
    let (computer, missions) = computer(&relay, &session, desk.path()).await;
    let view = until(&workspace, &changed, "first sync", |v| {
        v.active.len() + v.done.len() + v.archived.len() == missions
            && v.active.iter().any(|m| m.tone == Tone::NeedsYou)
    });
    assert!(view.has_repository);
    let finish = |id: &str| {
        let op = computer.make_op(
            session.person_id.clone(),
            OpBody::patch(EntityKind::Mission, id, [("status", "merged".into())]),
        );
        computer.apply_ops(vec![op]).expect("patch");
    };
    let merged = |v: &WorkspaceView, id: &str| {
        v.done.iter().any(|m| {
            m.id == id
                && m.line
                    == MissionLine::Status {
                        status: MissionStatus::Merged,
                    }
        })
    };
    let (first, second) = (view.active[0].id.clone(), view.active[1].id.clone());
    finish(&first);
    until(&workspace, &changed, "a live change", |v| merged(v, &first));

    // Closed and opened again in the same process, without the relay: everything is still there.
    workspace.stop();
    drop(workspace);
    link.send_replace(Link::Down);
    let nowhere = Session {
        server: "http://127.0.0.1:1".into(),
        ..session.clone()
    };
    let (listener, changed_offline) = changes();
    let empty = astra.open(nowhere, listener).await.expect("open");
    assert!(
        !empty.view().has_repository,
        "another server's workspace of the same name is kept apart"
    );
    until(&empty, &changed_offline, "offline after the grace", |v| {
        v.connection == Connection::Offline
    });
    drop(empty);
    let (listener, changed) = changes();
    let workspace = astra.open(session.clone(), listener).await.expect("open");
    assert!(merged(&workspace.view(), &first));

    until(&workspace, &changed, "offline", |v| {
        v.connection == Connection::Offline
    });

    // The network is back, and the phone is told.
    link.send_replace(Link::Up);
    workspace.network_available();
    until(&workspace, &changed, "online again", |v| {
        v.connection == Connection::Online
    });

    // The phone sleeps: its connection dies without a word while the computer keeps working. Brought to the
    // front, it catches up.
    link.send_replace(Link::Dead);
    finish(&second);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!merged(&workspace.view(), &second));
    workspace.came_to_front();
    until(&workspace, &changed, "catching up", |v| {
        v.connection == Connection::Online && merged(v, &second)
    });

    // Signing out removes this device's copy.
    workspace.stop();
    drop(workspace);
    astra.forget(session.clone()).expect("forget");
    astra.forget(session.clone()).expect("twice is fine");
    let left = std::fs::read_dir(phone.path().join("workspaces"))
        .expect("workspaces")
        .count();
    assert_eq!(left, 1, "only the other server's copy is left");
}

#[tokio::test(flavor = "multi_thread")]
async fn finishes_a_browser_sign_in_once_and_only_with_its_verifier() {
    let relay = relay().await;
    let dir = tempfile::tempdir().expect("dir");
    let astra = Astra::new(dir.path().to_string_lossy().into_owned()).expect("core");
    let session = astra
        .developer_sign_in(relay.url.clone(), "Lin".into())
        .await
        .expect("session");

    // The browser's part: the relay keeps a session for whoever holds the verifier, and calls the app back.
    let come_back = |url: &str| {
        let url = url::Url::parse(url).expect("url");
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["redirect"], astra_server::auth::APP_CALLBACK);
        let issued = astra_server::auth::Session {
            token: session.token.clone(),
            workspace_id: session.workspace_id.clone(),
            person: serde_json::json!({
                "kind": "person",
                "id": session.person_id,
                "name": session.person_name,
                "initials": "L",
            }),
            expires_at: session.expires_at.clone(),
        };
        let code = relay.state.oauth.insert(issued, q["challenge"].clone());
        format!("{}?astraCode={code}", q["redirect"])
    };

    let ours = astra.begin_sign_in(relay.url.clone()).expect("begin");
    let callback = come_back(&ours.url);
    assert!(callback.starts_with(&ours.callback_scheme));
    let done = astra
        .finish_sign_in(ours.clone(), callback.clone())
        .await
        .expect("finish");
    assert_eq!(done, session);
    assert_eq!(
        astra.finish_sign_in(ours.clone(), callback).await,
        Err(AstraError::Expired),
        "a code works once"
    );

    // Someone else's code, intercepted or injected, is worth nothing to this sign-in.
    let theirs = astra.begin_sign_in(relay.url.clone()).expect("begin");
    let callback = come_back(&theirs.url);
    assert_eq!(
        astra.finish_sign_in(ours.clone(), callback).await,
        Err(AstraError::Expired)
    );
    for (callback, error) in [
        (
            "ai.mindify.astra:/signin?authError=denied",
            AstraError::Denied,
        ),
        ("ai.mindify.astra:/signin", AstraError::Expired),
        ("https://evil.example.com/?astraCode=x", AstraError::Expired),
    ] {
        assert_eq!(
            astra.finish_sign_in(ours.clone(), callback.into()).await,
            Err(error)
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn says_what_went_wrong() {
    let relay = relay().await;
    let dir = tempfile::tempdir().expect("dir");
    let astra = Astra::new(dir.path().to_string_lossy().into_owned()).expect("core");
    // This relay has no GitHub app.
    assert_eq!(
        astra.begin_code_sign_in(relay.url.clone()).await.err(),
        Some(AstraError::NotOffered)
    );
    assert_eq!(
        astra
            .developer_sign_in("http://127.0.0.1:1".into(), "Lin".into())
            .await,
        Err(AstraError::Network)
    );
    assert_eq!(
        astra.begin_sign_in("not a server".into()).err(),
        Some(AstraError::BadServer)
    );
    // The type is part of the bindings.
    let _ = CodeProgress::Waiting;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn commander_thread_syncs_between_two_devices_without_creating_a_mission() {
    let relay = relay().await;
    let phone_dir = tempfile::tempdir().unwrap();
    let tablet_dir = tempfile::tempdir().unwrap();
    let phone = Astra::new(phone_dir.path().to_string_lossy().into_owned()).unwrap();
    let tablet = Astra::new(tablet_dir.path().to_string_lossy().into_owned()).unwrap();
    let session = phone
        .developer_sign_in(relay.url.clone(), "Lin".into())
        .await
        .unwrap();
    let (listener, phone_updates) = changes();
    let a = phone.open(session.clone(), listener).await.unwrap();
    let (listener, tablet_updates) = changes();
    let b = tablet.open(session, listener).await.unwrap();
    until(&a, &phone_updates, "phone online", |v| {
        v.connection == Connection::Online
    });
    until(&b, &tablet_updates, "tablet online", |v| {
        v.connection == Connection::Online
    });
    a.ask_commander("What needs me?".into(), false).unwrap();
    until(&b, &tablet_updates, "question", |v| {
        v.conversation.len() == 1
    });
    b.ask_commander("And what is blocked?".into(), false)
        .unwrap();
    let view = until(&a, &phone_updates, "follow-up", |v| {
        v.conversation.len() == 2
    });
    assert_eq!(view.conversation[0].body, "What needs me?");
    assert_eq!(view.conversation[1].body, "And what is blocked?");
    assert!(view.active.is_empty() && view.done.is_empty());
    a.ask_commander("New topic".into(), true).unwrap();
    until(&b, &tablet_updates, "new conversation", |v| {
        v.conversation.len() == 1 && v.conversation[0].body == "New topic"
    });
    a.stop();
    b.stop();
}
