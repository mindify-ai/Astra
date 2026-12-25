//! Working on a computer from the phone, with nothing mocked: a relay, a real runner node with an agent and a git
//! repository, and the phone core starting a mission there, answering it and merging the result.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use astra_mobile::{
    ApprovalState, Astra, AstraError, DiffKind, MissionLine, MissionStatus, MissionView, Notice,
    Who, Workspace, WorkspaceListener,
};
use astra_node::{Node, NodeConfig, RelayConfig};
use astra_protocol::{
    Adapter, Agent, AgentCategory, AgentStatus, Approval, CommandPolicy, Entity, OpBody,
    RepoSource, Repository, RunsOn,
};
use astra_server::{ServerConfig, build_state, serve};
use tokio::sync::watch;

/// An agent that plays whatever role it is given: the builder writes a file, and writes another when thanked.
const AGENT: &str = r#"p=$(cat)
case "$p" in
  *"Thank you"*) echo thanks > thanks.txt; echo "You're welcome.";;
  *"You are the builder"*) echo hi > hello.txt; echo "Wrote hello.txt.";;
  *) echo "Done.";;
esac"#;

struct Changes(Sender<()>);
impl WorkspaceListener for Changes {
    fn workspace_changed(&self) {
        let _ = self.0.send(());
    }
}

/// Waits the way an app does: reads again only when told that something changed.
fn until<T>(changed: &Receiver<()>, what: &str, read: impl Fn() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(found) = read() {
            return found;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(changed.recv_timeout(left).is_ok(), "{what}: never happened");
    }
}

