//! A running simulation: the case, its flow field and its temperature field, in SI units.

use serde::{Deserialize, Serialize};

use crate::case::{self, Case, Cell, Fluid, Solid};
use crate::flow::Flow;
use crate::heat::{self, HeatProblem};

/// Mean speed through the tightest part of the duct, in lattice units (cells per time step). The method
/// is only accurate well below the lattice's speed of sound (0.58), and the flow speeds up where the
/// part narrows the duct, so the inlet speed is scaled down by how much the duct narrows.
const LATTICE_SPEED: f64 = 0.1;
/// Relaxation time under which the grid is too coarse for the flow's Reynolds number (about ten per cell)
/// and the result leans on the subgrid model.
const RESOLVED_ABOVE: f64 = 0.51;
/// Largest lattice viscosity used; slower, stickier flows take smaller time steps instead.
const MAX_LATTICE_VISCOSITY: f64 = 1.0 / 6.0;
/// The flow counts as settled when it would change by less than this share of the inlet speed over one
/// more pass through the duct.
const SETTLED_BELOW: f64 = 0.01;
/// Checks per pass through the duct while settling.
const CHECKS_PER_PASS: f64 = 20.0;

/// Numbers describing the flow solve.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowReport {
    /// Reynolds number on the duct height.
    pub reynolds: f64,
    /// Time steps taken.
    pub steps: u64,
    /// Whether the flow settled to a steady state. If not, temperatures use the time-averaged flow.
    pub steady: bool,
    /// Whether the grid resolves the flow without the subgrid model.
    pub resolved: bool,
}

/// The results of a simulation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub flow: FlowReport,
    /// Inlet pressure minus outlet pressure, Pa.
    pub pressure_drop: f64,
    /// Power needed to push the flow through, W per metre of depth.
    pub pumping_power: f64,
    /// Hottest cell, °C.
    pub max_temperature: f64,
    /// Where the hottest cell is: column and row, counted from the top-left corner.
    pub hot_spot: [usize; 2],
    /// Mean temperature of the heater cells, °C (the inlet temperature when there are none).
    pub heater_temperature: f64,
    /// Flow-weighted mean temperature at the outlet, °C.
    pub outlet_temperature: f64,
    /// (hottest − inlet) / power, K·m/W. Zero when there is no heat.
    pub thermal_resistance: f64,
    /// Heat leaving with the flow divided by the heat put in; 1 is a perfect balance.
    pub energy_balance: f64,
    /// Cells that are solid.
    pub solid_cells: usize,
    /// Solid cells the lightening pass may remove.
    pub removable_cells: usize,
    /// Mass of the solid, kg per metre of depth.
    pub mass: f64,
    /// Things to know before trusting the numbers.
    pub warnings: Vec<String>,
}

/// A simulation in progress.
#[derive(Debug, Clone)]
pub struct Sim {
    case: Case,
    fluid: Fluid,
    solid: Solid,
    nx: usize,
    ny: usize,
    cells: Vec<Cell>,
    flow: Flow,
    lattice_speed: f64,
    lattice_viscosity: f64,
    temperature: Vec<f64>,
    /// Time-averaged velocity (lattice units), used for heat while the flow is unsteady.
    mean: Option<(Vec<f64>, Vec<f64>)>,
    steady: bool,
}

/// Runs the flow until it stops changing, one chunk of steps at a time.
#[derive(Debug, Clone)]
pub struct Settler {
    chunk: usize,
    min_steps: u64,
    max_steps: u64,
    done: u64,
    average_steps: u64,
    averaging: Option<Averaging>,
}

#[derive(Debug, Clone)]
struct Averaging {
    remaining: u64,
    ux: Vec<f64>,
    uy: Vec<f64>,
    samples: u32,
}

impl Settler {
    /// Flow time steps taken by one [`Sim::settle_chunk`].
    pub fn chunk_steps(&self) -> usize {
        self.chunk
    }
}

/// Inlet speed and viscosity in lattice units for a case and its current geometry.
fn lattice_parameters(case: &Case, fluid: &Fluid, cells: &[Cell]) -> (f64, f64) {
    let speed = LATTICE_SPEED * case::tightest_opening(cells, case.grid.nx);
    // Reynolds number of one cell: the lattice viscosity is the lattice speed divided by it.
    let cell_reynolds = case.inlet.velocity * case.grid.cell_size / fluid.viscosity;
    let viscosity = speed / cell_reynolds;
    if viscosity > MAX_LATTICE_VISCOSITY {
        (cell_reynolds * MAX_LATTICE_VISCOSITY, MAX_LATTICE_VISCOSITY)
    } else {
        (speed, viscosity)
    }
}

