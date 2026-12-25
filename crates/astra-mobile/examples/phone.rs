//! The phone core without a phone: signs in to a relay by name and prints what the apps would show, then does
//! what a person would. For trying the core against `demo_computer` by hand.
//!
//! ```sh
//! cargo run -p astra-mobile --example phone -- http://127.0.0.1:8787 Lin
//! ```

use std::sync::Arc;
use std::time::Duration;

use astra_mobile::{Astra, WorkspaceListener};

struct Quiet;
impl WorkspaceListener for Quiet {
    fn workspace_changed(&self) {}
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let (Some(server), Some(name)) = (args.next(), args.next()) else {
        return Err("usage: phone <relay url> <developer name>".into());
    };
    let dir = std::env::temp_dir().join(format!("astra-demo-phone-{}", std::process::id()));
    let astra = Astra::new(dir.to_string_lossy().into_owned())?;
    let session = astra.developer_sign_in(server, name).await?;
    let workspace = astra.open(session, Arc::new(Quiet)).await?;
    tokio::time::sleep(Duration::from_secs(3)).await;

    let view = workspace.view();
    println!("{:#?}", view.active);
    if let Some(first) = view.active.iter().find(|m| m.id == "m-014") {
        let mission = workspace.mission(first.id.clone()).expect("the mission");
        println!(
            "{:#?}",
            (&mission.waiting, mission.may_send, mission.may_merge)
        );
        if let Some(asked) = mission.waiting.first() {
            workspace.decide(asked.id.clone(), true)?;
        }
    }
    let options = workspace.start_options();
    println!("{options:#?}");
    let repository = options.repositories.iter().find(|r| r.name == "demo/app");
    if let (Some(repository), Some(computer)) = (repository, options.computers.first()) {
        let id = workspace.start_mission(
            "Add a greeting file.".into(),
            repository.id.clone(),
            computer.id.clone(),
        )?;
        tokio::time::sleep(Duration::from_secs(5)).await;
        workspace.send_message(id.clone(), "Thank you".into())?;
        tokio::time::sleep(Duration::from_secs(5)).await;
        let mission = workspace.mission(id).expect("the mission");
        println!("{mission:#?}");
        println!(
            "{:#?}",
            workspace
                .mission("m-014".into())
                .map(|m| (m.waiting, m.notice, m.agents))
        );
    }
    workspace.stop();
    Ok(())
}
