//! The case file: what to simulate. JSON, camelCase, the same document for people, agents and the screen.

use serde::{Deserialize, Serialize};

/// Largest grid the solver accepts. The heat solve is a banded factorisation, so memory grows with
/// `cells × min(nx, ny)`; these limits keep it under about 70 MB and a second or so per solve.
pub const MAX_CELLS: usize = 32_768;
/// Largest value of the shorter grid side.
pub const MAX_SHORT_SIDE: usize = 128;
/// Smallest grid side.
pub const MIN_SIDE: usize = 8;

/// What a cell is made of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Cell {
    /// Open to the flow. `.` in a case file.
    Fluid = 0,
    /// Solid that the lightening pass may remove. `#`.
    Solid = 1,
    /// Solid that must stay (a base plate, a wall). `B`.
    Fixed = 2,
    /// Solid that gives off heat and must stay. `H`.
    Heater = 3,
}

impl Cell {
    /// Whether the flow is blocked here.
    pub fn is_solid(self) -> bool {
        self != Cell::Fluid
    }

    /// The character used in a case file's `cells` rows.
    pub fn symbol(self) -> char {
        match self {
            Cell::Fluid => '.',
            Cell::Solid => '#',
            Cell::Fixed => 'B',
            Cell::Heater => 'H',
        }
    }

    /// The cell for a case-file character.
    pub fn from_symbol(c: char) -> Option<Cell> {
        match c {
            '.' | ' ' => Some(Cell::Fluid),
            '#' => Some(Cell::Solid),
            'B' => Some(Cell::Fixed),
            'H' => Some(Cell::Heater),
            _ => None,
        }
    }

    /// The cell for its numeric code (the WebAssembly interface).
    pub fn from_code(code: u8) -> Option<Cell> {
        match code {
            0 => Some(Cell::Fluid),
            1 => Some(Cell::Solid),
            2 => Some(Cell::Fixed),
            3 => Some(Cell::Heater),
            _ => None,
        }
    }
}

/// The grid: `nx` cells along the flow (left to right), `ny` across it, square cells of `cellSize` metres.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grid {
    pub nx: usize,
    pub ny: usize,
    pub cell_size: f64,
}

/// Fluid properties in SI units.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fluid {
    pub name: String,
    /// kg/m³
    pub density: f64,
    /// Kinematic viscosity, m²/s.
    pub viscosity: f64,
    /// W/(m·K)
    pub conductivity: f64,
    /// J/(kg·K)
    pub specific_heat: f64,
}

/// Solid properties in SI units.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Solid {
    pub name: String,
    /// kg/m³
    pub density: f64,
    /// W/(m·K)
    pub conductivity: f64,
}

/// A named preset (`"air"`) or explicit properties.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FluidSpec {
    Preset(String),
    Custom(Fluid),
}

/// A named preset (`"aluminium"`) or explicit properties.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SolidSpec {
    Preset(String),
    Custom(Solid),
}

/// Names accepted for [`FluidSpec::Preset`].
pub const FLUID_PRESETS: [&str; 2] = ["air", "water"];
/// Names accepted for [`SolidSpec::Preset`].
pub const SOLID_PRESETS: [&str; 3] = ["aluminium", "copper", "steel"];

impl FluidSpec {
    /// The properties, at about 25 °C for presets.
    pub fn resolve(&self) -> Result<Fluid, String> {
        let (name, density, viscosity, conductivity, specific_heat) = match self {
            FluidSpec::Custom(f) => return Ok(f.clone()),
            FluidSpec::Preset(p) => match p.as_str() {
                "air" => ("air", 1.184, 1.562e-5, 0.0262, 1007.0),
                "water" => ("water", 997.0, 8.93e-7, 0.607, 4181.0),
                other => {
                    return Err(format!(
                        "unknown fluid \"{other}\": use one of {FLUID_PRESETS:?} or give its properties"
                    ));
                }
            },
        };
        Ok(Fluid {
            name: name.into(),
            density,
            viscosity,
            conductivity,
            specific_heat,
        })
    }
}

