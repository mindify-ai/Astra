//! A small 2D fluid and heat solver for lightweight thermal design.
//!
//! It answers one kind of question: _a part gives off heat in a stream of air or water; how hot does it
//! get, what does the flow cost, and how much of the part can be removed before it overheats?_
//!
//! - [`Case`] is the input: a grid of cells (fluid, removable solid, fixed solid, heater), two materials,
//!   an inlet and a heat load. It is a JSON file (`*.thermal.json`).
//! - [`Sim`] runs it: lattice-Boltzmann flow ([`flow`]) and a steady energy balance ([`heat`]).
//! - [`Lightener`] removes the material that carries the least heat, step by step, while the hottest
//!   point stays under a limit.
//!
//! The same code runs natively (the `astra-thermal` command and the agents' tool) and as WebAssembly (the
//! Thermal design screen), so a result an agent reports is the result a person sees.
//!
//! It is a concept-design tool: two-dimensional, steady heat, constant properties, no radiation or
//! buoyancy. Use it to compare designs and find a direction, then confirm with a full CFD package.

pub mod case;
pub mod flow;
pub mod heat;
pub mod lighten;
pub mod mcp;
pub mod sim;
pub mod tool;

pub use case::{Case, Cell};
pub use lighten::{LightenReport, Lightener};
pub use sim::{Metrics, Sim};
