//! The WebAssembly interface of `astra-thermal`, used by the Thermal design screen through `@astra/thermal`.
//!
//! One simulation lives in the module. JavaScript passes text in by writing into the input buffer
//! ([`input`]) and reads results from the output buffer ([`output_ptr`], [`output_len`]) and from the field
//! views ([`cells_ptr`], [`speed_ptr`], [`temperature_ptr`]), which [`refresh`] fills. Functions that can
//! fail return 1 for success and 0 for failure, with the reason as text in the output buffer.
//!
//! Build it with `pnpm thermal:wasm`, which also copies the module into `packages/thermal/src/generated`.

use std::cell::RefCell;

use astra_thermal::{Case, Cell, Lightener, Sim};

/// Bumped whenever an export changes meaning, so a stale module is refused instead of misread.
const ABI: u32 = 1;

#[derive(Default)]
struct State {
    sim: Option<Sim>,
    lightener: Option<Lightener>,
    input: Vec<u8>,
    output: Vec<u8>,
    cells: Vec<u8>,
    speed: Vec<f32>,
    temperature: Vec<f32>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| f(&mut s.borrow_mut()))
}

impl State {
    fn say(&mut self, text: &str) {
        self.output.clear();
        self.output.extend_from_slice(text.as_bytes());
    }

    fn outcome(&mut self, result: Result<(), String>) -> u32 {
        match result {
            Ok(()) => {
                self.output.clear();
                1
            }
            Err(e) => {
                self.say(&e);
                0
            }
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn abi() -> u32 {
    ABI
}

/// Make room for `len` bytes of input and return where to write them.
#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    with(|s| {
        s.input.clear();
        s.input.resize(len, 0);
        s.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const u8 {
    with(|s| s.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    with(|s| s.output.len())
}

/// Load the case file in the input buffer. A case on the same grid keeps the flow that is running.
#[unsafe(no_mangle)]
pub extern "C" fn load() -> u32 {
    with(|s| {
        let result = std::str::from_utf8(&s.input)
            .map_err(|_| "the case file is not UTF-8 text".to_string())
            .and_then(Case::from_json)
            .and_then(|case| match &mut s.sim {
                Some(sim) => sim.update(&case),
                None => Sim::new(&case).map(|sim| s.sim = Some(sim)),
            });
        if result.is_ok() {
            s.lightener = None;
        }
        s.outcome(result)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn nx() -> usize {
    with(|s| s.sim.as_ref().map_or(0, Sim::nx))
}

#[unsafe(no_mangle)]
pub extern "C" fn ny() -> usize {
    with(|s| s.sim.as_ref().map_or(0, Sim::ny))
}

/// Advance the flow `n` time steps.
#[unsafe(no_mangle)]
pub extern "C" fn step(n: usize) {
    with(|s| {
        if let Some(sim) = &mut s.sim {
            sim.step(n);
        }
    });
}

/// Solve for temperature on the current flow.
#[unsafe(no_mangle)]
pub extern "C" fn solve_heat() {
    with(|s| {
        if let Some(sim) = &mut s.sim {
            sim.solve_heat();
        }
    });
}

/// Set one cell: 0 fluid, 1 removable solid, 2 fixed solid, 3 heater. Returns 0 when refused (outside
/// the grid, or it would block the duct).
#[unsafe(no_mangle)]
pub extern "C" fn paint(i: usize, j: usize, kind: u32) -> u32 {
    with(|s| {
        let (Some(sim), Some(cell)) = (
            &mut s.sim,
            u8::try_from(kind).ok().and_then(Cell::from_code),
        ) else {
            return 0;
        };
        u32::from(sim.set_cell(i, j, cell))
    })
}

/// Copy the fields into the views: one entry per cell, top row first.
#[unsafe(no_mangle)]
pub extern "C" fn refresh() {
    with(|s| {
        let Some(sim) = &s.sim else { return };
        let n = sim.nx() * sim.ny();
        s.cells.clear();
        s.cells.extend(sim.cells().iter().map(|c| *c as u8));
        s.speed.clear();
        s.speed.extend((0..n).map(|c| sim.speed(c) as f32));
        s.temperature.clear();
        s.temperature
            .extend(sim.temperature().iter().map(|t| *t as f32));
    });
}

/// What each cell is (bytes).
#[unsafe(no_mangle)]
pub extern "C" fn cells_ptr() -> *const u8 {
    with(|s| s.cells.as_ptr())
}

/// Flow speed per cell, m/s (32-bit floats).
#[unsafe(no_mangle)]
pub extern "C" fn speed_ptr() -> *const f32 {
    with(|s| s.speed.as_ptr())
}

/// Temperature per cell, °C (32-bit floats).
#[unsafe(no_mangle)]
pub extern "C" fn temperature_ptr() -> *const f32 {
    with(|s| s.temperature.as_ptr())
}

/// Write the current results as JSON to the output buffer.
#[unsafe(no_mangle)]
pub extern "C" fn metrics() -> u32 {
    with(|s| {
        let Some(sim) = &s.sim else {
            return s.outcome(Err("no case is loaded".into()));
        };
        let text = serde_json::to_string(&sim.metrics()).unwrap_or_default();
        s.say(&text);
        1
    })
}

/// Write the case, with its current geometry, as JSON to the output buffer.
#[unsafe(no_mangle)]
pub extern "C" fn case_json() -> u32 {
    with(|s| {
        let Some(sim) = &s.sim else {
            return s.outcome(Err("no case is loaded".into()));
        };
        let text = sim.case().to_json();
        s.say(&text);
        1
    })
}

/// Begin lightening the loaded case.
#[unsafe(no_mangle)]
pub extern "C" fn lighten_start() -> u32 {
    with(|s| {
        let result = match &s.sim {
            None => Err("no case is loaded".into()),
            Some(sim) => Lightener::start(sim).map(|l| s.lightener = Some(l)),
        };
        s.outcome(result)
    })
}

/// Advance lightening by about `steps` flow time steps. Returns 1 when it has finished (or is not running).
#[unsafe(no_mangle)]
pub extern "C" fn lighten_tick(steps: usize) -> u32 {
    with(|s| match (&mut s.sim, &mut s.lightener) {
        (Some(sim), Some(lightener)) => u32::from(lightener.tick(sim, steps)),
        _ => 1,
    })
}

/// Write the lightening report as JSON to the output buffer (`null` before the starting design is checked).
#[unsafe(no_mangle)]
pub extern "C" fn lighten_report() -> u32 {
    with(|s| {
        let text = match s.lightener.as_ref().and_then(Lightener::report) {
            Some(report) => serde_json::to_string(&report).unwrap_or_default(),
            None => "null".into(),
        };
        s.say(&text);
        1
    })
}

/// Stop lightening where it is. The part keeps the shape it has reached.
#[unsafe(no_mangle)]
pub extern "C" fn lighten_stop() {
    with(|s| s.lightener = None);
}
