# Thermal design: fluid, heat and lightening

Astra has a small fluid and heat solver for **lightweight thermal design**: draw a heated part in a duct, see
how the flow cools it, and let the solver take off the material the part does not need while its hottest point
stays under a limit you set.

There is one solver, used two ways:

- **People** use the Thermal design screen (`/thermal`: More tools in the sidebar, the command palette, or Settings → Features). It works
  on desktop, web and phones, and offline.
- **Agents** run the same solver on case files in the repository, as a tool on the runner node.

Both give the same numbers. The solver is one Rust crate that runs natively for agents and as WebAssembly in the
UI, and a shared fixture holds the two builds to each other.

This is separate from the reaction-network simulations in [SIMULATION.md](SIMULATION.md) (`*.sim.json` models,
the `simulate` tool, charts on Review). Thermal cases are `*.thermal.json` and have their own tool.

## What it is, and is not

It is a **concept-design tool**. It answers "which of these shapes cools better, and how much lighter can this
one be?" in seconds, so that a person or an agent can try many shapes. It is not a replacement for a full CFD
package: confirm the design you pick with one.

- Two-dimensional. A case is a slice through a duct, and results are per metre of depth. Flow cannot pass
  between features the way it does in 3D: fins standing across the flow act as ribs with dead air between them.
- Steady heat on the settled flow. When the flow sheds vortices, temperatures use the time-averaged flow and the
  result says so.
- Forced convection only: no buoyancy and no radiation. Fluid properties are constant.
- Laminar to mildly unsteady flow. On a grid too coarse for the speed, a subgrid model keeps the run stable and
  the result carries a warning that the numbers are indicative.
- Lightening is thermal only. It keeps the part in one piece and attached to its fixed cells, but it does not
  check stiffness or strength.

## A case

A case is a JSON file named `*.thermal.json`. Units are SI; temperatures are in °C; power is in watts per metre of
depth. The fluid enters at the left edge and leaves at the right; the top and bottom are insulated walls.

```json
{
  "version": 1,
  "name": "Finned heat sink in a duct",
  "grid": { "nx": 128, "ny": 48, "cellSize": 0.00025 },
  "fluid": "air",
  "solid": "aluminium",
  "inlet": { "velocity": 0.3, "temperature": 25 },
  "heat": { "power": 20 },
  "shapes": [{ "kind": "fixed", "x": 36, "y": 44, "w": 56, "h": 4 }],
  "cells": ["…48 rows of 128 characters…"],
  "lighten": { "maxTemperature": 70 }
}
```

| Field     | Meaning                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grid`    | `nx` × `ny` square cells of `cellSize` metres. At least 8 on each side, at most 32,768 cells, shorter side at most 128.                                             |
| `fluid`   | `"air"` or `"water"` (at 25 °C), or `{name, density, viscosity, conductivity, specificHeat}` with kinematic viscosity in m²/s.                                      |
| `solid`   | `"aluminium"`, `"copper"` or `"steel"`, or `{name, density, conductivity}`.                                                                                         |
| `inlet`   | Mean `velocity` (m/s) and `temperature` (°C) of the fluid coming in.                                                                                                |
| `heat`    | Total `power` (W per metre of depth), spread evenly over the heater cells.                                                                                          |
| `shapes`  | Rectangles in cells from the top-left corner, placed in order. `kind` is `solid`, `fixed`, `heater` or `fluid`.                                                     |
| `cells`   | `ny` rows of `nx` characters, top row first, placed after the shapes: `.` fluid, `#` removable solid, `B` fixed solid, `H` heater.                                  |
| `lighten` | `maxTemperature` (°C) the hottest point must stay under. Optional: `removePerStep` (share of removable cells per step, default 0.03), `maxIterations` (default 80). |

Give `shapes`, `cells` or both. A case needs an open path from inlet to outlet, and heater cells for there to
be anything to cool.
Unknown fields are refused, so a misspelt setting is reported instead of ignored. `fixtures/thermal/heatsink.thermal.json`
is a complete example (`astra-thermal example` prints it).

**Removable or fixed.** Lightening only ever removes `#` cells. Draw what must stay (a base plate, mounting
points, the heat source) as `B` and `H`.

## Importing a part from CAD

The Thermal design screen imports a part from a CAD file instead of drawing it (**Import CAD → Open CAD file**), and
the editor's preview of an STL, OBJ or DXF file has a **THERMAL →** button that opens the part there directly.

- **STL (ASCII or binary) and OBJ** are 3D, so the part is _cut_: a plane across the depth axis slices the mesh,
  and the section is what the flow sees (results stay per metre of depth). By default the cut runs through the
  middle, looking along the part's shorter level side, so the flow runs along its length. Choose the axis and
  where along it to cut.
- **ASCII DXF** is already a profile. Closed outlines are filled, and loose lines whose ends meet are joined into
  outlines first; holes stay open (even-odd fill). Open lines are left out, with a note. Pick a layer when the
  drawing has a frame or notes on other layers.

The outline is laid on square cells (**Cells across the part**, 8 to 120, lowered if the duct would be too large
for the solver), and set in a duct with room upstream and about twice the part's size downstream for the wake.
The part sits in the middle of the duct or on its floor, and can be turned in quarter turns, since the flow always
runs left to right. Every cell of the part is removable (`#`) except the heat source: its bottom rows (a component
on its base) or the whole part (a heated body) become heater cells (`H`). Redraw with the tools afterwards to mark
fixed material or move the heater. Fluid, material, inlet, heat and the limit carry over from the case on the
screen.

