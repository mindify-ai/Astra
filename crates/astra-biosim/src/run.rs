//! Running a model: adaptive Runge–Kutta for the rate equations, Gillespie's direct method for counts.

use std::fmt::Write as _;

use crate::SimError;
use crate::model::{Effect, Method, Model};

/// Most integration steps (ode) or reaction events (ssa) in one run. A run that needs more fails
/// instead of holding the runner node's processor.
pub const MAX_STEPS: u64 = 2_000_000;
/// Most steps times reactions in one run, so a large model gets fewer steps and a run stays within seconds.
const MAX_WORK: u64 = 100_000_000;

/// The step limit of a model with this many reactions.
pub fn step_limit(reactions: usize) -> u64 {
    (MAX_WORK / reactions.max(1) as u64).min(MAX_STEPS)
}

const RELATIVE_TOLERANCE: f64 = 1e-6;
const ABSOLUTE_TOLERANCE: f64 = 1e-9;

/// A finished run: one row of amounts per sample time.
#[derive(Debug, Clone, PartialEq)]
pub struct Run {
    pub name: Option<String>,
    pub method: Method,
    /// Column names, in the model's order.
    pub species: Vec<String>,
    pub time: Vec<f64>,
    /// `rows[i][j]` is the amount of `species[j]` at `time[i]`.
    pub rows: Vec<Vec<f64>>,
    /// Integration steps taken (ode) or reaction events fired (ssa).
    pub steps: u64,
}

struct Rx {
    rate: f64,
    reactants: Vec<(usize, u32)>,
    /// Net change per species when the reaction fires once.
    change: Vec<(usize, f64)>,
    regulators: Vec<Hill>,
}

struct Hill {
    species: usize,
    /// `kⁿ`.
    kn: f64,
    n: f64,
    represses: bool,
}

impl Hill {
    fn term(&self, y: &[f64]) -> f64 {
        let xn = y[self.species].max(0.0).powf(self.n);
        if self.represses {
            self.kn / (self.kn + xn)
        } else {
            xn / (self.kn + xn)
        }
    }
}

impl Rx {
    /// Deterministic rate: `rate · Π xˢ`.
    fn rate(&self, y: &[f64]) -> f64 {
        let mut v = self.rate;
        for &(i, s) in &self.reactants {
            let x = y[i].max(0.0);
            for _ in 0..s {
                v *= x;
            }
        }
        self.regulators.iter().fold(v, |v, g| v * g.term(y))
    }

    /// Stochastic propensity: `rate · Π x(x−1)…(x−s+1)`, zero when a reactant is short.
    fn propensity(&self, y: &[f64]) -> f64 {
        let mut v = self.rate;
        for &(i, s) in &self.reactants {
            for j in 0..s {
                v *= (y[i] - f64::from(j)).max(0.0);
            }
        }
        self.regulators.iter().fold(v, |v, g| v * g.term(y))
    }
}

fn compile(model: &Model) -> Vec<Rx> {
    model
        .reactions
        .iter()
        .map(|r| {
            let at = |name: &str| model.index(name).unwrap_or_default();
            let mut change = vec![0.0; model.species.len()];
            for (name, s) in &r.reactants {
                change[at(name)] -= f64::from(*s);
            }
            for (name, s) in &r.products {
                change[at(name)] += f64::from(*s);
            }
            Rx {
                rate: r.rate,
                reactants: r.reactants.iter().map(|(n, s)| (at(n), *s)).collect(),
                change: change
                    .into_iter()
                    .enumerate()
                    .filter(|(_, c)| *c != 0.0)
                    .collect(),
                regulators: r
                    .regulators
                    .iter()
                    .map(|g| Hill {
                        species: at(&g.species),
                        kn: g.k.powf(g.n),
                        n: g.n,
                        represses: g.effect == Effect::Represses,
                    })
                    .collect(),
            }
        })
        .collect()
}

fn derivative(net: &[Rx], y: &[f64], out: &mut [f64]) {
    out.fill(0.0);
    for rx in net {
        let v = rx.rate(y);
        for &(i, c) in &rx.change {
            out[i] += c * v;
        }
    }
}

