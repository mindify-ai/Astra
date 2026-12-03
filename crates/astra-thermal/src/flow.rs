//! The flow: a lattice-Boltzmann solver (D2Q9, two-relaxation-time collisions) for a duct.
//!
//! The fluid enters at the left edge at a set speed and leaves at the right edge at a set pressure. The
//! top and bottom edges and every solid cell are no-slip walls (half-way bounce-back). It uses the
//! incompressible form of the method (He and Luo, 1997), so a large pressure drop does not distort a
//! steady flow. Everything here is in lattice units: one cell, one time step. [`crate::Sim`] converts to
//! and from SI.

const CX: [i32; 9] = [0, 1, 0, -1, 0, 1, -1, -1, 1];
const CY: [i32; 9] = [0, 0, 1, 0, -1, 1, 1, -1, -1];
const W: [f64; 9] = [
    4.0 / 9.0,
    1.0 / 9.0,
    1.0 / 9.0,
    1.0 / 9.0,
    1.0 / 9.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
];
const OPP: [usize; 9] = [0, 3, 4, 1, 2, 7, 8, 5, 6];

/// "Magic" parameter of the two-relaxation-time collision: with 3/16 a bounce-back wall sits exactly
/// half-way between a fluid cell and a solid cell, whatever the viscosity.
const MAGIC: f64 = 3.0 / 16.0;
/// Smagorinsky constant of the subgrid model.
const SMAGORINSKY: f64 = 0.16;
/// Below this relaxation time the subgrid model is switched on to keep the flow stable.
const SUBGRID_BELOW: f64 = 0.55;
/// How fast the inlet speed is trimmed toward the target flow rate, per time step.
const TRIM_GAIN: f64 = 0.02;
/// Relaxation time the sponge before the outlet rises to. Flows at or above it have no sponge.
const SPONGE_TAU: f64 = 1.0;

fn equilibrium(rho: f64, ux: f64, uy: f64) -> [f64; 9] {
    let usq = 1.5 * (ux * ux + uy * uy);
    let mut out = [0.0; 9];
    for q in 0..9 {
        let cu = 3.0 * (f64::from(CX[q]) * ux + f64::from(CY[q]) * uy);
        out[q] = W[q] * (rho + cu + 0.5 * cu * cu - usq);
    }
    out
}

/// Density (which carries the pressure) and velocity of a cell.
fn moments(f: &[f64]) -> (f64, f64, f64) {
    let rho = f[0] + f[1] + f[2] + f[3] + f[4] + f[5] + f[6] + f[7] + f[8];
    let ux = f[1] - f[3] + f[5] - f[6] - f[7] + f[8];
    let uy = f[2] - f[4] + f[5] + f[6] - f[7] - f[8];
    (rho, ux, uy)
}

/// The flow field and its solver state.
#[derive(Debug, Clone)]
pub struct Flow {
    nx: usize,
    ny: usize,
    f: Vec<f64>,
    next: Vec<f64>,
    solid: Vec<bool>,
    /// Density per cell; the pressure is a third of it.
    pub rho: Vec<f64>,
    /// Velocity along the duct, per cell.
    pub ux: Vec<f64>,
    /// Velocity across the duct (positive toward higher row numbers), per cell.
    pub uy: Vec<f64>,
    inlet_speed: f64,
    tau: f64,
    steps: u64,
    ramp: u64,
    /// Correction to the inlet speed that keeps the flow rate on target.
    trim: f64,
    snapshot_ux: Vec<f64>,
    snapshot_uy: Vec<f64>,
}

impl Flow {
    /// A duct of `nx × ny` cells, at rest, with `solid` cells blocked. `inlet_speed` (the mean speed over
    /// the duct height) and `viscosity` are in lattice units.
    pub fn new(nx: usize, ny: usize, solid: Vec<bool>, inlet_speed: f64, viscosity: f64) -> Flow {
        let n = nx * ny;
        let rest = equilibrium(1.0, 0.0, 0.0);
        let mut f = vec![0.0; 9 * n];
        for c in 0..n {
            f[9 * c..9 * c + 9].copy_from_slice(&rest);
        }
        Flow {
            nx,
            ny,
            next: f.clone(),
            f,
            solid,
            rho: vec![1.0; n],
            ux: vec![0.0; n],
            uy: vec![0.0; n],
            inlet_speed,
            tau: 3.0 * viscosity + 0.5,
            steps: 0,
            // Bring the inlet up to speed gradually so the start does not send a pressure wave down the duct.
            ramp: (2 * ny) as u64,
            trim: 1.0,
            snapshot_ux: vec![0.0; n],
            snapshot_uy: vec![0.0; n],
        }
    }

