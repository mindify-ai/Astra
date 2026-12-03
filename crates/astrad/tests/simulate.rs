//! `astrad simulate`: the way an agent of any vendor runs a model from its shell.

use std::process::Command;

#[test]
fn simulate_writes_the_series_and_prints_a_summary() {
    let dir = tempfile::tempdir().expect("tmp");
    let fixture = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/sim/sir.sim.json"
    );
    let model = dir.path().join("sir.sim.json");
    std::fs::copy(fixture, &model).expect("copy");

    let out = Command::new(env!("CARGO_BIN_EXE_astrad"))
        .arg("simulate")
        .arg(&model)
        .output()
        .expect("run astrad");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.starts_with("SIR epidemic: ode, 121 points"),
        "{stdout}"
    );
    let csv = std::fs::read_to_string(dir.path().join("sir.sim.csv")).expect("csv");
    assert!(csv.starts_with("time,S,I,R\n0,990,10,0\n"), "{csv}");
    assert_eq!(csv.lines().count(), 122);

    std::fs::write(&model, r#"{"duration": 1, "species": {}, "reactions": []}"#).expect("write");
    let bad = Command::new(env!("CARGO_BIN_EXE_astrad"))
        .arg("simulate")
        .arg(&model)
        .output()
        .expect("run astrad");
    assert!(!bad.status.success());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("invalid model"));
}
