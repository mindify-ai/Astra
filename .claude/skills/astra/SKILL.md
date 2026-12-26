---

name: astra
description: How to work in the Astra monorepo (Mindify AI's multi-agent development environment) — the React UI, design system, sync client, Rust core, Tauri shell and GCP Terraform. Use for any change in this repository: building or editing screens, changing the protocol or reducer, adding agent adapters or relay endpoints, touching tokens or styling, Tauri/mobile work, deployment, or deciding which tests to run before committing.
---

# Working on Astra

Astra lets people run coding agents from any vendor (Claude Code, Codex, Gemini CLI, LangGraph, custom
commands) on one repository, organise them on a _mission_ (solo, pipeline, swarm, race or review loop, chosen
by a typed decision), steer and approve them with teammates, and
merge the result. Desktop, web, iOS and Android all run **one React UI**. **Runner nodes** (the desktop app, or
`astrad`) execute agents and keep keys; the **relay** (`astra-server`) syncs ops and meters Astra credit (the
Claude gateway the built-in Astra agent can run on), and never runs agents. Everything is local-first: clients
reduce an op log into state, and sync it when they're connected.

Read before non-trivial work: `docs/ARCHITECTURE.md` (system), `docs/PROTOCOL.md` (the contract), and
`reference/design-system.md` (UI rules).

## Map

| Path                                            | What                                                                                                          | Notes                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `packages/tokens`                               | `tokens.json` → `src/generated/{theme.css,tokens.ts}`                                                         | Never edit generated files; run `pnpm tokens`                     |
| `packages/ui`                                   | Design-system primitives (`@astra/ui`)                                                                        | Presentational only: no client or router imports                  |
| `packages/client`                               | Protocol types, HLC/ULID, LWW reducer, `MockClient`/`TauriClient`/`RemoteClient`, actions, auth               | `src/generated/protocol.ts` comes from Rust                       |
| `packages/app`                                  | Routes (`src/router.tsx`), screens, phone screens, context                                                    | Talks only to `AstraClient`, never to a transport                 |
| `apps/web`                                      | SaaS entry, service worker, `scripts/screenshots.mjs`                                                         | Demo workspace when `VITE_ASTRA_RELAY_URL` is unset               |
| `apps/desktop`                                  | Tauri 2 app (desktop + iOS + Android); `src-tauri` embeds `astra-node`                                        | `src-tauri` is **outside** the Cargo workspace (needs webkit2gtk) |
| `apps/ios` · `apps/android`                     | Native phone apps (preview): SwiftUI and Compose; threads, approvals, results, merge, new mission             | Xcode or the Android SDK; CI builds both and drives them          |
| `crates/astra-mobile` · `astra-client-core`     | UniFFI facade for the native apps; the rules behind what a client shows                                       | Mirrors `packages/app`: `{missions,thread}-conformance.json`      |
| `crates/astra-protocol`                         | Rust protocol, reducer, HLC; `export-ts` bin                                                                  | Mirrors `packages/client/src/types.ts`                            |
| `crates/astra-store` · `astra-sync`             | SQLite op log; sync client/hub                                                                                |                                                                   |
| `crates/astra-runtime` · `astra-llm`            | Agent adapters, worktrees, orchestration, policies; model providers                                           |                                                                   |
| `crates/astra-remote` · `astra-gpu`             | SSH hosts and GitHub Codespaces (`gh`) as runner nodes; cloud GPUs to rent (Lambda, Glows.AI)                 | Desktop only; a rented GPU or a codespace becomes an SSH host     |
| `crates/astra-issues`                           | GitHub, Linear, Jira and Asana issues for Mission Control (`host.issues`)                                     | Desktop only; keys in the keychain, writes only on a press        |
| `crates/astra-biosim`                           | Reaction-network simulator: the `simulate` tool, `astrad simulate`                                            | Writes `*.sim.csv`, which clients chart: `docs/SIMULATION.md`     |
| `crates/astra-latex`                            | TeX engine discovery and compile for the code editor (`host.latex`)                                           | Desktop only; shell escape off, builds outside the repository     |
| `crates/astra-kernel`                           | Jupyter kernels for notebooks in the code editor (`host.kernel`): discovery, one session each                 | Desktop only; listing runs nothing from the repository            |
| `crates/astra-node` · `astrad` · `astra-server` | Embeddable node; headless runner/LAN host; Axum relay                                                         | Astra credit and its Claude gateway: `astra-server/src/llm.rs`    |
| `crates/astra-thermal` · `astra-thermal-wasm`   | Fluid and heat solver with lightening: `astra-thermal` command, MCP server, browser build                     | See `docs/THERMAL.md`; native and wasm must agree                 |
| `packages/thermal`                              | `@astra/thermal`: the solver as WebAssembly for the Thermal design screen                                     | `src/generated/astra_thermal.wasm`: `pnpm thermal:wasm`           |
| `infra/gcp`                                     | Terraform: Cloud Run relay, Cloud SQL, CDN web, WIF deploys                                                   | Has offline `terraform test`                                      |
| `fixtures/`                                     | `seed.json` (demo workspace), `ops-conformance.json`, `decision-conformance.json`, `thermal-conformance.json` | Shared by the Rust and TS tests                                   |

## Commands

```bash
pnpm install                      # once
pnpm dev                          # web on :5173, demo workspace
pnpm typecheck && pnpm test       # all TS packages (turbo)
pnpm lint                         # biome (format + lint); `pnpm format` / `npx biome check --write .` fixes
pnpm tokens                       # regenerate token CSS/TS after editing tokens.json
cargo fmt --all && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
cargo run -p astra-protocol --bin export-ts   # after changing Rust protocol types
pnpm skills:import                # after editing packages/client/skill-kits.json: re-import the skill kits (`--check` verifies)
pnpm thermal:wasm                 # after changing crates/astra-thermal: rebuild the committed wasm solver
# Rust is pinned in rust-toolchain.toml; bump it together with RUST_TOOLCHAIN in .github/workflows/{ci,release}.yml
pnpm e2e                          # whole stack, no mocks: browser → relay → astrad → git worktrees → merge
pnpm --filter @astra/desktop app:dev          # desktop app (needs the platform webview)
```

Screenshots: build and preview the web app, then run `node apps/web/scripts/screenshots.mjs <outDir>`. It
captures every route at 1440×960 (`?platform=mac`) and the phone screens at 390×844 (`?platform=ios|android`).
`?instant` makes the mock node respond with no delay. Use this to check UI changes against the design.

Terraform (in `infra/gcp`): `terraform fmt -check -recursive && terraform init -backend=false && terraform validate && terraform test`.

Deploys are continuous: a push to `main` that touches the relay, the web app or their dependencies runs
`.github/workflows/deploy.yml`, which builds the relay image (with the web app inside) and rolls it out to Cloud Run.
A change is live only once that run is green, so check it before telling anyone to look at production
(`docs/DEPLOY-GCP.md`, step 6).

## Rules that are easy to break

1. **The protocol has two implementations.** A change to entities, ops, commands or reducer rules touches
   _all_ of these, in the same change:
   - `docs/PROTOCOL.md`;
   - `crates/astra-protocol`, then regenerate `packages/client/src/generated/protocol.ts`;
   - `packages/client/src/types.ts` and `reducer.ts`;
   - a case in `fixtures/ops-conformance.json`, which both test suites run.
     JSON is camelCase, enums are camelCase strings, optional values are explicit `null` (never omitted), and
     tagged unions use `type` (entities use `kind`).
2. **Who writes what** (`docs/PROTOCOL.md`):
   - The _client_ writes human messages and puts the mission, its agents and memberships.
   - The _runner node_ writes everything that results from a `command`: approval state, statuses, results,
     merges, agent messages.
   - `MockClient` (`packages/client/src/mock.ts`) simulates the node and must follow the same rules. The
     authorization rules live once in `packages/client/src/policy.ts` (`mayDecide`, `maySteer`). They mirror
     `crates/astra-runtime/src/policy.rs`, and the UI uses them through `select.ts`. Change all of these together.
   - The relay rejects ops whose `actor` isn't the signed-in person, or the connection's own node for non-command
     ops. Never stamp ops with another person's id.
3. **The UI goes through actions, not raw ops.** Use `packages/client/src/actions.ts` (`createMission`,
   `approve`, `sendMessage`, `merge`, …). Add an action there rather than calling `client.submit` with
   hand-built ops from a screen.
4. **State must be snapshot-stable.** Read state with `useAstraState()` and derive values with plain functions
   in `packages/app/src/select.ts`. Never pass a selector that builds new arrays to `useSyncExternalStore`; that
   causes an infinite render loop. The reducer copies only the collections it touches; keep it that way.
5. **Design fidelity.** Use only `@astra/ui` primitives and token classes; see `reference/design-system.md`.
   - No raw hex colours, no rounded corners except `rounded-sm`/`rounded-full`, no shadows except overlays.
   - Status is always a dot and a word.
   - Labels and buttons use the uppercase capitals voice; body copy is sentence case.
6. **Every screen has a desktop and a phone form.**
   - Register routes in `src/router.tsx`, using `<Adaptive desktop mobile/>` when a phone layout exists.
   - The desktop has one way around: `shell/Sidebar.tsx`, drawn once by `shell/Frame.tsx` around every route. It
     folds to a rail of icons (⌘\ / Ctrl+\, narrow windows, the code editor). Never add navigation to a screen.
   - Desktop screens use `Page` + `AppHeader` (`title`, `lead`, `people`, `actions`). `Page` owns the scroller
     (`#astra-screen`); a screen that fills the window passes `fill`. Mission screens use `MissionHeader`, whose
     tabs (Thread, Map, Results, Summary) are the only way between a mission's views.
   - Phone screens use `MobileFrame` with `BrandBar` and `MobileTabs` at the top level, and `BackBar` or
     `MobileMissionBar` with `pushed` one level down. Extra detail goes in a `MobileSheet`.
   - What waits on the person (`needsYou.ts`) can be answered where it is shown: Home, the board, the thread's dock.
   - iOS and Android differ on purpose: back affordance, title alignment, approve/deny order, segmented
     control vs. tabs, tab-bar style. Follow the existing components.
7. **Platform chrome.** macOS draws red, amber and green window controls on the left (`window-*` tokens) and uses the system menu bar.
   Windows and Linux draw their controls on the right of the header. The account menu at the foot of the sidebar
   holds Settings, features, repositories and signing out on every platform. Window actions and native capabilities
   (`pickFolder`, `copy`, `signOut`) arrive through `AstraProvider` props (`windowActions`, `host`). Check
   `useHost()` for the capability; never import Tauri APIs in `packages/app`.
8. **Offline is a feature.**
   - Fonts are self-hosted (no CDN links).
   - New network calls belong in `packages/client`, with failure handled.
   - The UI shows `OFFLINE` from `useConnectivity()`.
9. **Keys never leave runner nodes.** Never send secrets to the relay or the web app. The relay holds only
   Astra's own provider keys, never a person's: the Anthropic key for the credit gateway
   (`crates/astra-server/src/llm.rs`) and the Viorant run key for Astra Agent on Astra Cloud
   (`crates/astra-server/src/agent.rs`, whose address is fixed there and never in an entity or a client), and the
   TypeSafe key for topology decisions (`crates/astra-server/src/decide.rs`, which writes the question itself
   and sends it to one fixed address). The relay never stores provider OAuth tokens: it uses them once to read the profile, and the
   browser only ever holds Astra's JWT.
   The one stored provider token is the desktop app's own GitHub sign-in (`apps/desktop/src-tauri/src/github.rs`),
   kept in the OS keychain only, to list and clone repositories and for GitHub Issues. Issue trackers' keys
   (`src/issues.rs`) are kept there too. Never ship an OAuth client secret in an app.
   Agent entities are ops any workspace member can write, so a runner never sends a secret to an address taken
   from one without an allowlist (see `check_endpoint` in `adapters/viorant.rs`), and never follows redirects
   with it. An MCP server's secret is bound to its command or URL instead: it is stored under a name that
   contains the transport's fingerprint (`mcp.rs`, `mcp.ts`, `fixtures/mcp-conformance.json`), so an edit by
   anyone orphans it. Keep the two fingerprint implementations identical.
10. **Relay limits.** Fan-out is in-process, and so are the credit gateway's in-flight reservations, so
    `relay_max_instances` stays at 1 until NATS lands. The relay
    must keep the runtime contract the Terraform expects:
    - `PORT`, `DATABASE_URL`, `ASTRA_JWT_SECRET`, `ASTRA_ALLOWED_ORIGINS`, `ASTRA_LOG_FORMAT=json`;
    - `/healthz` and `/readyz`;
    - a WebSocket ping every 25 s, and a graceful `SIGTERM`;
    - never `ASTRA_DEV_AUTH` (the binary refuses it with `DATABASE_URL` or `K_SERVICE`, and `terraform test`
      asserts Terraform doesn't set it).
11. **Never put model identifiers in commits, PR text or code comments.** A config default in code is fine.

## Recipes

**New screen.**

1. Build it in `packages/app/src/screens/X.tsx` from `@astra/ui` primitives.
2. Add the route in `router.tsx`, plus a phone variant in `mobile/` if needed.
3. Add a test in `packages/app/test/` that mounts `<AstraApp client={new MockClient({ seed: demoSeed, latency: 0 })}
platform=… history={{ memory: '/path' }} />`.
4. Screenshot it.

**Built-in skills and MCP presets (Skills & MCP, `/skills`).** A skill kit is an entry in
`packages/client/skill-kits.json`, pinned to a commit: read the skills at that commit first, then `pnpm skills:import`
(needs network) writes `src/generated/skillKits.ts`. A skill over 8,000 bytes fails the import; leave sections out
with `omit`. Never import `@astra/client/skillKits` from the main bundle. An MCP preset goes in `mcpCatalog.ts` after
checking the publisher's own documentation, and never holds a secret. A new `knownPublishers` namespace must be one
the MCP Registry verified as theirs. Registry results only ever prefill the form.

**New command.**

1. Add it to the protocol (rule 1).
2. Handle it in `MockClient` and in the `astra-runtime` orchestrator. Effects are ops plus a `commandResult`,
   and it runs exactly once (deduplicated by op id).
3. Add an action in `actions.ts`, and tests on both sides.

**Topologies and the decision.** A mission's topology is the `Topology` enum; `mission.decision` says who chose
it. The rules scorer and the team builder exist twice, in `crates/astra-protocol/src/decision.rs` and
`packages/client/src/decision.ts`, with integer weights and whole-percent odds so they cannot drift: change both
and `fixtures/decision-conformance.json` together. Engines are in the orchestrator (`run_split`, `run_race`,
`run_loop`, `run_swarm`) and mirrored in `MockClient`; `crates/astra-runtime/tests/topology.rs` and
`packages/client/test/decision.test.ts` cover them. A new topology also needs a layout and its hand-offs in
`packages/app/src/screens/mapLayout.ts`, a glyph in `shared/topology.tsx`, and a line in PROTOCOL.md.

**Native phone apps.** The apps draw; `crates/astra-mobile` signs in, syncs and answers with views shaped like
screens, and never hands `State` or ops over. A rule about what to show goes in `crates/astra-client-core`, with a
case in the shared fixture that the React app runs too; the words stay in each app's `Words` file. What the person
does (send, approve, merge, start) is built in `crates/astra-mobile/src/actions.rs`, mirroring `actions.ts`; the
apps never build ops. The two apps have the same screens and the same accessibility names, which the UI tests use. Colours and type
come from the generated `Tokens.swift` / `Tokens.kt` (`pnpm tokens`). Errors and new types are part of the
bindings, so change `Words.swift` and `Words.kt` together. Test the crate against a real relay
(`crates/astra-mobile/tests`), and the apps with `LiveMissionsTest(s)`.

**New agent adapter.** Implement the runtime's adapter trait in `crates/astra-runtime/src/adapters/`. Map
permission requests to approvals, confine file and terminal access to the worktree, and emit log lines as
`{verb, target}`. Then add a seed or connect row (an `agent` entity with `category` and `transport`) so it shows
on the Connect screen.

**New plugin, or a change to the format.** The file format and its checks are in `packages/client/src/plugins.ts`,
described in `docs/PLUGINS.md`. A plugin that comes with Astra is a file in `packages/client/src/plugins/`, listed in
`pluginCatalog`; raise its `version` when you change it, or nobody is offered the update. Plugins are stored as
ordinary skills, agent types and MCP servers: don't add an entity kind for them, since older apps can't sync past one.

**New hardware preview (CAD/EDA).** Previews live in `packages/app/src/preview/`: map the extension in
`formats.ts`, write a pure parser (text in, plain data out, throws a readable error), a view built on
`PreviewFrame`, and a case in `Preview.tsx`. Draw with token classes (`stroke-warning`, `fill-chart-3`), never
hex; a WebGL view reads tokens with `getComputedStyle`. Heavy libraries go behind `lazy()` like `MeshViewer`.
A netlist format only needs a reader that returns a `Design` (`design.ts`); `NetlistView` draws it.
Simulators (`physics.ts`, `spice.ts`) stay free of React and the DOM so tests can step them. Add a sample to
`samples.ts` and tests to `packages/app/test/preview.test.tsx`. A preview that edits its file (VCF/MAF in
`variants.ts` + `VariantView.tsx`) takes `Preview`'s `onChange` and rewrites only the lines it changes.

**New document format (office, PDF, e-book, mail).** Binary documents live in `packages/app/src/preview/docs/`:
map the extension in `documentKind()` (`formats.ts`), write a pure opener (bytes in, plain model out, throws
`DocumentError` with a readable message) and, if the format is editable, a saver that patches the original
package and leaves every part it did not change byte-for-byte. Dispatch both in `document.ts`, which also sniffs
the content. The view is controlled (`ViewProps`: `model`, `onChange(next, burst?)`); the editor owns the model,
dirty state and undo, so a view never keeps its own copy. Markup from a file goes through `html.ts` and
`Rich.tsx`, never `dangerouslySetInnerHTML`, and nothing in a file is fetched or run. Heavy code (pdf.js) stays
behind `lazy()` or a dynamic import, with its assets bundled, not on a CDN. Add a sample to `docs/samples/` and
tests to `packages/app/test/documents.test.tsx`, including a save that is opened again.

**Markdown and LaTeX preview.** The live page beside the source lives in `packages/app/src/preview/prose/`:
`latex.ts` (pure parser: text in, `TexDoc` out) with `LatexDocument.tsx` and `exportHtml.ts` drawing the same
model, and the Markdown pipeline in `MarkdownDocument.tsx` / `markdownHtml.ts`. A new LaTeX command or
environment goes in the parser with a case in `packages/app/test/prose.test.tsx`; anything a view shows the
HTML export must show too. Math goes through `math.tsx` (KaTeX with `trust` off), pictures are `data:` URLs
from `usePictures`, and nothing from a file is fetched or injected as markup. Compiling goes through
`host.latex` (`crates/astra-latex`): keep shell escape off and writes outside the repository.

**Jupyter notebooks.** `.ipynb` lives in `packages/app/src/preview/notebook/`: `notebook.ts` reads and writes
the file (cells not edited are written back as their own text, edited ones get only their changed values
rewritten), `NotebookView.tsx` draws and edits it with Jupyter's keys, and outputs never run (HTML goes
through `docs/html.ts`). Keep `writeNotebook(openNotebook(text)).text === text`, and add cases to
`packages/app/test/notebook.test.tsx`.
Cells run through `host.kernel` (`crates/astra-kernel`, whose `driver.py` starts the kernel with
`jupyter_client`): `kernel.ts` holds one kernel per open notebook outside the view, and `execution.ts` turns
the kernel's messages into the outputs nbformat stores, written the way Jupyter writes them. Listing kernels
must never run anything from the repository, and a kernel starts only from that list. Tests with a fake host
are in `packages/app/test/notebookKernel.test.tsx`; the crate's own run a real kernel when the machine has one.

**New issue tracker.** Add it to `Tracker` in `crates/astra-issues` with a module like `linear.rs`: a fixed HTTPS
address, ids checked by `valid_id` before they reach one, and tests against a mock server in the shapes the live API
answers. Then add its keychain entry in `apps/desktop/src-tauri/src/issues.rs`, its addresses to
`capabilities/default.json`, and in `packages/client/src/issues.ts` its `trackerInfo` and `issueRef`. An issue's text
is other people's: it reaches a goal only through `goalFromIssue`.

**New relay endpoint.** Document it in `docs/PROTOCOL.md`. Implement it in `crates/astra-server` with a test
against the in-memory backend. If the web app calls it, add the client in `packages/client` behind an interface
that has a mock.

**Cloud sandbox (the composer's Runs on).** The relay starts an `astrad` as one Cloud Run job execution per person
(`crates/astra-server/src/sandbox.rs`, `infra/gcp/sandbox.tf`, `crates/astrad/Dockerfile`); the client side is
`packages/client/src/sandbox.ts` and `packages/app/src/shared/runsOn.tsx`. It is an ordinary runner node: add no
entity, op or command for it, and give it no key of anyone's. PROTOCOL.md, "Cloud sandbox".

**Infra change.** Edit `infra/gcp/*.tf`. Add or adjust an assertion in `tests/plan.tftest.hcl`, and run the
Terraform checks.

## Before committing

Run `pnpm lint && pnpm typecheck && pnpm test` for TS changes, and the cargo trio for Rust. Run `pnpm e2e` for
changes that touch sync, the relay, the runtime or the hosted web flow. For UI changes, take
screenshots and look at them. Commit on the working branch with a descriptive message. Don't edit
`src/generated/**` by hand.
