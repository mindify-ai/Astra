//! The engine against known answers, and the shared fixtures in `fixtures/sim`.

use std::path::PathBuf;

use astra_biosim::{MAX_STEPS, Method, Model, SimError, output_path, run_file};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/sim")
        .join(name)
}

fn model(json: &str) -> Model {
    Model::parse(json).expect("model")
}

fn decay(method: &str, amount: u32) -> Model {
    model(&format!(
        r#"{{"method": "{method}", "duration": 10, "points": 11, "species": {{"A": {amount}}},
            "reactions": [{{"reactants": {{"A": 1}}, "rate": 0.3}}]}}"#
    ))
}

#[test]
fn ode_decay_matches_the_exact_solution() {
    let run = decay("ode", 100).run().expect("run");
    assert_eq!(run.species, ["A"]);
    assert_eq!(run.time.len(), 11);
    for (t, row) in run.time.iter().zip(&run.rows) {
        let exact = 100.0 * (-0.3 * t).exp();
        assert!(
            (row[0] - exact).abs() < 1e-4,
            "t={t}: {} vs {exact}",
            row[0]
        );
    }
}

#[test]
fn sir_conserves_people_and_matches_the_shared_series() {
    let text = std::fs::read_to_string(fixture("sir.sim.json")).expect("fixture");
    let run = model(&text).run().expect("run");
    assert_eq!(run.species, ["S", "I", "R"]);
    for row in &run.rows {
        assert!((row.iter().sum::<f64>() - 1000.0).abs() < 1e-3, "{row:?}");
    }
    // The CSV the TypeScript chart tests read. Compared as numbers, so a platform whose `pow` rounds
    // the step size differently still passes.
    let expected = std::fs::read_to_string(fixture("sir.sim.csv")).expect("fixture");
    let csv = run.to_csv();
    assert_eq!(csv.lines().next(), Some("time,S,I,R"));
    assert_eq!(csv.lines().count(), expected.lines().count());
    for (got, want) in csv.lines().zip(expected.lines()).skip(1) {
        for (g, w) in got.split(',').zip(want.split(',')) {
            let (g, w): (f64, f64) = (g.parse().expect("number"), w.parse().expect("number"));
            assert!((g - w).abs() <= 1e-4 * w.abs().max(1.0), "{got} vs {want}");
        }
    }
}

#[test]
fn hill_repression_makes_the_repressilator_oscillate() {
    let text = std::fs::read_to_string(fixture("repressilator.sim.json")).expect("fixture");
    let run = model(&text).run().expect("run");
    // After the transient, lacI still swings: count its peaks in the second half.
    let lac: Vec<f64> = run.rows[150..].iter().map(|r| r[0]).collect();
    let peaks = lac
        .windows(3)
        .filter(|w| w[1] > w[0] && w[1] > w[2])
        .count();
    let (min, max) = lac.iter().fold((f64::INFINITY, 0.0_f64), |(lo, hi), v| {
        (lo.min(*v), hi.max(*v))
    });
    assert!(
        peaks >= 2 && max > 2.0 * min,
        "peaks={peaks} min={min} max={max}"
    );
}

#[test]
fn ssa_repeats_for_a_seed_and_tracks_the_rate_equations() {
    let a = decay("ssa", 10_000).run().expect("run");
    let b = decay("ssa", 10_000).run().expect("run");
    assert_eq!(a, b);
    assert_eq!(a.method, Method::Ssa);
    let mut other = decay("ssa", 10_000);
    other.seed = 2;
    assert_ne!(other.run().expect("run").rows, a.rows);
    for (t, row) in a.time.iter().zip(&a.rows) {
        assert_eq!(row[0].fract(), 0.0);
        // Binomial spread around the exact mean: allow six standard deviations.
        let p = (-0.3 * t).exp();
        let sd = (10_000.0 * p * (1.0 - p)).sqrt();
        assert!(
            (row[0] - 10_000.0 * p).abs() <= 6.0 * sd + 1.0,
            "t={t}: {}",
            row[0]
        );
    }
    // Every molecule decays exactly once.
    assert!(a.steps <= 10_000);
}

#[test]
fn ssa_needs_enough_molecules_to_react() {
    // 2A -> B with one A left over: the last A can never react.
    let run = model(
        r#"{"method": "ssa", "duration": 1000, "points": 3, "species": {"A": 7, "B": 0},
            "reactions": [{"reactants": {"A": 2}, "products": {"B": 1}, "rate": 1}]}"#,
    )
    .run()
    .expect("run");
    assert_eq!(run.rows.last().expect("row"), &[1.0, 3.0]);
    assert_eq!(run.steps, 3);
}