    /// Change the inlet speed and viscosity (lattice units) without disturbing the field.
    pub fn set_parameters(&mut self, inlet_speed: f64, viscosity: f64) {
        self.inlet_speed = inlet_speed;
        self.tau = 3.0 * viscosity + 0.5;
    }

    /// Relaxation time of the collision; the viscosity is `(tau - 0.5) / 3`.
    pub fn tau(&self) -> f64 {
        self.tau
    }

    /// Time steps taken so far.
    pub fn steps(&self) -> u64 {
        self.steps
    }

    /// Block or open one cell.
    pub fn set_solid(&mut self, cell: usize, solid: bool) {
        if self.solid[cell] == solid {
            return;
        }
        self.solid[cell] = solid;
        let rest = equilibrium(1.0, 0.0, 0.0);
        self.f[9 * cell..9 * cell + 9].copy_from_slice(&rest);
        self.rho[cell] = 1.0;
        self.ux[cell] = 0.0;
        self.uy[cell] = 0.0;
    }

    /// Whether every density is a finite number. False means the flow has blown up.
    pub fn is_finite(&self) -> bool {
        self.rho.iter().all(|r| r.is_finite())
    }

    /// Advance `n` time steps.
    pub fn step(&mut self, n: usize) {
        for _ in 0..n {
            self.step_once();
        }
    }

    fn step_once(&mut self) {
        let (nx, ny) = (self.nx, self.ny);
        let subgrid = self.tau < SUBGRID_BELOW;
        // Thin flows get a sponge before the outlet: the viscosity rises over the last eighth of the duct,
        // so vortices fade before they reach the outlet instead of reflecting off it.
        let sponge = (nx / 8).max(4);
        for j in 0..ny {
            for i in 0..nx {
                let depth = (i + sponge).saturating_sub(nx - 1) as f64 / sponge as f64;
                let tau_here = self.tau + (SPONGE_TAU - self.tau).max(0.0) * depth * depth;
                let omega_plus_base = 1.0 / tau_here;
                let c = j * nx + i;
                if self.solid[c] {
                    continue;
                }
                let fc: [f64; 9] = {
                    let s = &self.f[9 * c..9 * c + 9];
                    [s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8]]
                };
                let (rho, ux, uy) = moments(&fc);
                self.rho[c] = rho;
                self.ux[c] = ux;
                self.uy[c] = uy;
                let feq = equilibrium(rho, ux, uy);

                let omega_plus = if subgrid {
                    // Smagorinsky: raise the local viscosity where the strain is high.
                    let (mut pxx, mut pyy, mut pxy) = (0.0, 0.0, 0.0);
                    for q in 1..9 {
                        let d = fc[q] - feq[q];
                        pxx += f64::from(CX[q] * CX[q]) * d;
                        pyy += f64::from(CY[q] * CY[q]) * d;
                        pxy += f64::from(CX[q] * CY[q]) * d;
                    }
                    let strain = (2.0 * (pxx * pxx + pyy * pyy + 2.0 * pxy * pxy)).sqrt();
                    let tau = 0.5
                        * (tau_here
                            + (tau_here * tau_here + 18.0 * SMAGORINSKY * SMAGORINSKY * strain)
                                .sqrt());
                    1.0 / tau
                } else {
                    omega_plus_base
                };
                let omega_minus = 1.0 / (0.5 + MAGIC / (1.0 / omega_plus - 0.5));

                let mut post = [0.0; 9];
                post[0] = fc[0] - omega_plus * (fc[0] - feq[0]);
                for (q, o) in [(1, 3), (2, 4), (5, 7), (6, 8)] {
                    let sym = 0.5 * (fc[q] + fc[o] - feq[q] - feq[o]);
                    let anti = 0.5 * (fc[q] - fc[o] - feq[q] + feq[o]);
                    post[q] = fc[q] - omega_plus * sym - omega_minus * anti;
                    post[o] = fc[o] - omega_plus * sym + omega_minus * anti;
                }

                for q in 0..9 {
                    let ti = i as i32 + CX[q];
                    let tj = j as i32 + CY[q];
                    if ti < 0 || ti >= nx as i32 {
                        continue; // Leaves through the inlet or outlet; those columns are set below.
                    }
                    if tj < 0 || tj >= ny as i32 {
                        self.next[9 * c + OPP[q]] = post[q];
                        continue;
                    }
                    let t = tj as usize * nx + ti as usize;
                    if self.solid[t] {
                        self.next[9 * c + OPP[q]] = post[q];
                    } else {
                        self.next[9 * t + q] = post[q];
                    }
                }
            }
        }

