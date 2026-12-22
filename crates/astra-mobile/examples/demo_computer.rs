//! Stands in for the person's computer when trying the phone apps, or testing them, against a local relay:
//! signs in by name, shares the demo workspace's missions, then renames one every two seconds so the phone has
//! something live to show.
//!
//! ```sh
//! ASTRA_DEV_AUTH=1 PORT=8787 cargo run -p astra-server
//! cargo run -p astra-mobile --example demo_computer -- http://127.0.0.1:8787 Lin
//! ```

use std::time::Duration;

use astra_mobile::Astra;
use astra_node::{Node, NodeConfig, RelayConfig};
use astra_protocol::{Entity, EntityKind, OpBody, Seed};

type Error = Box<dyn std::error::Error>;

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

    let mut config = NodeConfig::new(
        dir.join("computer"),
        "n-demo-computer",
        &session.workspace_id,
        &session.person_id,
    );
    config.relay = Some(RelayConfig {
        url: session.server.clone(),
        token: session.token.clone(),
    });
    let node = Node::open(config).await?;
    let seed: Seed = serde_json::from_str(include_str!("../../../fixtures/seed.json"))?;
    let ops = seed
        .entities
        .into_iter()
        .filter_map(|entity| {
            // The relay takes a result only from the node that made it, the rest from the person.
            let actor = match &entity {
                Entity::Result(_) => node.node_id(),
                Entity::Repository(_) | Entity::Mission(_) | Entity::MissionAgent(_) => {
                    &session.person_id
                }
                _ => return None,
            };
            Some(node.make_op(actor, OpBody::Put { entity }))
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
