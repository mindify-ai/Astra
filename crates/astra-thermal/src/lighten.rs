//! Lightening: take material off a part while its hottest point stays under a limit.
//!
//! The method is evolutionary (ESO-style). Each step removes the surface cells that carry the least heat,
//! lets the flow settle around the new shape and solves for temperature again. A step that overshoots
//! the limit is undone and retried at half the size; when a single cell overshoots, the part is as light
//! as this method gets it. It is a heuristic, not a gradient-based topology optimiser: it finds a good
//! lighter shape, not a provably best one.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use crate::case::Cell;
use crate::sim::{Metrics, Settler, Sim};

/// One accepted step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LightenStep {
    pub iteration: usize,
    pub solid_cells: usize,
    /// kg per metre of depth.
    pub mass: f64,
    /// °C
    pub max_temperature: f64,
    /// Pa
    pub pressure_drop: f64,
}

/// What lightening achieved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LightenReport {
    /// The part as given.
    pub before: Metrics,
    /// The lightened part.
    pub after: Metrics,
    /// Share of the mass removed, 0 to 1.
    pub mass_saved: f64,
    /// Accepted steps.
    pub iterations: usize,
    /// Why it stopped.
    pub stopped: String,
    pub history: Vec<LightenStep>,
}

/// A lightening run in progress.
#[derive(Debug, Clone)]
pub struct Lightener {
    limit: f64,
    batch: usize,
    max_iterations: usize,
    iteration: usize,
    settler: Settler,
    /// Cells removed in the step being checked, with what they were.
    pending: Vec<(usize, Cell)>,
    before: Option<Metrics>,
    accepted: Option<Metrics>,
    history: Vec<LightenStep>,
    stopped: Option<String>,
}

impl Lightener {
    /// Begin lightening `sim` with the settings in its case.
    pub fn start(sim: &Sim) -> Result<Lightener, String> {
        let case = sim.case();
        let settings = case.lighten.ok_or(
            "the case has no \"lighten\" settings: add {\"lighten\": {\"maxTemperature\": …}}",
        )?;
        let removable = sim.cells().iter().filter(|c| **c == Cell::Solid).count();
        if removable == 0 {
            return Err(
                "nothing can be removed: draw the part with removable solid cells (#)".into(),
            );
        }
        Ok(Lightener {
            limit: settings.max_temperature,
            batch: ((removable as f64 * settings.remove_per_step).ceil() as usize).max(1),
            max_iterations: settings.max_iterations,
            iteration: 0,
            settler: sim.settler(1.5, 12.0),
            pending: Vec::new(),
            before: None,
            accepted: None,
            history: Vec::new(),
            stopped: None,
        })
    }

    /// Whether the run has finished.
    pub fn is_done(&self) -> bool {
        self.stopped.is_some()
    }

    /// Accepted steps so far.
    pub fn iterations(&self) -> usize {
        self.iteration
    }

    /// Advance the run by about `steps` flow time steps. Returns true when it has finished. The outcome
    /// does not depend on how the work is split into calls.
    pub fn tick(&mut self, sim: &mut Sim, steps: usize) -> bool {
        let mut budget = steps as i64;
        while self.stopped.is_none() && budget > 0 {
            budget -= self.settler.chunk_steps() as i64;
            if sim.settle_chunk(&mut self.settler) {
                self.check(sim);
            }
        }
        self.stopped.is_some()
    }

    /// Run to the end.
    pub fn finish(&mut self, sim: &mut Sim) -> LightenReport {
        while !self.tick(sim, 1_000_000) {}
        self.report()
            .expect("a finished run has checked its starting design")
    }

    /// The report, once at least the starting design has been checked.
    pub fn report(&self) -> Option<LightenReport> {
        let before = self.before.clone()?;
        let after = self.accepted.clone().unwrap_or_else(|| before.clone());
        Some(LightenReport {
            mass_saved: if before.mass > 0.0 {
                1.0 - after.mass / before.mass
            } else {
                0.0
            },
            before,
            after,
            iterations: self.iteration,
            stopped: self
                .stopped
                .clone()
                .unwrap_or_else(|| "still running".into()),
            history: self.history.clone(),
        })
    }