#[test]
fn a_run_that_needs_too_many_steps_fails_instead_of_hanging() {
    let stiff = model(
        r#"{"duration": 1000000, "points": 2, "species": {"A": 1, "B": 0},
            "reactions": [{"reactants": {"A": 1}, "products": {"B": 1}, "rate": 1000000000},
                          {"reactants": {"B": 1}, "products": {"A": 1}, "rate": 700000000}]}"#,
    );
    let Err(SimError::Run(message)) = stiff.run() else {
        panic!("expected a run error");
    };
    assert!(
        message.contains(&MAX_STEPS.to_string()) && message.contains("stiff"),
        "{message}"
    );
    let busy = model(
        r#"{"method": "ssa", "duration": 1000, "points": 2, "species": {"A": 1000000},
            "reactions": [{"reactants": {"A": 1}, "products": {"A": 1}, "rate": 1000}]}"#,
    );
    assert!(matches!(busy.run(), Err(SimError::Run(m)) if m.contains("reaction events")));
}

#[test]
fn rejects_models_it_cannot_run() {
    let bad = |json: &str| match Model::parse(json) {
        Err(SimError::Model(m)) => m,
        other => panic!("expected an invalid model, got {other:?}"),
    };
    let with = |species: &str, reaction: &str| {
        format!(r#"{{"duration": 1, "species": {species}, "reactions": [{reaction}]}}"#)
    };
    let ok = r#"{"reactants": {"A": 1}, "rate": 1}"#;
    assert!(
        bad(&with(
            r#"{"A": 1}"#,
            r#"{"reactants": {"B": 1}, "rate": 1}"#
        ))
        .contains("unknown species B")
    );
    assert!(bad(&with(r#"{"A": 1, "A": 2}"#, ok)).contains("listed twice"));
    assert!(bad(&with(r#"{"time": 1}"#, ok)).contains("species name"));
    assert!(bad(&with(r#"{"a,b": 1}"#, ok)).contains("species name"));
    assert!(bad(&with(r#"{"A": -1}"#, ok)).contains("zero or more"));
    assert!(
        bad(&with(
            r#"{"A": 1}"#,
            r#"{"reactants": {"A": 1}, "rate": -1}"#
        ))
        .contains("rate")
    );
    assert!(bad(&with(r#"{"A": 1}"#, r#"{"rate": 1}"#)).contains("reactant or a product"));
    assert!(
        bad(&with(
            r#"{"A": 1}"#,
            r#"{"reactants": {"A": 9}, "rate": 1}"#
        ))
        .contains("stoichiometry")
    );
    assert!(bad(&with(
        r#"{"A": 1}"#,
        r#"{"reactants": {"A": 1}, "rate": 1, "regulators": [{"species": "A", "effect": "represses", "k": 0}]}"#
    ))
    .contains("regulator"));
    assert!(
        bad(&with(
            r#"{"A": 1}"#,
            r#"{"reactants": {"A": 1}, "rate": 1, "speed": 2}"#
        ))
        .contains("speed")
    );
    assert!(bad(r#"{"duration": 0, "species": {"A": 1}, "reactions": [{"reactants": {"A": 1}, "rate": 1}]}"#)
        .contains("duration"));
    assert!(bad(
        r#"{"duration": 1, "points": 5000, "species": {"A": 1}, "reactions": [{"reactants": {"A": 1}, "rate": 1}]}"#
    )
    .contains("points"));
    assert!(bad(
        r#"{"method": "ssa", "duration": 1, "species": {"A": 1.5}, "reactions": [{"reactants": {"A": 1}, "rate": 1}]}"#
    )
    .contains("whole number"));
}

#[test]
fn writes_the_series_beside_the_model() {
    assert_eq!(
        output_path("models/sir.sim.json".as_ref()),
        PathBuf::from("models/sir.sim.csv")
    );
    assert_eq!(
        output_path("sir.json".as_ref()),
        PathBuf::from("sir.sim.csv")
    );
    assert_eq!(
        output_path("a/model".as_ref()),
        PathBuf::from("a/model.sim.csv")
    );

    let dir = tempfile::tempdir().expect("tmp");
    let path = dir.path().join("decay.sim.json");
    std::fs::write(
        &path,
        r#"{"name": "Decay", "duration": 2, "points": 3, "species": {"A": 8, "B": 0},
            "reactions": [{"reactants": {"A": 1}, "products": {"B": 1}, "rate": 0}]}"#,
    )
    .expect("write");
    let out = dir.path().join("out/decay.sim.csv");
    let run = run_file(&path, &out).expect("run");
    assert_eq!(
        std::fs::read_to_string(&out).expect("csv"),
        "time,A,B\n0,8,0\n1,8,0\n2,8,0\n"
    );
    let summary = run.summary();
    assert!(
        summary.starts_with("Decay: ode, 3 points over 2 time units"),
        "{summary}"
    );
    assert!(
        summary.contains("species  final  min  max  peak at"),
        "{summary}"
    );
    assert!(matches!(
        run_file(&dir.path().join("missing.sim.json"), &out),
        Err(SimError::Io(..))
    ));
}
