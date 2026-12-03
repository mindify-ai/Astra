//! Case files, lightening, the file tool and the MCP server.

use std::io::Cursor;

use astra_thermal::lighten::Lightener;
use astra_thermal::{Case, Cell, Sim, mcp, tool};
use serde_json::{Value, json};

/// A small part that lightens in a second: a heated base with three fins, in slow air.
fn small_case() -> Value {
    json!({
        "version": 1,
        "name": "Three fins",
        "grid": {"nx": 56, "ny": 20, "cellSize": 0.0005},
        "fluid": "air",
        "solid": "aluminium",
        "inlet": {"velocity": 0.15, "temperature": 25.0},
        "heat": {"power": 3.0},
        "shapes": [
            {"kind": "fixed", "x": 18, "y": 17, "w": 20, "h": 3},
            {"kind": "heater", "x": 22, "y": 18, "w": 12, "h": 2},
            {"kind": "solid", "x": 20, "y": 7, "w": 3, "h": 10},
            {"kind": "solid", "x": 27, "y": 7, "w": 3, "h": 10},
            {"kind": "solid", "x": 34, "y": 7, "w": 3, "h": 10}
        ],
        "lighten": {"maxTemperature": 48.0, "removePerStep": 0.1}
    })
}

fn parse(value: &Value) -> Result<Case, String> {
    Case::from_json(&value.to_string())
}

#[test]
fn a_case_says_what_is_wrong_with_it() {
    let with = |path: &[&str], v: Value| {
        let mut case = small_case();
        let mut at = &mut case;
        for key in &path[..path.len() - 1] {
            at = &mut at[*key];
        }
        at[path[path.len() - 1]] = v;
        parse(&case).unwrap_err()
    };
    assert!(with(&["version"], json!(2)).contains("version"));
    assert!(with(&["fluid"], json!("mercury")).contains("unknown fluid"));
    assert!(with(&["solid"], json!("wood")).contains("unknown solid"));
    assert!(with(&["inlet", "velocity"], json!(0)).contains("inlet.velocity"));
    assert!(with(&["grid", "nx"], json!(4000)).contains("too large"));
    assert!(with(&["grid", "ny"], json!(2)).contains("at least"));
    assert!(with(&["cells"], json!(["..."])).contains("rows"));
    assert!(with(&["lighten", "removePerStep"], json!(0.9)).contains("removePerStep"));
    assert!(
        with(
            &["shapes"],
            json!([{"kind": "solid", "x": 50, "y": 0, "w": 10, "h": 2}])
        )
        .contains("does not fit")
    );
    assert!(
        with(
            &["shapes"],
            json!([{"kind": "fixed", "x": 30, "y": 0, "w": 2, "h": 20}])
        )
        .contains("blocked")
    );
    assert!(with(&["extra"], json!(1)).contains("not a valid case file"));
}

#[test]
fn a_case_round_trips_through_its_cells() {
    let case = parse(&small_case()).unwrap();
    let cells = case.layout().unwrap();
    let written = case.with_cells(&cells);
    assert!(written.shapes.is_empty());
    assert_eq!(written.cells.len(), 20);
    assert_eq!(&written.cells[18][18..38], "BBBBHHHHHHHHHHHHBBBB");
    assert_eq!(
        parse(&serde_json::to_value(&written).unwrap())
            .unwrap()
            .layout()
            .unwrap(),
        cells
    );
    // Custom materials are accepted in place of presets.
    let mut custom = small_case();
    custom["solid"] = json!({"name": "magnesium", "density": 1740.0, "conductivity": 156.0});
    assert!(parse(&custom).is_ok());
}