fn mission(workspace: &Workspace, id: &str) -> MissionView {
    workspace.mission(id.into()).expect("the mission")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn starts_a_mission_on_the_computer_answers_it_and_merges() {
    let (_stop, rx) = watch::channel(false);
    let config = ServerConfig {
        dev_auth: true,
        jwt_secret: Some("test-secret-at-least-32-bytes-long".into()),
        ..ServerConfig::default()
    };
    let state = build_state(config, rx.clone()).await.expect("state");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let relay = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(serve(listener, state, rx));

    let tmp = tempfile::tempdir().expect("dir");
    let astra = Astra::new(tmp.path().join("phone").to_string_lossy().into_owned()).expect("core");
    let session = astra
        .developer_sign_in(relay.clone(), "Lin".into())
        .await
        .expect("sign in");
    let (tx, changed) = channel();
    let workspace = astra
        .open(session.clone(), Arc::new(Changes(tx)))
        .await
        .expect("open");
    assert!(workspace.start_options().computers.is_empty());
    assert_eq!(
        workspace.start_mission("Do it".into(), "r-1".into(), "n-computer".into()),
        Err(AstraError::CannotStart),
        "nowhere to run it yet"
    );

    // The computer: signed in as the same person, running agents, with a repository on its disk.
    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(&repo).expect("mkdir");
    astra_runtime::git::init_repo(&repo, "main", &[("README.md", "# app\n")]).expect("init");
    let mut config = NodeConfig::new(
        tmp.path().join("computer"),
        "n-computer",
        &session.workspace_id,
        &session.person_id,
    );
    config.runtime = true;
    config.name = Some("Desk".into());
    config.relay = Some(RelayConfig {
        url: relay,
        token: session.token.clone(),
    });
    let computer = Node::open(config).await.expect("computer");
    let put = |entity: Entity| {
        let op = computer.make_op(session.person_id.clone(), OpBody::Put { entity });
        computer.apply_ops(vec![op]).expect("put");
    };
    put(Entity::Repository(Repository {
        id: "r-1".into(),
        name: "acme/app".into(),
        source: RepoSource::Local,
        default_branch: "main".into(),
        path: Some(repo.to_string_lossy().into_owned()),
        remote_url: None,
    }));
    put(Entity::Agent(Agent {
        id: "a-one".into(),
        name: "Shell".into(),
        vendor: "TEST".into(),
        category: AgentCategory::CodingAgent,
        transport: "CLI".into(),
        adapter: Some(Adapter::Command {
            command: "sh".into(),
            args: vec!["-c".into(), AGENT.into()],
        }),
        runs_on: RunsOn::Local,
        node_id: Some("n-computer".into()),
        command_policy: CommandPolicy::Auto,
        status: AgentStatus::Connected,
        requires_network: false,
    }));

    // The phone learns where a mission can run.
    let options = until(&changed, "a computer and a repository", || {
        let o = workspace.start_options();
        (!o.computers.is_empty() && !o.repositories.is_empty()).then_some(o)
    });
    assert_eq!(options.repositories[0].name, "acme/app");
    assert_eq!(
        (
            options.computers[0].name.as_str(),
            options.computers[0].agents
        ),
        ("Desk", 1)
    );
    assert_eq!(
        workspace.start_mission("  ".into(), "r-1".into(), "n-computer".into()),
        Err(AstraError::CannotStart)
    );

    // It starts one. The goal is in the thread at once, before the computer has heard of it.
    let id = workspace
        .start_mission(
            "Add a greeting file. Keep it short.".into(),
            options.repositories[0].id.clone(),
            options.computers[0].id.clone(),
        )
        .expect("start");
    let view = mission(&workspace, &id);
    assert_eq!(view.title, "Add a greeting file");
    assert_eq!(view.branch, "astra/add-a-greeting-file");
    assert_eq!(view.computer.as_deref(), Some("Desk"));
    assert_eq!(view.messages.len(), 1);
    assert_eq!(view.messages[0].who, Who::You);
    assert!(view.messages[0].at > 0);
    assert!(view.may_send && view.may_merge);
    assert!(workspace.view().active.iter().any(|m| m.id == id));

    // The computer seats a team, the agents work, and the result comes back with its changes.
    let view = until(&changed, "a result", || {
        Some(mission(&workspace, &id)).filter(|v| !v.results.is_empty())
    });
    assert!(!view.agents.is_empty());
    assert!(
        view.messages
            .iter()
            .any(|m| matches!(&m.who, Who::Agent { name, .. } if name == "Shell")),
        "{:?}",
        view.messages
    );
    assert_eq!(view.notice, None);
    let result = view.results[0].clone();
    assert!(result.files >= 1 && result.additions >= 1);
    let diff = workspace.result_diff(result.id.clone());
    let file = diff
        .iter()
        .find(|f| f.path == "hello.txt")
        .expect("hello.txt");
    assert_eq!((file.additions, file.deletions, file.more), (1, 0, 0));
    assert!(
        file.lines
            .iter()
            .any(|l| l.kind == DiffKind::Added && l.text.contains("hi"))
    );

    // A word from the phone lands in the thread.
    workspace
        .send_message(id.clone(), " Thank you. ".into())
        .expect("send");
    let view = mission(&workspace, &id);
    let last = view.messages.last().expect("a message");
    assert_eq!((&last.who, last.body.as_str()), (&Who::You, "Thank you."));
    // Its agents had stopped, so the builder picks the work up again with those words and answers. What it
    // changes this time is part of the result.
    let said = view.messages.len();
    let view = until(&changed, "the agent's answer", || {
        Some(mission(&workspace, &id)).filter(|v| {
            v.messages.len() > said
                && matches!(v.messages.last().map(|m| &m.who), Some(Who::Agent { .. }))
                && !v.results.is_empty()
                && v.line == MissionLine::PickResult
                && v.agents
                    .iter()
                    .all(|a| a.status == astra_mobile::AgentStatus::Done)
        })
    });
    assert_eq!(view.notice, None);
    assert_eq!(
        view.messages.last().map(|m| m.body.as_str()),
        Some("You're welcome.")
    );
    let result = until(&changed, "the result with both files", || {
        mission(&workspace, &id)
            .results
            .into_iter()
            .find(|r| r.files == 2)
    });

    // An agent asks before going on; the phone answers and the computer records who did.
    let approval = Approval {
        id: "ap-1".into(),
        mission_id: id.clone(),
        mission_agent_id: view.agents[0].id.clone(),
        prompt: "Run the migration?".into(),
        command: Some("make migrate".into()),
        state: astra_protocol::ApprovalState::Pending,
        decided_by: None,
        decided_at: None,
    };
    let op = computer.make_op(
        "n-computer",
        OpBody::Put {
            entity: Entity::Approval(approval),
        },
    );
    computer.apply_ops(vec![op]).expect("ask");
    let asked = until(&changed, "the question", || {
        mission(&workspace, &id).waiting.first().cloned()
    });
    assert_eq!(asked.command.as_deref(), Some("make migrate"));
    assert_eq!(asked.state, ApprovalState::Pending);
    assert!(asked.may_decide);
    workspace.decide(asked.id.clone(), true).expect("approve");
    until(&changed, "the answer", || {
        mission(&workspace, &id).waiting.is_empty().then_some(())
    });

    // Answering twice is refused, and the phone says why in the computer's words.
    workspace.decide(asked.id, false).expect("deny");
    let notice = until(&changed, "the refusal", || mission(&workspace, &id).notice);
    assert!(
        matches!(&notice, Notice::Refused { detail } if detail.contains("already decided")),
        "{notice:?}"
    );

    // Merging happens on the computer, in its repository.
    workspace.merge(result.id).expect("merge");
    let view = until(&changed, "the merge", || {
        Some(mission(&workspace, &id)).filter(|v| {
            v.line
                == MissionLine::Status {
                    status: MissionStatus::Merged,
                }
        })
    });
    assert!(view.results.is_empty() && !view.may_merge);
    assert_eq!(
        view.notice, None,
        "a command that worked clears the refusal"
    );
    assert!(workspace.view().done.iter().any(|m| m.id == id));
    let head = std::process::Command::new("git")
        .args(["-C", &repo.to_string_lossy(), "show", "main:hello.txt"])
        .output()
        .expect("git");
    assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "hi");
    assert!(
        repo.join("thanks.txt").exists() || {
            let thanks = std::process::Command::new("git")
                .args(["-C", &repo.to_string_lossy(), "show", "main:thanks.txt"])
                .output()
                .expect("git");
            String::from_utf8_lossy(&thanks.stdout).trim() == "thanks"
        }
    );

    assert_eq!(workspace.mission("m-nowhere".into()), None);
    workspace.stop();
    computer.shutdown();
}
