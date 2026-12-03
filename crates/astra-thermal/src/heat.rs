//! The temperature field: steady conduction in the solid and conduction plus transport in the fluid.
//!
//! One energy balance per cell (finite volumes, first-order upwind for transport, harmonic-mean
//! conductivity where two materials meet), solved in one go by a banded factorisation. A direct solve is
//! used because metal conducts thousands of times better than air, which makes iterative methods crawl.
//!
//! Edges: the inlet holds the inlet temperature, the outlet lets heat leave with the flow, and the top
//! and bottom edges are insulated.

use crate::case::Cell;

/// Everything the heat solve needs, in SI units.
pub struct HeatProblem<'a> {
    pub nx: usize,
    pub ny: usize,
    pub cells: &'a [Cell],
    /// Velocity along the duct per cell, m/s.
    pub ux: &'a [f64],
    /// Velocity across the duct per cell (positive toward higher rows), m/s.
    pub uy: &'a [f64],
    /// Cell size, m.
    pub cell_size: f64,
    /// Fluid conductivity, W/(m·K).
    pub fluid_conductivity: f64,
    /// Fluid density × specific heat, J/(m³·K).
    pub fluid_heat_capacity: f64,
    /// Solid conductivity, W/(m·K).
    pub solid_conductivity: f64,
    /// Inlet temperature, °C.
    pub inlet_temperature: f64,
    /// Total heater power, W per metre of depth.
    pub power: f64,
}

/// Solve for the temperature of every cell, °C (`index = j * nx + i`).
pub fn solve(p: &HeatProblem) -> Vec<f64> {
    let (nx, ny) = (p.nx, p.ny);
    let n = nx * ny;
    // Number the unknowns along the shorter side so the band is as narrow as possible.
    let along_columns = ny <= nx;
    let band = if along_columns { ny } else { nx };
    let unknown = |i: usize, j: usize| {
        if along_columns {
            i * ny + j
        } else {
            j * nx + i
        }
    };
    let width = 2 * band + 1;
    let mut a = vec![0.0f64; n * width];
    let mut rhs = vec![0.0f64; n];

    let conductivity = |c: usize| {
        if p.cells[c].is_solid() {
            p.solid_conductivity
        } else {
            p.fluid_conductivity
        }
    };
    let heaters = p.cells.iter().filter(|c| **c == Cell::Heater).count();
    let per_heater = if heaters == 0 {
        0.0
    } else {
        p.power / heaters as f64
    };
    // Heat carried per kelvin by a unit velocity through one cell face (per metre of depth).
    let carry = p.fluid_heat_capacity * p.cell_size;

    for j in 0..ny {
        for i in 0..nx {
            let c = j * nx + i;
            let row = unknown(i, j);
            let kc = conductivity(c);
            let fluid = !p.cells[c].is_solid();
            let mut diagonal = 0.0;
            // (neighbour, velocity component there, +1 if the neighbour is downstream of a positive velocity)
            let neighbours = [
                (i + 1 < nx).then(|| (c + 1, unknown(i + 1, j), p.ux, 1.0)),
                (i > 0).then(|| (c - 1, unknown(i - 1, j), p.ux, -1.0)),
                (j + 1 < ny).then(|| (c + nx, unknown(i, j + 1), p.uy, 1.0)),
                (j > 0).then(|| (c - nx, unknown(i, j - 1), p.uy, -1.0)),
            ];
            for (nb, col, velocity, sign) in neighbours.into_iter().flatten() {
                let kn = conductivity(nb);
                let mut coefficient = 2.0 * kc * kn / (kc + kn);
                if fluid && !p.cells[nb].is_solid() {
                    // Flow out of this cell toward the neighbour, in W/K; only inflow brings heat in.
                    let outflow = sign * 0.5 * (velocity[c] + velocity[nb]) * carry;
                    coefficient += (-outflow).max(0.0);
                }
                a[row * width + band + col - row] = -coefficient;
                diagonal += coefficient;
            }
            if i == 0 && fluid {
                let coefficient = 2.0 * kc + (p.ux[c] * carry).max(0.0);
                diagonal += coefficient;
                rhs[row] += coefficient * p.inlet_temperature;
            }
            if p.cells[c] == Cell::Heater {
                rhs[row] += per_heater;
            }
            a[row * width + band] = diagonal;
        }
    }

    solve_banded(&mut a, &mut rhs, n, band);

    let mut t = vec![0.0; n];
    for j in 0..ny {
        for i in 0..nx {
            t[j * nx + i] = rhs[unknown(i, j)];
        }
    }
    t
}

/// Gaussian elimination on a band matrix, in place; the solution is left in `rhs`. `a` holds `n` rows of
/// `2 * band + 1` entries with the diagonal in the middle. No pivoting: the matrices built above are
/// diagonally dominant.
fn solve_banded(a: &mut [f64], rhs: &mut [f64], n: usize, band: usize) {
    let width = 2 * band + 1;
    for k in 0..n {
        let last = (k + band).min(n - 1);
        let reach = last - k;
        let (upper, lower) = a.split_at_mut((k + 1) * width);
        let pivot_row = &upper[k * width + band..k * width + band + reach + 1];
        let pivot = pivot_row[0];
        let pivot_rhs = rhs[k];
        // Row `k + 1 + below` of the matrix is row `below` of `lower`.
        for (below, row_rhs) in rhs[k + 1..=last].iter_mut().enumerate() {
            let start = below * width + band - below - 1;
            let m = lower[start] / pivot;
            if m == 0.0 {
                continue;
            }
            let target = &mut lower[start..start + reach + 1];
            for (t, p) in target.iter_mut().zip(pivot_row).skip(1) {
                *t -= m * p;
            }
            target[0] = 0.0;
            *row_rhs -= m * pivot_rhs;
        }
    }
    for k in (0..n).rev() {
        let last = (k + band).min(n - 1);
        let mut sum = rhs[k];
        for c in k + 1..=last {
            sum -= a[k * width + band + c - k] * rhs[c];
        }
        rhs[k] = sum / a[k * width + band];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn banded_solve_matches_a_dense_solve() {
        // A small diagonally dominant system with a known answer.
        let n = 12;
        let band = 3;
        let width = 2 * band + 1;
        let mut dense = vec![vec![0.0; n]; n];
        for (r, row) in dense.iter_mut().enumerate() {
            for (c, v) in row.iter_mut().enumerate() {
                let d = r.abs_diff(c);
                if d == 0 {
                    *v = 10.0 + r as f64;
                } else if d <= band {
                    *v = -1.0 / (d as f64 + (r % 3) as f64);
                }
            }
        }
        let x: Vec<f64> = (0..n).map(|i| (i as f64 * 0.7).sin() + 2.0).collect();
        let mut rhs: Vec<f64> = dense
            .iter()
            .map(|row| row.iter().zip(&x).map(|(a, b)| a * b).sum())
            .collect();
        let mut a = vec![0.0; n * width];
        for r in 0..n {
            for c in r.saturating_sub(band)..=(r + band).min(n - 1) {
                a[r * width + band + c - r] = dense[r][c];
            }
        }
        solve_banded(&mut a, &mut rhs, n, band);
        for (got, want) in rhs.iter().zip(&x) {
            assert!((got - want).abs() < 1e-12, "{got} vs {want}");
        }
    }
}