// Cash–Karp coefficients: a fifth-order step with an embedded fourth-order one for the error.
const A: [[f64; 5]; 5] = [
    [1.0 / 5.0, 0.0, 0.0, 0.0, 0.0],
    [3.0 / 40.0, 9.0 / 40.0, 0.0, 0.0, 0.0],
    [3.0 / 10.0, -9.0 / 10.0, 6.0 / 5.0, 0.0, 0.0],
    [-11.0 / 54.0, 5.0 / 2.0, -70.0 / 27.0, 35.0 / 27.0, 0.0],
    [
        1631.0 / 55296.0,
        175.0 / 512.0,
        575.0 / 13824.0,
        44275.0 / 110592.0,
        253.0 / 4096.0,
    ],
];
const B5: [f64; 6] = [
    37.0 / 378.0,
    0.0,
    250.0 / 621.0,
    125.0 / 594.0,
    0.0,
    512.0 / 1771.0,
];
const B4: [f64; 6] = [
    2825.0 / 27648.0,
    0.0,
    18575.0 / 48384.0,
    13525.0 / 55296.0,
    277.0 / 14336.0,
    1.0 / 4.0,
];

fn too_many(method: Method, time: f64, limit: u64) -> SimError {
    let what = match method {
        Method::Ode => "integration steps: the model is stiff",
        Method::Ssa => "reaction events",
    };
    SimError::Run(format!(
        "stopped at time {time}: the run needs more than {limit} {what}. Shorten duration, or rescale the rates and amounts"
    ))
}

fn ode(
    model: &Model,
    net: &[Rx],
    sample: impl Fn(usize) -> f64,
) -> Result<(Vec<Vec<f64>>, u64), SimError> {
    let n = model.species.len();
    let mut y: Vec<f64> = model.species.iter().map(|(_, a)| *a).collect();
    let scale = y.iter().fold(0.0_f64, |m, v| m.max(*v));
    let atol = ABSOLUTE_TOLERANCE * if scale > 0.0 { scale } else { 1.0 };
    let mut k = vec![vec![0.0; n]; 6];
    let mut stage = vec![0.0; n];
    let mut next = vec![0.0; n];
    let mut rows = vec![y.clone()];
    let mut t = 0.0;
    let mut h = (sample(1) - sample(0)) / 4.0;
    let mut steps = 0u64;
    let limit = step_limit(net.len());
    for point in 1..model.points {
        let end = sample(point);
        while t < end {
            steps += 1;
            if steps > limit {
                return Err(too_many(Method::Ode, t, limit));
            }
            // Never step past the sample time; a step this short is not the controller's choice.
            let step = h.min(end - t);
            if t + step == t {
                return Err(too_many(Method::Ode, t, limit));
            }
            derivative(net, &y, &mut k[0]);
            for s in 0..5 {
                for i in 0..n {
                    let slope: f64 = (0..=s).map(|j| A[s][j] * k[j][i]).sum();
                    stage[i] = y[i] + step * slope;
                }
                derivative(net, &stage, &mut k[s + 1]);
            }
            let mut error = 0.0_f64;
            for i in 0..n {
                let fifth: f64 = (0..6).map(|j| B5[j] * k[j][i]).sum();
                let fourth: f64 = (0..6).map(|j| B4[j] * k[j][i]).sum();
                next[i] = y[i] + step * fifth;
                let tolerance = atol + RELATIVE_TOLERANCE * y[i].abs().max(next[i].abs());
                error = error.max((step * (fifth - fourth)).abs() / tolerance);
            }
            if !error.is_finite() {
                h = step * 0.1;
                continue;
            }
            if error <= 1.0 {
                t = if step == end - t { end } else { t + step };
                y.copy_from_slice(&next);
                let grow = if error > 0.0 {
                    (0.9 * error.powf(-0.2)).clamp(0.2, 5.0)
                } else {
                    5.0
                };
                // A step cut short by the sample time says nothing about the next one: keep `h`.
                h = if step < h {
                    h.max(step * grow)
                } else {
                    step * grow
                };
            } else {
                h = step * (0.9 * error.powf(-0.25)).max(0.1);
            }
        }
        if y.iter().any(|v| !v.is_finite()) {
            return Err(SimError::Run(format!(
                "the amounts stopped being finite near time {end}: check the rates"
            )));
        }
        // Rounding can leave an amount a hair under zero.
        rows.push(
            y.iter()
                .map(|v| if *v < 0.0 && *v > -atol { 0.0 } else { *v })
                .collect(),
        );
    }
    Ok((rows, steps))
}

/// SplitMix64: a small generator that is the same on every platform.
struct Random(u64);

impl Random {
    /// Uniform in the open interval (0, 1).
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        // 53 random bits, moved off zero by half a step. The cast is exact: the value is below 2⁵³.
        ((z >> 11) as f64 + 0.5) / 9_007_199_254_740_992.0
    }
}

