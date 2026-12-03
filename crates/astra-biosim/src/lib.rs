//! A small reaction-network simulator for Astra agents.
//!
//! A model is a JSON file of species and mass-action reactions (see [`GUIDE`]). It is integrated as rate
//! equations ([`Method::Ode`]) or with Gillespie's algorithm on molecule counts ([`Method::Ssa`]), and the
//! time series is written as CSV. It depends on serde alone, and a run repeats: the same model gives the same
//! series, whatever the seed of anything else on the machine.
//!
//! The file names are the contract with the rest of Astra: a run writes `<name>.sim.csv`, and clients chart
//! any file with that suffix in a mission's result. Other tools (a molecular-dynamics script, say) join in by
//! writing the same CSV.

use std::io::Read as _;
use std::path::{Path, PathBuf};

mod model;
mod run;

pub use model::{
    DEFAULT_POINTS, Effect, MAX_MODEL_BYTES, MAX_POINTS, MAX_REACTIONS, MAX_SPECIES,
    MAX_STOICHIOMETRY, Method, Model, Reaction, Regulator,
};
pub use run::{MAX_STEPS, Run, number, step_limit};

/// Suffix of a model file.
pub const MODEL_SUFFIX: &str = ".sim.json";
/// Suffix of a run's time series. Clients chart result files with this suffix.
pub const OUTPUT_SUFFIX: &str = ".sim.csv";

/// The model format, for agents (the `simulate` tool's description and `astrad simulate --help`).
pub const GUIDE: &str = r#"A model is a JSON file named <name>.sim.json:
{
  "name": "SIR epidemic",
  "method": "ode",
  "duration": 60,
  "points": 121,
  "species": { "S": 990, "I": 10, "R": 0 },
  "reactions": [
    { "name": "infection", "reactants": { "S": 1, "I": 1 }, "products": { "I": 2 }, "rate": 0.0005 },
    { "name": "recovery", "reactants": { "I": 1 }, "products": { "R": 1 }, "rate": 0.1 }
  ]
}
- species: initial amounts (concentrations, or molecule counts). Their order is the order of the output columns.
- reactions: mass-action kinetics, rate x the product of the reactant amounts. reactants and products map a
  species to its stoichiometry; leave reactants out for production from nothing, products out for decay.
- regulators (optional, per reaction): [{ "species": "X", "effect": "activates" | "represses", "k": 20, "n": 2 }]
  multiplies the rate by a Hill term (activates: x^n / (k^n + x^n); represses: k^n / (k^n + x^n)).
- method: "ode" (rate equations, the default) or "ssa" (Gillespie's stochastic algorithm on whole molecule
  counts; "seed" picks the run, default 1).
- duration: simulated time from zero. points: samples written, default 201, at most 2001.
The run writes <name>.sim.csv next to the model: a "time" column, then one column per species. Commit both
files: Astra charts every *.sim.csv in the mission's result."#;

/// Why a simulation didn't produce a run.
#[derive(Debug, thiserror::Error)]
pub enum SimError {
    /// The model file is wrong; the message says what to fix.
    #[error("invalid model: {0}")]
    Model(String),
    /// The model is well formed but the run failed.
    #[error("{0}")]
    Run(String),
    #[error("{0}: {1}")]
    Io(PathBuf, std::io::Error),
}

/// Where a model's time series goes: `sir.sim.json` (or `sir.json`) gives `sir.sim.csv`, beside it.
pub fn output_path(model: &Path) -> PathBuf {
    let name = model
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stem = name
        .strip_suffix(MODEL_SUFFIX)
        .or_else(|| name.strip_suffix(".json"))
        .unwrap_or(&name);
    model.with_file_name(format!("{stem}{OUTPUT_SUFFIX}"))
}

/// Read the model at `model`, run it, and write the CSV to `output` (its directory is created).
pub fn run_file(model: &Path, output: &Path) -> Result<Run, SimError> {
    let io = |path: &Path| {
        let path = path.to_path_buf();
        move |e| SimError::Io(path, e)
    };
    let mut text = String::new();
    std::fs::File::open(model)
        .map_err(io(model))?
        .take(MAX_MODEL_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(io(model))?;
    if text.len() as u64 > MAX_MODEL_BYTES {
        return Err(SimError::Model(format!(
            "the file is larger than {} KB",
            MAX_MODEL_BYTES / 1024
        )));
    }
    let run = Model::parse(&text)?.run()?;
    if let Some(dir) = output.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(io(dir))?;
    }
    std::fs::write(output, run.to_csv()).map_err(io(output))?;
    Ok(run)
}