#[test]
fn painting_cannot_block_the_duct() {
    let mut sim = Sim::new(&parse(&small_case()).unwrap()).unwrap();
    for j in 0..19 {
        assert!(sim.set_cell(5, j, Cell::Fixed));
    }
    assert!(
        !sim.set_cell(5, 19, Cell::Fixed),
        "the last gap must stay open"
    );
    assert_eq!(sim.cells()[19 * 56 + 5], Cell::Fluid);
    assert!(!sim.set_cell(99, 0, Cell::Fixed));
    assert!(sim.set_cell(5, 3, Cell::Fluid));
}

#[test]
fn lightening_removes_material_and_respects_the_limit() {
    let case = parse(&small_case()).unwrap();
    let before_cells = case.layout().unwrap();
    let mut sim = Sim::new(&case).unwrap();
    let report = Lightener::start(&sim).unwrap().finish(&mut sim);

    assert!(report.iterations > 0, "{}", report.stopped);
    assert!(report.mass_saved > 0.1, "{}", report.mass_saved);
    assert!(report.after.mass < report.before.mass);
    assert!(report.after.max_temperature <= 48.0);
    assert!(report.before.max_temperature < report.after.max_temperature);
    assert_eq!(report.history.len(), report.iterations + 1);
    assert!(report.history.iter().all(|s| s.max_temperature <= 48.0));
    assert!(
        report
            .history
            .windows(2)
            .all(|w| w[1].solid_cells < w[0].solid_cells)
    );
    assert_eq!(
        report.history.last().unwrap().solid_cells,
        report.after.solid_cells
    );

    let after_cells = sim.cells();
    assert_eq!(
        after_cells.iter().filter(|c| c.is_solid()).count(),
        report.after.solid_cells
    );
    for (was, now) in before_cells.iter().zip(after_cells) {
        match was {
            // Only removable material goes; nothing is added.
            Cell::Solid => assert!(matches!(now, Cell::Solid | Cell::Fluid)),
            other => assert_eq!(now, other),
        }
    }

    // The outcome does not depend on how the work is sliced into ticks (the screen runs it frame by frame).
    let mut sliced = Sim::new(&case).unwrap();
    let mut lightener = Lightener::start(&sliced).unwrap();
    while !lightener.tick(&mut sliced, 7) {}
    assert_eq!(sliced.cells(), sim.cells());
    assert_eq!(lightener.report().unwrap(), report);
}

#[test]
fn lightening_refuses_what_it_cannot_do() {
    let mut no_settings = small_case();
    no_settings.as_object_mut().unwrap().remove("lighten");
    let sim = Sim::new(&parse(&no_settings).unwrap()).unwrap();
    assert!(Lightener::start(&sim).unwrap_err().contains("lighten"));

    let mut too_hot = small_case();
    too_hot["lighten"]["maxTemperature"] = json!(26.0);
    let mut sim = Sim::new(&parse(&too_hot).unwrap()).unwrap();
    let report = Lightener::start(&sim).unwrap().finish(&mut sim);
    assert_eq!(report.iterations, 0);
    assert_eq!(report.mass_saved, 0.0);
    assert!(report.stopped.contains("already hotter"));
}