impl SolidSpec {
    /// The properties (typical engineering alloys for presets).
    pub fn resolve(&self) -> Result<Solid, String> {
        let (name, density, conductivity) = match self {
            SolidSpec::Custom(s) => return Ok(s.clone()),
            SolidSpec::Preset(p) => match p.as_str() {
                "aluminium" | "aluminum" => ("aluminium", 2700.0, 167.0),
                "copper" => ("copper", 8960.0, 390.0),
                "steel" => ("steel", 7850.0, 50.0),
                other => {
                    return Err(format!(
                        "unknown solid \"{other}\": use one of {SOLID_PRESETS:?} or give its properties"
                    ));
                }
            },
        };
        Ok(Solid {
            name: name.into(),
            density,
            conductivity,
        })
    }
}

/// The flow entering at the left edge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Inlet {
    /// m/s, uniform across the inlet.
    pub velocity: f64,
    /// °C
    pub temperature: f64,
}

/// Heat given off by the heater cells.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Heat {
    /// Total power in watts per metre of depth, spread evenly over the heater cells.
    pub power: f64,
}

/// A rectangle of cells, placed before `cells` rows are read. `x`, `y` are the top-left cell.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Shape {
    pub kind: ShapeKind,
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

/// What a [`Shape`] is filled with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShapeKind {
    Fluid,
    Solid,
    Fixed,
    Heater,
}

impl From<ShapeKind> for Cell {
    fn from(k: ShapeKind) -> Cell {
        match k {
            ShapeKind::Fluid => Cell::Fluid,
            ShapeKind::Solid => Cell::Solid,
            ShapeKind::Fixed => Cell::Fixed,
            ShapeKind::Heater => Cell::Heater,
        }
    }
}

/// Settings of the lightening pass.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lighten {
    /// The hottest the part may get, °C. Material is removed until the next step would exceed it.
    pub max_temperature: f64,
    /// Share of the removable material taken off per step.
    #[serde(default = "default_remove_per_step")]
    pub remove_per_step: f64,
    /// Upper bound on steps.
    #[serde(default = "default_max_iterations")]
    pub max_iterations: usize,
}

fn default_remove_per_step() -> f64 {
    0.03
}

fn default_max_iterations() -> usize {
    80
}

/// A case file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Case {
    /// Format version; always 1.
    pub version: u32,
    #[serde(default)]
    pub name: String,
    pub grid: Grid,
    pub fluid: FluidSpec,
    pub solid: SolidSpec,
    pub inlet: Inlet,
    pub heat: Heat,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shapes: Vec<Shape>,
    /// `ny` rows of `nx` characters, top row first: `.` fluid, `#` solid, `B` fixed solid, `H` heater.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cells: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lighten: Option<Lighten>,
}

/// Whether fluid can get from the left edge to the right edge (moving between cells that share a side).
pub fn is_open(cells: &[Cell], nx: usize) -> bool {
    let ny = cells.len() / nx;
    let mut seen = vec![false; cells.len()];
    let mut stack: Vec<usize> = (0..ny)
        .map(|j| j * nx)
        .filter(|&c| cells[c] == Cell::Fluid)
        .collect();
    for &c in &stack {
        seen[c] = true;
    }
    while let Some(c) = stack.pop() {
        let (i, j) = (c % nx, c / nx);
        if i == nx - 1 {
            return true;
        }
        let neighbours = [
            (i > 0).then(|| c - 1),
            Some(c + 1),
            (j > 0).then(|| c - nx),
            (j + 1 < ny).then(|| c + nx),
        ];
        for n in neighbours.into_iter().flatten() {
            if cells[n] == Cell::Fluid && !seen[n] {
                seen[n] = true;
                stack.push(n);
            }
        }
    }
    false
}

/// The smallest share of any column that is open to the flow: where the duct is tightest.
pub fn tightest_opening(cells: &[Cell], nx: usize) -> f64 {
    let ny = cells.len() / nx;
    let open = (0..nx)
        .map(|i| (0..ny).filter(|j| cells[j * nx + i] == Cell::Fluid).count())
        .min()
        .unwrap_or(0);
    open.max(1) as f64 / ny as f64
}

fn positive(what: &str, v: f64) -> Result<(), String> {
    if v.is_finite() && v > 0.0 {
        Ok(())
    } else {
        Err(format!("{what} must be a positive number"))
    }
}

