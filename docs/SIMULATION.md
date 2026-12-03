# Simulations

An Astra mission can answer a question with a simulation instead of (or next to) code: an agent writes a model,
runs it on the runner node, and commits the model with its time series. The result then shows the run as a chart
on Review, on every platform.

The design is deliberately small:

- **One file convention, no protocol change.** A run is a file named `<name>.sim.csv` in the mission's branch: a
  `time` column, then one column per series. It travels in the result's diff like any other file, and clients
  chart every `*.sim.csv` they find there (`packages/client/src/simulation.ts`). Whatever wrote the file, it is
  charted.
- **One engine, no install.** `crates/astra-biosim` simulates reaction networks in pure Rust. It is built into
  runner nodes, so a simulation needs no Python, no solver and no network.
- **Any agent can run it.** The built-in Astra agent has a `simulate` tool. Every other agent (Claude Code,
  Codex, Gemini CLI, a custom command) runs `astrad simulate <model>` from its shell, under the usual command
  approval policy.

## Using it

1. On **Connect agents**, under _Agent types_, choose **+ Simulation scientist**, pick the agent it runs on, and
   save. Its instructions teach that agent the model format and how to run it.
2. Start a mission with that agent type on the team and a goal such as _"Model how fast the outbreak peaks if
   recovery takes ten days, and what halving contact does."_
3. Open **Review**. Each run is drawn above the result's diff; move the pointer (or focus the plot and use the
   arrow keys) to read the amounts at a time. _Review code_ shows the rows themselves and takes line comments.
4. Race two agents on the same question to compare their models side by side, then merge the one you trust.

## The model file

`<name>.sim.json`, anywhere in the repository:

```json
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
```

| field        | meaning                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `species`    | Initial amounts: concentrations, or molecule counts. Their order is the order of the output columns. Names are identifiers (letters, digits, `_`).           |
| `reactions`  | Each has `rate` and `reactants` and/or `products`, which map a species to its stoichiometry (1 to 8). No reactants is production; no products is decay.      |
| `rate`       | The mass-action constant: the reaction runs at `rate × Π reactantˢ`.                                                                                         |
| `regulators` | Optional, per reaction: `[{ "species", "effect": "activates" \| "represses", "k", "n" }]`. Multiplies the rate by a Hill term, `xⁿ/(kⁿ+xⁿ)` or `kⁿ/(kⁿ+xⁿ)`. |
| `method`     | `ode` (default): the rate equations, by adaptive Runge–Kutta (Cash–Karp 4/5). `ssa`: Gillespie's direct method on whole molecule counts.                     |
| `seed`       | `ssa` only, default 1. The same model and seed give the same run on every machine.                                                                           |
| `duration`   | Simulated time, from zero, in the time unit of the rates.                                                                                                    |
| `points`     | Evenly spaced samples written, counting time zero. Default 201, at most 2001.                                                                                |
| `name`       | Optional, for the summary.                                                                                                                                   |

Unknown fields are refused, so a typo is reported instead of ignored. `fixtures/sim/` has the SIR model above
with its expected series, and a repressilator (three genes that repress each other in a ring) that uses Hill terms.

```bash
astrad simulate fixtures/sim/repressilator.sim.json --out /tmp/repressilator.sim.csv
```

prints where each species ends, its range and when it peaks, and writes the CSV (beside the model unless `--out`
says otherwise).

## Limits

- At most 64 species and 256 reactions per model, and a 256 KB model file.
- A run stops with an error after 2,000,000 integration steps or reaction events (fewer for models with more than
  50 reactions), so it takes seconds at most and never holds a runner node. The integrator is explicit: a stiff
  model (rates many orders of magnitude apart over a long duration) hits this limit. Shorten `duration` or
  rescale the rates.
- Kinetics are mass action with Hill regulation. There are no compartments, events or arbitrary rate
  expressions; this is not an SBML engine.
- The chart draws up to six series (told apart by line style, not hue) and thins files longer than 2001 rows.
  It needs the whole table in the diff: a file that changed only far below its header is shown as a plain diff.

## Other engines

Heavier work (molecular dynamics, an SBML solver, an agent-based model) runs the way any command does: the agent
calls the tool from its shell on the runner node, which must have it installed. To get the chart, have the agent
write the quantities worth reading (energy, RMSD, a population) as `<name>.sim.csv` with a `time` first column
and about 2000 rows or fewer, and commit it. Large raw outputs (trajectories) belong outside the repository.
