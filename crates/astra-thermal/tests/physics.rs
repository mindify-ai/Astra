//! The solver against answers known in closed form.

use astra_thermal::heat::{self, HeatProblem};
use astra_thermal::{Case, Cell, Sim};
use serde_json::json;

fn case(value: serde_json::Value) -> Case {
    Case::from_json(&value.to_string()).expect("valid case")
}

/// A thick oil at walking pace: Reynolds number 8 on the duct height, so the flow is fully developed a
/// short way in.
fn viscous_duct(nx: usize, ny: usize) -> Case {
    case(json!({
        "version": 1,
        "grid": {"nx": nx, "ny": ny, "cellSize": 0.001},
        "fluid": {"name": "oil", "density": 900.0, "viscosity": 2.0e-5, "conductivity": 0.14, "specificHeat": 1900.0},
        "solid": "aluminium",
        "inlet": {"velocity": 0.01, "temperature": 20.0},
        "heat": {"power": 0.0}
    }))
}

#[test]
fn flow_between_plates_is_parabolic_with_the_textbook_pressure_gradient() {
    let (nx, ny) = (96, 16);
    let case = viscous_duct(nx, ny);
    let mut sim = Sim::new(&case).unwrap();
    sim.run();
    assert!(sim.metrics().flow.steady);

    // Plane Poiseuille flow: u(y) = 6 U (y/H)(1 − y/H), with walls half a cell outside the first and last rows.
    let i = 60;
    for j in 0..ny {
        let y = (j as f64 + 0.5) / ny as f64;
        let expected = 6.0 * 0.01 * y * (1.0 - y);
        let (ux, uy) = sim.velocity(j * nx + i);
        assert!(
            (ux - expected).abs() < 0.01 * 0.015,
            "row {j}: {ux} against {expected}"
        );
        assert!(uy.abs() < 1e-5);
    }

    // dp/dx = −12 μ U / H².
    let height = ny as f64 * 0.001;
    let expected = 12.0 * 900.0 * 2.0e-5 * 0.01 / (height * height);
    let gradient = (sim.pressure(8 * nx + 50) - sim.pressure(8 * nx + 70)) / (20.0 * 0.001);
    assert!(
        (gradient / expected - 1.0).abs() < 0.02,
        "{gradient} against {expected}"
    );
}

#[test]
fn the_same_volume_flows_through_every_section() {
    let mut value = serde_json::to_value(viscous_duct(96, 24)).unwrap();
    value["shapes"] = json!([{"kind": "fixed", "x": 40, "y": 12, "w": 10, "h": 12}]);
    let mut sim = Sim::new(&case(value)).unwrap();
    sim.run();
    let through = |i: usize| (0..24).map(|j| sim.velocity(j * 96 + i).0).sum::<f64>();
    let inlet = through(1);
    for i in [20, 45, 70, 94] {
        assert!((through(i) / inlet - 1.0).abs() < 2e-3, "column {i}");
    }
}

#[test]
fn heat_conducts_through_still_layers_as_a_straight_line() {
    // Still fluid from the inlet to a heated wall on the right: one-dimensional conduction.
    let (nx, ny) = (12, 8);
    let mut cells = vec![Cell::Fluid; nx * ny];
    for j in 0..ny {
        cells[j * nx + nx - 1] = Cell::Heater;
    }
    let still = vec![0.0; nx * ny];
    let (dx, kf, ks, power) = (0.002, 0.5, 50.0, 40.0);
    let t = heat::solve(&HeatProblem {
        nx,
        ny,
        cells: &cells,
        ux: &still,
        uy: &still,
        cell_size: dx,
        fluid_conductivity: kf,
        fluid_heat_capacity: 4.0e6,
        solid_conductivity: ks,
        inlet_temperature: 10.0,
        power,
    });
    let flux = power / (ny as f64 * dx); // W/m² through every section
    for j in 0..ny {
        for i in 0..nx - 1 {
            let expected = 10.0 + flux * (i as f64 + 0.5) * dx / kf;
            assert!((t[j * nx + i] - expected).abs() < 1e-9);
        }
        // Half a cell of solid, and half of its own heat generation, past the last fluid face.
        let face = 10.0 + flux * (nx - 1) as f64 * dx / kf;
        let expected = face + flux * (dx / 2.0) / ks;
        assert!((t[j * nx + nx - 1] - expected).abs() < 1e-9);
    }
}

#[test]
fn the_heat_put_in_leaves_with_the_flow() {
    let mut sim = Sim::new(&case(json!({
        "version": 1,
        "grid": {"nx": 80, "ny": 24, "cellSize": 0.0005},
        "fluid": "air",
        "solid": "aluminium",
        "inlet": {"velocity": 0.2, "temperature": 25.0},
        "heat": {"power": 5.0},
        "shapes": [
            {"kind": "fixed", "x": 30, "y": 21, "w": 20, "h": 3},
            {"kind": "heater", "x": 34, "y": 22, "w": 12, "h": 2},
            {"kind": "solid", "x": 34, "y": 10, "w": 2, "h": 11},
            {"kind": "solid", "x": 44, "y": 10, "w": 2, "h": 11}
        ]
    })))
    .unwrap();
    sim.run();
    let m = sim.metrics();
    assert!(m.warnings.is_empty(), "{:?}", m.warnings);
    assert!(
        (m.energy_balance - 1.0).abs() < 0.03,
        "{}",
        m.energy_balance
    );
    // The outlet warms by power / (ρ cp U H).
    let rise = 5.0 / (1.184 * 1007.0 * 0.2 * 24.0 * 0.0005);
    assert!((m.outlet_temperature - 25.0 - rise).abs() < 0.03 * rise);
    assert!(m.max_temperature > m.outlet_temperature);
    assert!(m.pressure_drop > 0.0);
    assert_eq!(m.solid_cells, 60 + 44);
    assert_eq!(m.removable_cells, 44);
    // The hottest point is in the heater.
    assert_eq!(
        sim.cells()[m.hot_spot[1] * 80 + m.hot_spot[0]],
        Cell::Heater
    );
}

#[test]
fn a_fast_flow_on_a_coarse_grid_stays_finite_and_says_it_is_rough() {
    let mut sim = Sim::new(&case(json!({
        "version": 1,
        "grid": {"nx": 64, "ny": 24, "cellSize": 0.001},
        "fluid": "air",
        "solid": "copper",
        "inlet": {"velocity": 4.0, "temperature": 25.0},
        "heat": {"power": 50.0},
        "shapes": [{"kind": "heater", "x": 24, "y": 8, "w": 6, "h": 8}]
    })))
    .unwrap();
    sim.run();
    let m = sim.metrics();
    assert!(m.max_temperature.is_finite() && m.max_temperature > 25.0);
    assert!(m.pressure_drop.is_finite());
    assert!(!m.flow.resolved);
    assert!(m.warnings.iter().any(|w| w.contains("too coarse")));
}
