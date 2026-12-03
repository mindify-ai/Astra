//! The model file: species and reactions, as agents write it.

use std::collections::BTreeMap;
use std::fmt;

use serde::Deserialize;
use serde::de::{MapAccess, Visitor};

use crate::SimError;

/// Most species a model may have.
pub const MAX_SPECIES: usize = 64;
/// Most reactions a model may have.
pub const MAX_REACTIONS: usize = 256;
/// Most sample points a run may write (a result travels in the op log, so it stays small).
pub const MAX_POINTS: usize = 2001;
/// Sample points when the model doesn't say.
pub const DEFAULT_POINTS: usize = 201;
/// Largest stoichiometric coefficient.
pub const MAX_STOICHIOMETRY: u32 = 8;
/// Largest model file read.
pub const MAX_MODEL_BYTES: u64 = 256 * 1024;

/// How a model is integrated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Method {
    /// Deterministic rate equations (adaptive Runge–Kutta).
    #[default]
    Ode,
    /// Stochastic simulation (Gillespie's direct method) on molecule counts.
    Ssa,
}

impl Method {
    /// The name used in model files.
    pub fn name(self) -> &'static str {
        match self {
            Method::Ode => "ode",
            Method::Ssa => "ssa",
        }
    }
}

/// Whether a regulator raises or lowers a reaction's rate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Effect {
    /// Multiplies the rate by `xⁿ / (kⁿ + xⁿ)`.
    Activates,
    /// Multiplies the rate by `kⁿ / (kⁿ + xⁿ)`.
    Represses,
}

/// A Hill term on a reaction's rate.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Regulator {
    pub species: String,
    pub effect: Effect,
    /// The amount at which the term is one half.
    pub k: f64,
    /// The Hill coefficient.
    #[serde(default = "one")]
    pub n: f64,
}

/// One reaction with mass-action kinetics: `rate · Π reactantˢ · Π regulator terms`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reaction {
    #[serde(default)]
    pub name: Option<String>,
    /// Species consumed, with their stoichiometry. Empty for production from nothing.
    #[serde(default)]
    pub reactants: BTreeMap<String, u32>,
    /// Species produced, with their stoichiometry. Empty for decay.
    #[serde(default)]
    pub products: BTreeMap<String, u32>,
    /// The mass-action rate constant.
    pub rate: f64,
    #[serde(default)]
    pub regulators: Vec<Regulator>,
}

/// A reaction-network model.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Model {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub method: Method,
    /// Simulated time, from zero.
    pub duration: f64,
    /// Evenly spaced samples written, counting the one at time zero.
    #[serde(default = "default_points")]
    pub points: usize,
    /// Seed of the stochastic method: the same seed gives the same run.
    #[serde(default = "one_u64")]
    pub seed: u64,
    /// Initial amounts, in the order the file lists them (the order of the output columns).
    #[serde(deserialize_with = "ordered_amounts")]
    pub species: Vec<(String, f64)>,
    pub reactions: Vec<Reaction>,
}

fn one() -> f64 {
    1.0
}

fn one_u64() -> u64 {
    1
}

fn default_points() -> usize {
    DEFAULT_POINTS
}

/// A JSON object as pairs in document order, refusing a name given twice.
fn ordered_amounts<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<(String, f64)>, D::Error> {
    struct Pairs;
    impl<'de> Visitor<'de> for Pairs {
        type Value = Vec<(String, f64)>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an object of species names and initial amounts")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out: Vec<(String, f64)> = Vec::new();
            while let Some((name, amount)) = map.next_entry::<String, f64>()? {
                if out.iter().any(|(n, _)| *n == name) {
                    return Err(serde::de::Error::custom(format!(
                        "species {name} is listed twice"
                    )));
                }
                out.push((name, amount));
            }
            Ok(out)
        }
    }
    d.deserialize_map(Pairs)
}

fn invalid(message: impl Into<String>) -> SimError {
    SimError::Model(message.into())
}

/// A species name is an identifier, so the CSV needs no quoting.
fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 32
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !name.eq_ignore_ascii_case("time")
}

impl Model {
    /// Parse and validate a model file.
    pub fn parse(json: &str) -> Result<Model, SimError> {
        let model: Model = serde_json::from_str(json).map_err(|e| invalid(e.to_string()))?;
        model.validate()?;
        Ok(model)
    }

    /// Check the limits and that every reaction names known species.
    pub fn validate(&self) -> Result<(), SimError> {
        if self.species.is_empty() || self.species.len() > MAX_SPECIES {
            return Err(invalid(format!("a model has 1 to {MAX_SPECIES} species")));
        }
        if self.reactions.is_empty() || self.reactions.len() > MAX_REACTIONS {
            return Err(invalid(format!(
                "a model has 1 to {MAX_REACTIONS} reactions"
            )));
        }
        if !(self.duration.is_finite() && self.duration > 0.0) {
            return Err(invalid("duration must be a positive number"));
        }
        if !(2..=MAX_POINTS).contains(&self.points) {
            return Err(invalid(format!("points must be 2 to {MAX_POINTS}")));
        }
        for (name, amount) in &self.species {
            if !valid_name(name) {
                return Err(invalid(format!(
                    "species name {name:?} must be letters, digits or _ (at most 32, not starting with a digit, not \"time\")"
                )));
            }
            if !(amount.is_finite() && *amount >= 0.0) {
                return Err(invalid(format!(
                    "the initial amount of {name} must be zero or more"
                )));
            }
            if self.method == Method::Ssa && amount.fract() != 0.0 {
                return Err(invalid(format!(
                    "method ssa counts molecules: the initial amount of {name} must be a whole number"
                )));
            }
        }
        for (i, r) in self.reactions.iter().enumerate() {
            let label = r
                .name
                .clone()
                .unwrap_or_else(|| format!("reaction {}", i + 1));
            if !(r.rate.is_finite() && r.rate >= 0.0) {
                return Err(invalid(format!("{label}: rate must be zero or more")));
            }
            if r.reactants.is_empty() && r.products.is_empty() {
                return Err(invalid(format!("{label}: needs a reactant or a product")));
            }
            for (name, count) in r.reactants.iter().chain(&r.products) {
                if self.index(name).is_none() {
                    return Err(invalid(format!("{label}: unknown species {name}")));
                }
                if !(1..=MAX_STOICHIOMETRY).contains(count) {
                    return Err(invalid(format!(
                        "{label}: the stoichiometry of {name} must be 1 to {MAX_STOICHIOMETRY}"
                    )));
                }
            }
            for g in &r.regulators {
                if self.index(&g.species).is_none() {
                    return Err(invalid(format!(
                        "{label}: unknown regulator species {}",
                        g.species
                    )));
                }
                if !(g.k.is_finite() && g.k > 0.0 && g.n.is_finite() && g.n > 0.0) {
                    return Err(invalid(format!(
                        "{label}: a regulator needs k and n above zero"
                    )));
                }
            }
        }
        Ok(())
    }

    /// Position of a species in the output columns.
    pub fn index(&self, name: &str) -> Option<usize> {
        self.species.iter().position(|(n, _)| n == name)
    }
}