impl Case {
    /// Parse and validate a case file.
    pub fn from_json(text: &str) -> Result<Case, String> {
        let case: Case =
            serde_json::from_str(text).map_err(|e| format!("not a valid case file: {e}"))?;
        case.layout()?;
        Ok(case)
    }

    /// The case as pretty JSON.
    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).unwrap_or_default()
    }

    /// Validate the case and return its cells, row by row from the top (`index = j * nx + i`).
    pub fn layout(&self) -> Result<Vec<Cell>, String> {
        if self.version != 1 {
            return Err(format!(
                "unsupported case version {} (expected 1)",
                self.version
            ));
        }
        let Grid { nx, ny, cell_size } = self.grid;
        if nx < MIN_SIDE || ny < MIN_SIDE {
            return Err(format!(
                "the grid must be at least {MIN_SIDE} cells on each side"
            ));
        }
        if nx.saturating_mul(ny) > MAX_CELLS || nx.min(ny) > MAX_SHORT_SIDE {
            return Err(format!(
                "the grid is too large: at most {MAX_CELLS} cells, with the shorter side at most {MAX_SHORT_SIDE}"
            ));
        }
        positive("grid.cellSize", cell_size)?;
        let fluid = self.fluid.resolve()?;
        positive("fluid.density", fluid.density)?;
        positive("fluid.viscosity", fluid.viscosity)?;
        positive("fluid.conductivity", fluid.conductivity)?;
        positive("fluid.specificHeat", fluid.specific_heat)?;
        let solid = self.solid.resolve()?;
        positive("solid.density", solid.density)?;
        positive("solid.conductivity", solid.conductivity)?;
        positive("inlet.velocity", self.inlet.velocity)?;
        if !self.inlet.temperature.is_finite() {
            return Err("inlet.temperature must be a number".into());
        }
        if !self.heat.power.is_finite() || self.heat.power < 0.0 {
            return Err("heat.power must be zero or more".into());
        }
        if let Some(l) = &self.lighten {
            if !l.max_temperature.is_finite() {
                return Err("lighten.maxTemperature must be a number".into());
            }
            if !(l.remove_per_step > 0.0 && l.remove_per_step <= 0.25) {
                return Err("lighten.removePerStep must be between 0 and 0.25".into());
            }
            if l.max_iterations == 0 || l.max_iterations > 500 {
                return Err("lighten.maxIterations must be between 1 and 500".into());
            }
        }

        let mut cells = vec![Cell::Fluid; nx * ny];
        for (n, s) in self.shapes.iter().enumerate() {
            let (x1, y1) = (s.x.saturating_add(s.w), s.y.saturating_add(s.h));
            if s.w == 0 || s.h == 0 || x1 > nx || y1 > ny {
                return Err(format!("shapes[{n}] does not fit inside the grid"));
            }
            for j in s.y..y1 {
                for i in s.x..x1 {
                    cells[j * nx + i] = s.kind.into();
                }
            }
        }
        if !self.cells.is_empty() {
            if self.cells.len() != ny {
                return Err(format!(
                    "cells has {} rows, the grid has {ny}",
                    self.cells.len()
                ));
            }
            for (j, row) in self.cells.iter().enumerate() {
                if row.chars().count() != nx {
                    return Err(format!(
                        "cells row {j} has {} characters, the grid is {nx} wide",
                        row.chars().count()
                    ));
                }
                for (i, ch) in row.chars().enumerate() {
                    cells[j * nx + i] = Cell::from_symbol(ch).ok_or_else(|| {
                        format!("cells row {j} has an unknown character '{ch}' (use . # B H)")
                    })?;
                }
            }
        }
        if !is_open(&cells, nx) {
            return Err(
                "the duct is blocked: leave an open path from the left edge to the right edge"
                    .into(),
            );
        }
        Ok(cells)
    }

    /// The same case with its geometry written as `cells` rows (and no `shapes`).
    pub fn with_cells(&self, cells: &[Cell]) -> Case {
        let nx = self.grid.nx;
        let mut case = self.clone();
        case.shapes.clear();
        case.cells = cells
            .chunks(nx)
            .map(|row| row.iter().map(|c| c.symbol()).collect())
            .collect();
        case
    }
}