STL and OBJ carry no unit, so millimetres are assumed; a DXF's `$INSUNITS` is used when it declares mm, cm, m, in
or ft. Change **File units** if the part comes in the wrong size. A note says when thin walls or fins are finer
than a cell (the cells cover a noticeably different area than the outline), or when the mesh is not closed where
it is cut.

The importer (`packages/app/src/shared/cadImport.ts`) is pure TypeScript and runs on the device; the imported part
is an ordinary case, so **Case file → Show case file** gives agents the same geometry as a `*.thermal.json`.
STEP, IGES and other B-rep formats are not read: export STL or DXF from the CAD tool.

## Results

| Result              | Meaning                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `maxTemperature`    | Hottest point of the part, °C, with `hotSpot` as its column and row.                                 |
| `heaterTemperature` | Mean temperature of the heater cells.                                                                |
| `outletTemperature` | Flow-weighted mean temperature of the fluid leaving.                                                 |
| `thermalResistance` | (hottest point − inlet temperature) ÷ power, K·m/W. Lower is better.                                 |
| `pressureDrop`      | Inlet to outlet, Pa. With `pumpingPower` (W per metre of depth), what the cooling costs.             |
| `mass`              | Mass of all solid cells, kg per metre of depth.                                                      |
| `energyBalance`     | Heat leaving with the flow ÷ heat put in. Close to 1 on a trustworthy run.                           |
| `flow`              | Reynolds number, time steps taken, whether the flow is `steady`, and whether the grid `resolved` it. |
| `warnings`          | Plain-language notes on anything that limits how far to trust the numbers.                           |

## Lightening

Each step removes the removable surface cells that carry the least heat, lets the flow settle around the new
shape, and solves for temperature again. A step that takes the hottest point over the limit is undone and
retried at half the size. The run stops when even one more cell would exceed the limit, when no removable
material is left, or at the step limit; the report says which.

It is an evolutionary heuristic, not a gradient-based topology optimiser: it finds a good lighter shape, not a
provably best one. The result sits at the limit by design, so allow a margin in the limit you set. On the
starter case it removes about 65 % of the mass while holding 70 °C.

On the screen the flow keeps running, so the live hottest-point reading wanders a little around the settled
value; within 2 % of the rise above the inlet temperature it reads as _at the limit_.

## For agents

A case file in the repository is all an agent needs. Paths are confined to the agent's worktree.

- **Built-in Astra agent:** the `simulate_thermal` tool, with `path` and an optional `lighten` flag.
- **ACP agents (Claude Code, Codex, Gemini CLI, …):** an MCP server named `astra-thermal` with `simulate` and
  `lighten` tools is offered in each session. Nothing extra is installed: the runner's own executable serves it
  (`astrad thermal-mcp --root <worktree>`, and the same for the desktop app).
- **Anything else:** the `astra-thermal` command.

```bash
cargo run --release -p astra-thermal -- example > part.thermal.json
```

```bash
cargo run --release -p astra-thermal -- run part.thermal.json
```

```bash
cargo run --release -p astra-thermal -- lighten part.thermal.json
```

A run writes `part.result.json` beside the case. Lightening also writes `part.light.thermal.json`, the lightened
shape as a case that opens on the Thermal design screen (Case file → paste → Load) or runs again as it is. A run
takes seconds; lightening re-simulates at every step and takes from seconds to a few minutes.

## How it works

`crates/astra-thermal` has no dependencies beyond `serde`.

- **Flow:** lattice Boltzmann (D2Q9, two-relaxation-time collision, incompressible form). Solid cells are
  bounce-back walls. The inlet holds the flow rate, the outlet holds pressure, and a sponge zone before the outlet
  damps vortices leaving the duct. Lattice speed and viscosity are chosen from the case's Reynolds number; a
  Smagorinsky subgrid model switches on when the grid is too coarse.
- **Heat:** steady conjugate heat transfer by finite volumes over fluid and solid together (upwind convection,
  harmonic-mean conductivity at material faces), solved directly with a banded elimination.
- **Checks** (`crates/astra-thermal/tests/physics.rs`): the parabolic channel profile and its pressure gradient,
  volume conservation, exact one-dimensional conduction, and the energy balance of a heated duct.

`crates/astra-thermal-wasm` wraps the solver for the browser with a small hand-written interface (no generated
bindings), and `packages/thermal` (`@astra/thermal`) types it. The built module is committed at
`packages/thermal/src/generated/astra_thermal.wasm` (about 200 KB), so the web build needs no Rust toolchain. It is
fetched only when the Thermal design screen opens.

### Changing the solver

```bash
cargo test -p astra-thermal
```

```bash
pnpm thermal:wasm
```

```bash
pnpm --filter @astra/thermal test
```

`pnpm thermal:wasm` rebuilds the committed module (it needs the `wasm32-unknown-unknown` target, which
`rust-toolchain.toml` installs). `fixtures/thermal-conformance.json` holds results from the native solver, and both
the Rust and the TypeScript tests must reproduce them to nine significant figures: that is what keeps an
agent's result and the screen's result the same. After an intended change to the numerics, refresh the fixture
and rebuild the module together:

```bash
ASTRA_THERMAL_BLESS=1 cargo test -p astra-thermal --test conformance
```

The solver uses only basic floating-point arithmetic and square roots so that the two builds agree exactly; keep
it that way (no `hypot`, `powf` or trigonometry in the stepping code).
