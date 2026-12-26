//! Stands in for the person's computer when trying the phone apps, or testing them, against a local relay. It is
//! a real runner node: it signs in by name, shares the demo workspace's missions as that person's own, and runs
//! the missions the phone starts in a small repository of its own, with one agent that writes a file. It also
//! renames one mission every two seconds, so the phone has something live to show.
//!
//! ```sh
//! ASTRA_DEV_AUTH=1 PORT=8787 cargo run -p astra-server
//! cargo run -p astra-mobile --example demo_computer -- http://127.0.0.1:8787 Lin
//! ```

use std::time::Duration;

use astra_mobile::Astra;
use astra_node::{Node, NodeConfig, RelayConfig};
use astra_protocol::{
    Adapter, Agent, AgentCategory, AgentStatus, CommandPolicy, Entity, EntityKind, OpBody,
    RepoSource, Repository, RunsOn, Seed,
};

type Error = Box<dyn std::error::Error>;

const NODE: &str = "n-demo-computer";

/// Plays whatever role a mission gives it: the builder writes a file, everyone else agrees, and thanks are
/// answered.
const AGENT: &str = r#"p=$(cat)
case "$p" in
  *"Thank you"*) echo "You're welcome.";;
  *"You are the builder"*) echo "Hello from Astra" > hello.txt; echo "Wrote hello.txt.";;
  *) echo "Looks right.";;
esac"#;

#[tokio::main]
async fn main() -> Result<(), Error> {
    let mut args = std::env::args().skip(1);
    let (Some(server), Some(name)) = (args.next(), args.next()) else {
        return Err("usage: demo_computer <relay url> <developer name>".into());
    };
    let dir = std::env::temp_dir().join(format!("astra-demo-computer-{}", std::process::id()));
    let session = Astra::new(dir.to_string_lossy().into_owned())?
        .developer_sign_in(server, name)
        .await?;

    let repo = dir.join("demo-app");
    std::fs::create_dir_all(&repo)?;
    astra_runtime::git::init_repo(&repo, "main", &[("README.md", "# Demo app\n")])?;

    let mut config = NodeConfig::new(
        dir.join("computer"),
        NODE,
        &session.workspace_id,
        &session.person_id,
    );
    config.runtime = true;
    config.name = Some("Demo computer".into());
    config.relay = Some(RelayConfig {
        url: session.server.clone(),
        token: session.token.clone(),
    });
    let node = Node::open(config).await?;

    // The demo workspace is Mark's, on Mark's computer. Here it is this person's, on this one, so the phone may
    // answer and merge.
    let seed = include_str!("../../../fixtures/seed.json")
        .replace("p-mark", &session.person_id)
        .replace("n-mark-desktop", NODE);
    let seed: Seed = serde_json::from_str(&seed)?;
    let mut entities: Vec<Entity> = seed
        .entities
        .into_iter()
        .filter(|entity| {
            matches!(
                entity,
                Entity::Repository(_)
                    | Entity::Mission(_)
                    | Entity::MissionAgent(_)
                    | Entity::Membership(_)
                    | Entity::Message(_)
                    | Entity::Approval(_)
                    | Entity::Result(_)
            )
        })
        .collect();
    entities.push(Entity::Repository(Repository {
        id: "r-demo-app".into(),
        name: "demo/app".into(),
        source: RepoSource::Local,
        default_branch: "main".into(),
        path: Some(repo.to_string_lossy().into_owned()),
        remote_url: None,
    }));
    entities.push(Entity::Agent(Agent {
        id: "a-demo".into(),
        name: "Demo agent".into(),
        vendor: "ASTRA".into(),
        category: AgentCategory::CodingAgent,
        transport: "CLI".into(),
        adapter: Some(Adapter::Command {
            command: "sh".into(),
            args: vec!["-c".into(), AGENT.into()],
        }),
        runs_on: RunsOn::Local,
        node_id: Some(NODE.into()),
        command_policy: CommandPolicy::Auto,
        status: AgentStatus::Connected,
        requires_network: false,
    }));
    let ops = entities
        .into_iter()
        .map(|entity| {
            // The relay takes what a runner node writes only from that node, the rest from the person.
            let by_node = matches!(entity, Entity::Result(_) | Entity::Approval(_))
                || matches!(&entity, Entity::Message(m) if matches!(m.author, astra_protocol::Author::Agent { .. }));
            let actor = if by_node { NODE } else { &session.person_id };
            node.make_op(actor, OpBody::Put { entity })
        })
        .collect();
    node.apply_ops(ops)?;
    println!("Sharing the demo missions as {}.", session.person_name);

    let mission = "m-014";
    for n in 1u64.. {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let title = format!("Add rate limiting to the gateway, step {n}");
        node.apply_ops(vec![node.make_op(
            &session.person_id,
            OpBody::patch(EntityKind::Mission, mission, [("title", title.into())]),
        )])?;
    }
    Ok(())
}