fn ssa(
    model: &Model,
    net: &[Rx],
    sample: impl Fn(usize) -> f64,
) -> Result<(Vec<Vec<f64>>, u64), SimError> {
    let mut y: Vec<f64> = model.species.iter().map(|(_, a)| *a).collect();
    let mut random = Random(model.seed);
    let mut propensity = vec![0.0; net.len()];
    let mut rows = Vec::with_capacity(model.points);
    let mut t = 0.0;
    let mut events = 0u64;
    let limit = step_limit(net.len());
    loop {
        let mut total = 0.0;
        for (a, rx) in propensity.iter_mut().zip(net) {
            *a = rx.propensity(&y);
            total += *a;
        }
        if !total.is_finite() {
            return Err(SimError::Run(format!(
                "the amounts stopped being finite near time {t}: check the rates"
            )));
        }
        // Nothing can fire: the amounts stay as they are to the end.
        let fires_at = if total > 0.0 {
            t - random.next().ln() / total
        } else {
            f64::INFINITY
        };
        while rows.len() < model.points && sample(rows.len()) < fires_at {
            rows.push(y.clone());
        }
        if rows.len() == model.points {
            return Ok((rows, events));
        }
        events += 1;
        if events > limit {
            return Err(too_many(Method::Ssa, t, limit));
        }
        t = fires_at;
        let mut pick = random.next() * total;
        let mut fired = net.len() - 1;
        for (i, a) in propensity.iter().enumerate() {
            if *a > 0.0 {
                fired = i;
                if pick < *a {
                    break;
                }
                pick -= *a;
            }
        }
        for &(i, c) in &net[fired].change {
            y[i] += c;
        }
    }
}

impl Model {
    /// Run the model. Deterministic: the same model gives the same run.
    pub fn run(&self) -> Result<Run, SimError> {
        self.validate()?;
        let net = compile(self);
        // The count is at most `MAX_POINTS`, so the casts are exact.
        let last = (self.points - 1) as f64;
        let duration = self.duration;
        let sample = move |i: usize| duration * (i as f64) / last;
        let (rows, steps) = match self.method {
            Method::Ode => ode(self, &net, sample)?,
            Method::Ssa => ssa(self, &net, sample)?,
        };
        Ok(Run {
            name: self.name.clone(),
            method: self.method,
            species: self.species.iter().map(|(n, _)| n.clone()).collect(),
            time: (0..self.points).map(sample).collect(),
            rows,
            steps,
        })
    }
}

/// A number with six significant digits and no exponent, so every CSV reader takes it.
pub fn number(v: f64) -> String {
    match format!("{v:.5e}").parse::<f64>() {
        Ok(0.0) => "0".into(),
        Ok(rounded) => rounded.to_string(),
        Err(_) => v.to_string(),
    }
}

impl Run {
    /// The time series as CSV: a `time` column, then one column per species.
    pub fn to_csv(&self) -> String {
        let mut out = String::from("time");
        for name in &self.species {
            out.push(',');
            out.push_str(name);
        }
        out.push('\n');
        for (t, row) in self.time.iter().zip(&self.rows) {
            out.push_str(&number(*t));
            for v in row {
                out.push(',');
                out.push_str(&number(*v));
            }
            out.push('\n');
        }
        out
    }

    /// A short text table: where each species ends, its range, and when it peaks.
    pub fn summary(&self) -> String {
        let mut table = vec![[
            "species".to_string(),
            "final".into(),
            "min".into(),
            "max".into(),
            "peak at".into(),
        ]];
        for (j, name) in self.species.iter().enumerate() {
            let column = || self.rows.iter().map(|r| r[j]);
            let min = column().fold(f64::INFINITY, f64::min);
            let (peak, max) = column()
                .enumerate()
                .fold((0, f64::NEG_INFINITY), |best, (i, v)| {
                    if v > best.1 { (i, v) } else { best }
                });
            table.push([
                name.clone(),
                number(column().next_back().unwrap_or(0.0)),
                number(min),
                number(max),
                number(self.time[peak]),
            ]);
        }
        let mut width = [0usize; 5];
        for row in &table {
            for (w, cell) in width.iter_mut().zip(row) {
                *w = (*w).max(cell.len());
            }
        }
        let mut out = format!(
            "{}{}, {} points over {} time units, {} {}\n",
            self.name
                .as_deref()
                .map(|n| format!("{n}: "))
                .unwrap_or_default(),
            self.method.name(),
            self.time.len(),
            number(self.time.last().copied().unwrap_or(0.0)),
            self.steps,
            match self.method {
                Method::Ode => "integration steps",
                Method::Ssa => "reaction events",
            },
        );
        for row in &table {
            let _ = write!(out, "{:<w$}", row[0], w = width[0]);
            for (cell, w) in row.iter().zip(width).skip(1) {
                let _ = write!(out, "  {cell:>w$}");
            }
            out.push('\n');
        }
        out
    }
}