impl Sim {
    /// Start a simulation of `case`, with the fluid at rest.
    pub fn new(case: &Case) -> Result<Sim, String> {
        let cells = case.layout()?;
        let fluid = case.fluid.resolve()?;
        let solid = case.solid.resolve()?;
        let (nx, ny) = (case.grid.nx, case.grid.ny);
        let (lattice_speed, lattice_viscosity) = lattice_parameters(case, &fluid, &cells);
        let flow = Flow::new(
            nx,
            ny,
            cells.iter().map(|c| c.is_solid()).collect(),
            lattice_speed,
            lattice_viscosity,
        );
        Ok(Sim {
            case: case.clone(),
            fluid,
            solid,
            nx,
            ny,
            temperature: vec![case.inlet.temperature; nx * ny],
            cells,
            flow,
            lattice_speed,
            lattice_viscosity,
            mean: None,
            steady: false,
        })
    }

    /// Replace the case. The flow field is kept when the grid size is unchanged, so changing a material
    /// or the inlet speed does not restart the flow.
    pub fn update(&mut self, case: &Case) -> Result<(), String> {
        if case.grid.nx != self.nx || case.grid.ny != self.ny {
            *self = Sim::new(case)?;
            return Ok(());
        }
        let cells = case.layout()?;
        self.fluid = case.fluid.resolve()?;
        self.solid = case.solid.resolve()?;
        let (speed, viscosity) = lattice_parameters(case, &self.fluid, &cells);
        self.lattice_speed = speed;
        self.lattice_viscosity = viscosity;
        self.flow.set_parameters(speed, viscosity);
        for (c, cell) in cells.iter().enumerate() {
            self.flow.set_solid(c, cell.is_solid());
        }
        self.cells = cells;
        self.case = case.clone();
        self.mean = None;
        self.steady = false;
        Ok(())
    }

    /// Cells along the flow.
    pub fn nx(&self) -> usize {
        self.nx
    }

    /// Cells across the flow.
    pub fn ny(&self) -> usize {
        self.ny
    }

    /// What each cell is made of (`index = j * nx + i`, top row first).
    pub fn cells(&self) -> &[Cell] {
        &self.cells
    }

    /// Temperature of each cell at the last [`Sim::solve_heat`], °C.
    pub fn temperature(&self) -> &[f64] {
        &self.temperature
    }

    /// The case being simulated, with its current geometry written as `cells` rows.
    pub fn case(&self) -> Case {
        self.case.with_cells(&self.cells)
    }

    /// Metres per second for one lattice unit of velocity.
    fn velocity_scale(&self) -> f64 {
        self.case.inlet.velocity / self.lattice_speed
    }

    /// Speed of the flow in cell `c`, m/s.
    pub fn speed(&self, c: usize) -> f64 {
        let (ux, uy) = (self.flow.ux[c], self.flow.uy[c]);
        (ux * ux + uy * uy).sqrt() * self.velocity_scale()
    }

    /// Velocity of the flow in cell `c`, m/s: along the duct, and across it toward higher rows.
    pub fn velocity(&self, c: usize) -> (f64, f64) {
        let scale = self.velocity_scale();
        (self.flow.ux[c] * scale, self.flow.uy[c] * scale)
    }

    /// Pressure in cell `c` relative to the outlet, Pa.
    pub fn pressure(&self, c: usize) -> f64 {
        let scale = self.velocity_scale();
        (self.flow.rho[c] - 1.0) / 3.0 * self.fluid.density * scale * scale
    }

    /// Change what one cell is made of. Returns false, changing nothing, when the cell is outside the
    /// grid or filling it would block the duct.
    pub fn set_cell(&mut self, i: usize, j: usize, cell: Cell) -> bool {
        if i >= self.nx || j >= self.ny {
            return false;
        }
        let c = j * self.nx + i;
        let was = self.cells[c];
        if was == cell {
            return true;
        }
        self.cells[c] = cell;
        if was.is_solid() != cell.is_solid() {
            if cell.is_solid() && !case::is_open(&self.cells, self.nx) {
                self.cells[c] = was;
                return false;
            }
            self.flow.set_solid(c, cell.is_solid());
            let (speed, viscosity) = lattice_parameters(&self.case, &self.fluid, &self.cells);
            self.lattice_speed = speed;
            self.lattice_viscosity = viscosity;
            self.flow.set_parameters(speed, viscosity);
        }
        self.mean = None;
        self.steady = false;
        true
    }

