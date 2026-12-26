//! Writing to an agent after its part of the mission has ended: it works again, and what it changes is part of
//! the result, so a person who asks for one more thing and then merges gets it.

mod common;

use astra_protocol::*;
use astra_runtime::git;
use common::*;

const AGENT: &str = r#"p=$(cat)
case "$p" in
  *"Also add a farewell"*) echo bye > bye.txt; echo "Added bye.txt.";;
  *"Say hello"*) echo "Hello.";;
  *"You are the builder"*) echo hi > hello.txt; echo "built";;
  *) echo "ok";;
esac"#;

fn paths(s: &State) -> Vec<String> {
    let mut paths: Vec<String> = s.results["res-m-1"]
        .diff
        .iter()
        .map(|f| f.path.clone())
        .collect();
    paths.sort();
    paths
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_an_agent_changes_after_its_result_joins_the_result_and_the_merge() {
    let tmp = tempfile::tempdir().expect("tmp");
    let repo_path = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_path).expect("mkdir");
    git::init_repo(&repo_path, "main", &[("README.md", "# app\n")]).expect("init");
    let Entity::Mission(mut m) = mission("m-1", MissionMode::Split, "astra/auto") else {
        unreachable!("mission() makes a mission")
    };
    m.goal = "Fix the typo in the README title.".into();
    m.decision = Some(Decision::pending(DecisionSource::Rules));
    let mut state = State::new("ws", "p-owner");
    for e in [
        person("p-owner"),
        repo(&repo_path),
        agent(
            "a-one",
            Adapter::Command {
                command: "sh".into(),
                args: vec!["-c".into(), AGENT.into()],
            },
            CommandPolicy::Auto,
        ),
        Entity::Mission(m),
        membership("m-1", "p-owner", Access::Owner),
    ] {
        state.insert(e);
    }
    let host = TestHost::new(state);
    let orch = orchestrator(host.clone(), &tmp.path().join("data"));
    host.command(
        &orch,
        "p-owner",
        Command::StartMission {
            mission_id: "m-1".into(),
        },
    );
    let builder = wait_for(&host, "the result", |s, _| {
        s.results.get("res-m-1")?;
        (s.missions["m-1"].status == MissionStatus::NeedsYou).then(|| {
            s.mission_agents
                .values()
                .find(|a| a.role == Role::Builder)
                .map(|a| a.id.clone())
        })?
    })
    .await;
    assert_eq!(paths(&host.state()), ["hello.txt"]);

    // One more thing, asked of the builder, which had finished.
    let ask = |body: &str| {
        host.command(
            &orch,
            "p-owner",
            Command::SendMessage {
                mission_id: "m-1".into(),
                to: Some(builder.clone()),
                body: body.into(),
                side: None,
            },
        )
    };
    let op = ask("Also add a farewell file.");
    wait_for(&host, "the follow-up in the result", |s, _| {
        (paths(s) == ["bye.txt", "hello.txt"]
            && s.mission_agents[&builder].status == MissionAgentStatus::Done)
            .then_some(())
    })
    .await;
    assert_eq!(host.result_of(&op), Some((true, None)));
    let s = host.state();
    assert_eq!(s.results["res-m-1"].stats.files, 2);
    assert_eq!(s.missions["m-1"].stats.map(|stats| stats.files), Some(2));
    assert_eq!(s.missions["m-1"].status, MissionStatus::NeedsYou);

    // A question that changes nothing leaves the result as it is, and the agent done again.
    let said = s.messages.len();
    ask("Say hello.");
    wait_for(&host, "the answer", |s, _| {
        (s.messages.len() > said
            && s.messages.values().any(|m| m.body.contains("Hello."))
            && s.mission_agents[&builder].status == MissionAgentStatus::Done)
            .then_some(())
    })
    .await;
    assert_eq!(paths(&host.state()), ["bye.txt", "hello.txt"]);

    // The merge takes both files.
    let merge = host.command(
        &orch,
        "p-owner",
        Command::Merge {
            result_id: "res-m-1".into(),
        },
    );
    wait_for(&host, "the merge", |s, _| {
        (s.missions["m-1"].status == MissionStatus::Merged).then_some(())
    })
    .await;
    assert_eq!(host.result_of(&merge), Some((true, None)));
    for (file, text) in [("hello.txt", "hi"), ("bye.txt", "bye")] {
        let out = std::process::Command::new("git")
            .args([
                "-C",
                &repo_path.to_string_lossy(),
                "show",
                &format!("main:{file}"),
            ])
            .output()
            .expect("git");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), text, "{file}");
    }
}