#[test]
fn the_file_tool_writes_results_beside_the_case() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::create_dir(root.join("thermal")).unwrap();
    std::fs::write(
        root.join("thermal/fins.thermal.json"),
        small_case().to_string(),
    )
    .unwrap();
    let resolve = tool::confined_to(&root);

    let summary = tool::run_file("thermal/fins.thermal.json", false, &resolve).unwrap();
    assert_eq!(summary["case"], "Three fins");
    assert_eq!(summary["resultFile"], "thermal/fins.result.json");
    assert!(summary["metrics"]["maxTemperature"].as_f64().unwrap() > 25.0);
    assert!(root.join("thermal/fins.result.json").exists());
    assert!(summary.get("lightenedCase").is_none());

    let summary = tool::run_file("thermal/fins.thermal.json", true, &resolve).unwrap();
    assert_eq!(summary["lightenedCase"], "thermal/fins.light.thermal.json");
    assert!(summary["lighten"]["massSaved"].as_f64().unwrap() > 0.1);
    assert!(
        summary["lighten"].get("history").is_none(),
        "history stays in the file"
    );
    let result: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("thermal/fins.result.json")).unwrap(),
    )
    .unwrap();
    assert!(result["lighten"]["history"].as_array().unwrap().len() > 1);
    // The lightened case is itself a valid case, lighter than the original.
    let light = Case::from_json(
        &std::fs::read_to_string(root.join("thermal/fins.light.thermal.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(light.name, "Three fins (lightened)");
    let solid = |c: &Case| c.layout().unwrap().iter().filter(|c| c.is_solid()).count();
    assert!(solid(&light) < solid(&parse(&small_case()).unwrap()));
}

#[cfg(unix)]
#[test]
fn the_file_tool_stays_inside_its_directory() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap().join("work");
    std::fs::create_dir(&root).unwrap();
    let outside = root.parent().unwrap().join("secret.thermal.json");
    std::fs::write(&outside, small_case().to_string()).unwrap();
    let resolve = tool::confined_to(&root);

    assert!(
        tool::run_file("../secret.thermal.json", false, &resolve)
            .unwrap_err()
            .contains("outside")
    );
    assert!(
        tool::run_file(outside.to_str().unwrap(), false, &resolve)
            .unwrap_err()
            .contains("outside")
    );

    // A symlink inside the directory must not lead a read or a write out of it.
    std::os::unix::fs::symlink(&outside, root.join("link.thermal.json")).unwrap();
    assert!(
        tool::run_file("link.thermal.json", false, &resolve)
            .unwrap_err()
            .contains("outside")
    );
    std::fs::write(root.join("fins.thermal.json"), small_case().to_string()).unwrap();
    let target = root.parent().unwrap().join("overwritten.json");
    std::os::unix::fs::symlink(&target, root.join("fins.result.json")).unwrap();
    assert!(
        tool::run_file("fins.thermal.json", false, &resolve)
            .unwrap_err()
            .contains("outside")
    );
    assert!(!target.exists());
    assert!(!root.parent().unwrap().join("secret.result.json").exists());
}

#[test]
fn the_mcp_server_lists_and_runs_its_tools() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("fins.thermal.json"), small_case().to_string()).unwrap();
    let requests = [
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}}}),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "simulate", "arguments": {"path": "fins.thermal.json"}}}),
        json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "simulate", "arguments": {"path": "../nope.thermal.json"}}}),
        json!({"jsonrpc": "2.0", "id": 5, "method": "resources/list"}),
    ];
    let input: String = requests
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>()
        + "not json\n";
    let mut output = Vec::new();
    mcp::serve(&root, Cursor::new(input), &mut output).unwrap();
    let replies: Vec<Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(replies.len(), 6, "notifications get no reply");

    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(replies[0]["result"]["serverInfo"]["name"], "astra-thermal");
    let names: Vec<&str> = replies[1]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["simulate", "lighten"]);

    assert_eq!(replies[2]["result"]["isError"], false);
    let text = replies[2]["result"]["content"][0]["text"].as_str().unwrap();
    let summary: Value = serde_json::from_str(text).unwrap();
    assert!(summary["metrics"]["maxTemperature"].as_f64().unwrap() > 25.0);
    assert!(root.join("fins.result.json").exists());

    assert_eq!(replies[3]["result"]["isError"], true);
    assert_eq!(replies[4]["error"]["code"], -32601);
    assert_eq!(replies[5]["error"]["code"], -32700);
}

#[test]
fn the_example_case_is_valid_and_has_something_to_lighten() {
    let case = tool::example_case();
    let cells = case.layout().unwrap();
    assert!(cells.contains(&Cell::Heater));
    assert!(cells.iter().filter(|c| **c == Cell::Solid).count() > 100);
    assert!(case.lighten.is_some());
    assert_eq!(Case::from_json(&case.to_json()).unwrap(), case);
}
