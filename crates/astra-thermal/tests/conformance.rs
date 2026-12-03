//! `fixtures/thermal-conformance.json`: numbers this solver must reproduce exactly, natively and as
//! WebAssembly (`packages/thermal/test/conformance.test.ts` runs the same file). It is what guarantees that an
//! agent's result and the Thermal design screen's result are the same result.
//!
//! After a deliberate change to the solver, regenerate the expectations and the WebAssembly module:
//! `ASTRA_THERMAL_BLESS=1 cargo test -p astra-thermal --test conformance && pnpm thermal:wasm`.

use std::path::PathBuf;

use astra_thermal::{Case, Lightener, Sim, tool};
use serde_json::{Value, json};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures")
}

fn blessing() -> bool {
    std::env::var_os("ASTRA_THERMAL_BLESS").is_some()
}

fn close(got: &Value, want: &Value, what: &str) {
    match (got, want) {
        (Value::Number(g), Value::Number(w)) => {
            let (g, w) = (g.as_f64().unwrap(), w.as_f64().unwrap());
            assert!(
                (g - w).abs() <= 1e-9 * w.abs().max(1.0),
                "{what}: {g} against {w}"
            );
        }
        (Value::Object(g), Value::Object(w)) => {
            assert_eq!(g.len(), w.len(), "{what}");
            for (k, v) in w {
                close(&g[k], v, &format!("{what}.{k}"));
            }
        }
        _ => assert_eq!(got, want, "{what}"),
    }
}

#[test]
fn reproduces_the_conformance_fixture() {
    let path = fixtures().join("thermal-conformance.json");
    let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();

    for entry in doc["runs"].as_array_mut().unwrap() {
        let case = Case::from_json(&entry["case"].to_string()).unwrap();
        let mut sim = Sim::new(&case).unwrap();
        sim.step(entry["steps"].as_u64().unwrap() as usize);
        sim.solve_heat();
        let m = sim.metrics();
        let got = json!({
            "maxTemperature": m.max_temperature,
            "heaterTemperature": m.heater_temperature,
            "outletTemperature": m.outlet_temperature,
            "pressureDrop": m.pressure_drop,
            "energyBalance": m.energy_balance,
            "hotSpot": m.hot_spot,
            "mass": m.mass
        });
        if blessing() {
            entry["expect"] = got;
        } else {
            close(
                &got,
                &entry["expect"],
                entry["case"]["name"].as_str().unwrap(),
            );
        }
    }

    let entry = &mut doc["lighten"];
    let case = Case::from_json(&entry["case"].to_string()).unwrap();
    let mut sim = Sim::new(&case).unwrap();
    let report = Lightener::start(&sim).unwrap().finish(&mut sim);
    let got = json!({
        "iterations": report.iterations,
        "massSaved": report.mass_saved,
        "maxTemperature": report.after.max_temperature,
        "pressureDrop": report.after.pressure_drop,
        "cells": sim.case().cells
    });
    if blessing() {
        entry["expect"] = got;
        std::fs::write(&path, serde_json::to_string_pretty(&doc).unwrap() + "\n").unwrap();
    } else {
        close(&got, &entry["expect"], "lighten");
    }
}

#[test]
fn the_starter_case_file_is_the_built_in_example() {
    let path = fixtures().join("thermal/heatsink.thermal.json");
    let example = tool::example_case();
    if blessing() {
        std::fs::write(&path, example.to_json() + "\n").unwrap();
    }
    let file = Case::from_json(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(file, example);
}