    /// Advance the flow `n` time steps.
    pub fn step(&mut self, n: usize) {
        self.flow.step(n);
        self.mean = None;
        self.steady = false;
        if !self.flow.is_finite() {
            self.restart_flow();
        }
    }

    fn restart_flow(&mut self) {
        self.flow = Flow::new(
            self.nx,
            self.ny,
            self.cells.iter().map(|c| c.is_solid()).collect(),
            self.lattice_speed,
            self.lattice_viscosity,
        );
    }

    /// Time steps for the inlet flow to cross the duct, or for viscosity to act across it, whichever is
    /// shorter. Flow features develop on this time scale.
    fn pass_steps(&self) -> f64 {
        let crossing = self.nx as f64 / self.lattice_speed;
        let viscous = 0.5 * (self.ny * self.ny) as f64 / self.lattice_viscosity;
        crossing.min(viscous)
    }

    /// A settler that runs between `min_passes` and `max_passes` passes through the duct.
    pub fn settler(&self, min_passes: f64, max_passes: f64) -> Settler {
        let pass = self.pass_steps();
        Settler {
            chunk: ((pass / CHECKS_PER_PASS) as usize).max(10),
            min_steps: (min_passes * pass) as u64,
            max_steps: (max_passes * pass) as u64,
            done: 0,
            // A flow that never settles is averaged over a third of the longest wait, two to four passes.
            average_steps: ((max_passes / 3.0).clamp(2.0, 4.0) * pass) as u64,
            averaging: None,
        }
    }

    /// Run one chunk of `settler`. Returns true once the flow has settled, or has been time-averaged
    /// because it never does (vortex shedding).
    pub fn settle_chunk(&mut self, settler: &mut Settler) -> bool {
        self.flow.step(settler.chunk);
        settler.done += settler.chunk as u64;
        if !self.flow.is_finite() {
            self.restart_flow();
            self.mean = None;
            self.steady = false;
            return true;
        }
        if let Some(avg) = &mut settler.averaging {
            for c in 0..avg.ux.len() {
                avg.ux[c] += self.flow.ux[c];
                avg.uy[c] += self.flow.uy[c];
            }
            avg.samples += 1;
            avg.remaining = avg.remaining.saturating_sub(settler.chunk as u64);
            if avg.remaining > 0 {
                return false;
            }
            let scale = 1.0 / f64::from(avg.samples);
            self.mean = Some((
                avg.ux.iter().map(|v| v * scale).collect(),
                avg.uy.iter().map(|v| v * scale).collect(),
            ));
            self.steady = false;
            return true;
        }
        let change = self.flow.change_since_last_check();
        if settler.done >= settler.min_steps && change * CHECKS_PER_PASS < SETTLED_BELOW {
            self.mean = None;
            self.steady = true;
            return true;
        }
        if settler.done >= settler.max_steps {
            settler.averaging = Some(Averaging {
                remaining: settler.average_steps,
                ux: vec![0.0; self.nx * self.ny],
                uy: vec![0.0; self.nx * self.ny],
                samples: 0,
            });
        }
        false
    }

    /// Run the flow until it settles, then solve for temperature.
    pub fn run(&mut self) {
        let mut settler = self.settler(1.5, 12.0);
        while !self.settle_chunk(&mut settler) {}
        self.solve_heat();
    }

    /// Solve for the steady temperature field on the current flow.
    pub fn solve_heat(&mut self) {
        let scale = self.velocity_scale();
        let (ux, uy): (Vec<f64>, Vec<f64>) = match &self.mean {
            Some((ux, uy)) => (
                ux.iter().map(|v| v * scale).collect(),
                uy.iter().map(|v| v * scale).collect(),
            ),
            None => (
                self.flow.ux.iter().map(|v| v * scale).collect(),
                self.flow.uy.iter().map(|v| v * scale).collect(),
            ),
        };
        self.temperature = heat::solve(&HeatProblem {
            nx: self.nx,
            ny: self.ny,
            cells: &self.cells,
            ux: &ux,
            uy: &uy,
            cell_size: self.case.grid.cell_size,
            fluid_conductivity: self.fluid.conductivity,
            fluid_heat_capacity: self.fluid.density * self.fluid.specific_heat,
            solid_conductivity: self.solid.conductivity,
            inlet_temperature: self.case.inlet.temperature,
            power: self.case.heat.power,
        });
    }