        // The inlet sets a flow rate: the mean speed over the whole duct height. Cells beside a wall pass
        // on a little less than they are given, so the inlet speed is trimmed until the flow rate measured
        // one column in is right.
        let ramp = ((self.steps + 1) as f64 / self.ramp as f64).min(1.0);
        let target = self.inlet_speed * ramp * ny as f64;
        let (mut passing, mut open) = (0.0, 0usize);
        for j in 0..ny {
            if !self.solid[j * nx] {
                open += 1;
            }
            if !self.solid[j * nx + 1] {
                passing += moments(&self.next[9 * (j * nx + 1)..9 * (j * nx + 1) + 9]).1;
            }
        }
        self.trim = (self.trim * (1.0 + TRIM_GAIN * (target - passing) / target)).clamp(0.5, 2.0);
        let inlet = self.trim * target / open.max(1) as f64;
        for j in 0..ny {
            // Inlet: the set velocity, with the density and the non-equilibrium part taken from the next cell in.
            self.set_edge(j * nx, j * nx + 1, Some(inlet));
            // Outlet: the set pressure, with the velocity and the non-equilibrium part from the next cell in.
            self.set_edge(j * nx + nx - 1, j * nx + nx - 2, None);
        }
        std::mem::swap(&mut self.f, &mut self.next);
        self.steps += 1;
    }

    /// Non-equilibrium extrapolation (Guo) of an edge cell from its inner neighbour.
    fn set_edge(&mut self, edge: usize, inner: usize, inlet: Option<f64>) {
        if self.solid[edge] {
            return;
        }
        let values = if self.solid[inner] {
            equilibrium(1.0, inlet.unwrap_or(0.0), 0.0)
        } else {
            let fi = &self.next[9 * inner..9 * inner + 9];
            let (rho, ux, uy) = moments(fi);
            let inner_eq = equilibrium(rho, ux, uy);
            let target = match inlet {
                Some(speed) => equilibrium(rho, speed, 0.0),
                None => equilibrium(1.0, ux, uy),
            };
            let mut v = [0.0; 9];
            for q in 0..9 {
                v[q] = target[q] + fi[q] - inner_eq[q];
            }
            v
        };
        self.next[9 * edge..9 * edge + 9].copy_from_slice(&values);
    }

    /// The largest change in velocity since the last call, relative to the inlet speed.
    pub fn change_since_last_check(&mut self) -> f64 {
        let mut worst: f64 = 0.0;
        for c in 0..self.ux.len() {
            let d = (self.ux[c] - self.snapshot_ux[c])
                .abs()
                .max((self.uy[c] - self.snapshot_uy[c]).abs());
            if d > worst || d.is_nan() {
                worst = d;
            }
        }
        self.snapshot_ux.copy_from_slice(&self.ux);
        self.snapshot_uy.copy_from_slice(&self.uy);
        worst / self.inlet_speed
    }

    /// Mean density over the open cells of column `i`.
    pub fn mean_density(&self, i: usize) -> f64 {
        let (mut sum, mut count) = (0.0, 0usize);
        for j in 0..self.ny {
            let c = j * self.nx + i;
            if !self.solid[c] {
                sum += self.rho[c];
                count += 1;
            }
        }
        if count == 0 { 1.0 } else { sum / count as f64 }
    }
}