    fn record(&mut self, m: &Metrics) {
        self.history.push(LightenStep {
            iteration: self.iteration,
            solid_cells: m.solid_cells,
            mass: m.mass,
            max_temperature: m.max_temperature,
            pressure_drop: m.pressure_drop,
        });
    }

    /// The flow has settled on the current shape: accept or undo the last step, then take the next one.
    fn check(&mut self, sim: &mut Sim) {
        sim.solve_heat();
        let m = sim.metrics();
        if self.before.is_none() {
            self.before = Some(m.clone());
            if m.max_temperature > self.limit {
                self.stopped = Some(format!(
                    "the starting design is already hotter than the limit ({:.1} °C against {:.1} °C)",
                    m.max_temperature, self.limit
                ));
                return;
            }
            self.record(&m);
            self.accepted = Some(m);
        } else if m.max_temperature <= self.limit {
            if !self.pending.is_empty() {
                self.pending.clear();
                self.iteration += 1;
                self.record(&m);
            }
            self.accepted = Some(m);
        } else {
            let limit_reached = "the next cut would exceed the temperature limit";
            if self.pending.is_empty() {
                self.stopped = Some(limit_reached.into());
                return;
            }
            let single = self.pending.len() == 1 || self.batch == 1;
            for (c, cell) in self.pending.drain(..) {
                let _ = sim.set_cell(c % sim.nx(), c / sim.nx(), cell);
            }
            if single {
                self.stopped = Some(limit_reached.into());
                return;
            }
            self.batch = (self.batch / 2).max(1);
            self.settler = sim.settler(0.5, 2.0);
            return;
        }
        if self.iteration >= self.max_iterations {
            self.stopped = Some("the step limit was reached".into());
            return;
        }
        self.pending = remove_least_useful(sim, self.batch);
        if self.pending.is_empty() {
            self.stopped = Some("no removable material is left".into());
        } else {
            self.settler = sim.settler(0.5, 2.0);
        }
    }
}

/// Remove the `batch` removable surface cells that carry the least heat, then any removable material
/// left unattached. Returns what was removed.
fn remove_least_useful(sim: &mut Sim, batch: usize) -> Vec<(usize, Cell)> {
    let (nx, ny) = (sim.nx(), sim.ny());
    let flux = sim.heat_flux();
    let cells = sim.cells().to_vec();
    let neighbours = |c: usize| {
        let (i, j) = (c % nx, c / nx);
        [
            (i > 0).then(|| c - 1),
            (i + 1 < nx).then(|| c + 1),
            (j > 0).then(|| c - nx),
            (j + 1 < ny).then(|| c + nx),
        ]
        .into_iter()
        .flatten()
    };
    let mut surface: Vec<usize> = (0..cells.len())
        .filter(|&c| cells[c] == Cell::Solid && neighbours(c).any(|n| cells[n] == Cell::Fluid))
        .collect();
    surface.sort_by(|a, b| flux[*a].total_cmp(&flux[*b]).then(a.cmp(b)));
    surface.truncate(batch);

    let mut removed = Vec::with_capacity(surface.len());
    for c in surface {
        removed.push((c, Cell::Solid));
        let _ = sim.set_cell(c % nx, c / nx, Cell::Fluid);
    }

    // Material no longer attached to a fixed or heater cell would fall off: remove it too.
    let cells = sim.cells().to_vec();
    let mut attached = vec![false; cells.len()];
    let mut queue: VecDeque<usize> = (0..cells.len())
        .filter(|&c| matches!(cells[c], Cell::Fixed | Cell::Heater))
        .collect();
    if queue.is_empty() {
        return removed;
    }
    for &c in &queue {
        attached[c] = true;
    }
    while let Some(c) = queue.pop_front() {
        for n in neighbours(c) {
            if cells[n].is_solid() && !attached[n] {
                attached[n] = true;
                queue.push_back(n);
            }
        }
    }
    for c in 0..cells.len() {
        if cells[c] == Cell::Solid && !attached[c] {
            removed.push((c, Cell::Solid));
            let _ = sim.set_cell(c % nx, c / nx, Cell::Fluid);
        }
    }
    removed
}