    /// Heat flowing through each solid cell (W/m², zero in the fluid): how hard the cell is working.
    pub fn heat_flux(&self) -> Vec<f64> {
        let (nx, ny) = (self.nx, self.ny);
        let k = |c: usize| {
            if self.cells[c].is_solid() {
                self.solid.conductivity
            } else {
                self.fluid.conductivity
            }
        };
        let through = |a: usize, b: usize| {
            let (ka, kb) = (k(a), k(b));
            2.0 * ka * kb / (ka + kb) * (self.temperature[a] - self.temperature[b])
                / self.case.grid.cell_size
        };
        let mut flux = vec![0.0; nx * ny];
        for j in 0..ny {
            for i in 0..nx {
                let c = j * nx + i;
                if !self.cells[c].is_solid() {
                    continue;
                }
                let east = if i + 1 < nx { through(c, c + 1) } else { 0.0 };
                let west = if i > 0 { through(c - 1, c) } else { 0.0 };
                let south = if j + 1 < ny { through(c, c + nx) } else { 0.0 };
                let north = if j > 0 { through(c - nx, c) } else { 0.0 };
                // Plain arithmetic only (no `hypot`): every platform must rank cells identically.
                let (along, across) = (0.5 * (east + west), 0.5 * (south + north));
                flux[c] = (along * along + across * across).sqrt();
            }
        }
        flux
    }

    /// The results for the current flow and temperature fields.
    pub fn metrics(&self) -> Metrics {
        let (nx, ny) = (self.nx, self.ny);
        let dx = self.case.grid.cell_size;
        let scale = self.velocity_scale();
        let speed = self.case.inlet.velocity;
        let height = ny as f64 * dx;
        let inlet_t = self.case.inlet.temperature;
        let power = self.case.heat.power;

        let lattice_drop = (self.flow.mean_density(0) - self.flow.mean_density(nx - 1)) / 3.0;
        let pressure_drop = lattice_drop * self.fluid.density * scale * scale;

        let (mut hottest, mut max_temperature) = (0, f64::MIN);
        for (c, t) in self.temperature.iter().enumerate() {
            if *t > max_temperature {
                (hottest, max_temperature) = (c, *t);
            }
        }
        let (mut heater_sum, mut heaters) = (0.0, 0usize);
        let (mut solid_cells, mut removable_cells) = (0usize, 0usize);
        for (c, cell) in self.cells.iter().enumerate() {
            match cell {
                Cell::Fluid => continue,
                Cell::Solid => removable_cells += 1,
                Cell::Heater => {
                    heater_sum += self.temperature[c];
                    heaters += 1;
                }
                Cell::Fixed => {}
            }
            solid_cells += 1;
        }

        let ux = match &self.mean {
            Some((ux, _)) => ux,
            None => &self.flow.ux,
        };
        let capacity = self.fluid.density * self.fluid.specific_heat * dx * scale;
        let (mut out_flow, mut out_heat) = (0.0, 0.0);
        for j in 0..ny {
            let last = j * nx + nx - 1;
            if !self.cells[last].is_solid() {
                out_flow += ux[last];
                out_heat += ux[last] * (self.temperature[last] - inlet_t);
            }
        }
        let outlet_temperature = if out_flow.abs() > 1e-12 {
            inlet_t + out_heat / out_flow
        } else {
            inlet_t
        };

        let tau = self.flow.tau();
        let mut warnings = Vec::new();
        if tau < RESOLVED_ABOVE {
            warnings.push(
                "The grid is too coarse to resolve this flow, so a subgrid turbulence model is filling in. \
                 Treat the numbers as rough; a finer grid or a slower flow resolves it."
                    .to_string(),
            );
        }
        if !self.steady && self.mean.is_some() {
            warnings.push(
                "The flow does not settle (it sheds vortices), so temperatures use the time-averaged flow."
                    .to_string(),
            );
        }
        if heaters == 0 && power > 0.0 {
            warnings.push("There are no heater cells, so no heat enters the part.".to_string());
        }

        Metrics {
            flow: FlowReport {
                reynolds: speed * height / self.fluid.viscosity,
                steps: self.flow.steps(),
                steady: self.steady,
                resolved: tau >= RESOLVED_ABOVE,
            },
            pressure_drop,
            pumping_power: pressure_drop * speed * height,
            max_temperature,
            hot_spot: [hottest % nx, hottest / nx],
            heater_temperature: if heaters == 0 {
                inlet_t
            } else {
                heater_sum / heaters as f64
            },
            outlet_temperature,
            thermal_resistance: if power > 0.0 && heaters > 0 {
                (max_temperature - inlet_t) / power
            } else {
                0.0
            },
            energy_balance: if power > 0.0 && heaters > 0 {
                out_heat * capacity / power
            } else {
                1.0
            },
            solid_cells,
            removable_cells,
            mass: solid_cells as f64 * self.solid.density * dx * dx,
            warnings,
        }
    }
}
