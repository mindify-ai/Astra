# Astra

**Every agent. One workspace.** A multi-agent development environment by [Mindify AI](https://astra.mindifyai.dev/).

[![CI](https://github.com/mindify-ai/Astra/actions/workflows/ci.yml/badge.svg)](https://github.com/mindify-ai/Astra/actions/workflows/ci.yml)
[![Security](https://github.com/mindify-ai/Astra/actions/workflows/security.yml/badge.svg)](https://github.com/mindify-ai/Astra/actions/workflows/security.yml)
[![Release](https://img.shields.io/github/v/release/mindify-ai/Astra?include_prereleases&label=release)](https://github.com/mindify-ai/Astra/releases/latest)
[![License: PolyForm Noncommercial](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)](LICENSE)

Connect coding agents from any vendor or harness (Claude Code, Codex, Gemini CLI, LangGraph, Astra Agent on Astra
Cloud, or your own command) to a repository. Give them one goal: Astra decides how to organise them
(solo, pipeline, swarm, race or review loop) and picks the team. Steer them with your team, approve what they run,
and merge the result.

![A mission in Astra: Claude Code plans, Codex builds, LangGraph tests and Gemini CLI reviews, while a teammate steers and a command waits for approval](docs/images/astra-mission.png)

## Why Astra

- **Any agent, side by side.** Run agents from different vendors on the same mission, race them on one task, and
  merge the best result. Each agent works in its own git worktree.
- **You stay in control.** Agents ask before they run commands; you or a teammate approve or deny, from the
  desktop or your phone.
- **Mission Control.** Every mission in three live views, and a commander (the built-in Astra Agent) you can ask how
  the work is going. Start missions from your open issues in GitHub, Linear, Jira and Asana, and tell the issue how
  it went.
- **Your keys stay on your machine.** Agents run on _runner nodes_ (the desktop app, or `astrad` on your server).
  The sync relay passes ops between devices; it never sees your API keys and never runs agents. The one provider
  key it holds is Astra's own, which pays for Astra credit.
- **A built-in agent.** Astra Agent, the default, works in your worktree on your own Anthropic or OpenAI key, or
  on your Astra credit with nothing to set up. On Claude, Jev routes each step to the right model and decides
  when to compact the context.
- **Local first.** Works offline with local models (Ollama, LM Studio, llama.cpp), and syncs when connected.
- **Every platform, one UI.** Desktop (macOS, Windows, Linux), web, iOS and Android.

Beyond code:

- **Simulations.** Agents can model a question as a reaction network (biochemistry, gene circuits, epidemics), run
  it on the runner node with nothing to install, and show the run as a chart on Review. See
  [docs/SIMULATION.md](docs/SIMULATION.md).
- **Robotics and GPUs.** Read a robot description (URDF, MJCF), pose it, open it in a simulator, and start
  simulation and training missions; rent a GPU from Lambda or Glows.AI and attach it as a runner node.
- **Notes.** Pages of blocks for ideas, plans and specs, kept by the workspace rather than by one repository:
  type `/` for headings, to-dos, tables, code, callouts, pictures, and embedded web pages, YouTube videos and PDFs.
  They work offline, sync block by block, export to Markdown, HTML and PDF, and can be shared by link with view,
  comment or edit access. Part of Astra Member.
- **Thermal design.** A small fluid and heat solver for lightweight parts, for people (a screen) and for agents
  (a tool). See [docs/THERMAL.md](docs/THERMAL.md).
- **Computer use.** Link a runner node to a desktop that runs an NVIDIA NOCA computer controller, and Astra Agent
  can see it and operate it: screenshots, mouse and keyboard, with your approval. See
  [docs/COMPUTER-USE.md](docs/COMPUTER-USE.md).

## Install

**macOS.** The one-line installer downloads the latest release and opens without a Gatekeeper prompt:

```bash
curl -fsSL https://astra.mindifyai.dev/install.sh | sh
```

Or download the `.dmg` from [the latest release](https://github.com/mindify-ai/Astra/releases/latest). If macOS
says the app is damaged, see [Troubleshooting](#troubleshooting).

**Other platforms.** Windows, Linux and Android builds come from the same
[release workflow](.github/workflows/release.yml), which attaches them to each tagged release; if the latest
release doesn't have them yet, build from source
([Development](#development)). iOS needs Xcode (see [Phones](#phones)).

**Web.** Open the hosted app at [goastra.cloud.run](https://goastra.cloud.run), or host the relay and web app
yourself ([Self-hosting](#self-hosting)). The code editor works there too: _Code_, _Open folder_. Chrome and Edge
save into the folder on your computer; Safari and Firefox open a copy, and saving downloads the file.

New here? [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md) is a step-by-step tour from first launch to your first
merge (the app has the same guide built in). In short: _Get started_ (a new account starts with 7 days of Sync, free, no card), _Open a folder_ or
_Clone from GitHub_, then type what you want done on Home and press Enter: on the trial Astra Agent is connected for
you. Signing in is optional; without an account, pick an agent you already use on _Connect agents_ (Claude Code,
Codex, …).

## How it works

```
  Desktop · web · phone  ──  one React UI, local op log, works offline
            │
            │  ops (WebSocket), end-to-end encrypted for remote access
            ▼
  astra-server (relay)   ──  identity, sync and Astra credit: none of your keys, no agents
            │
            ▼
  Runner node            ──  desktop app or astrad: agents, git worktrees, keychain
```

Every client reduces an append-only op log into state and syncs it when connected. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and [docs/PROTOCOL.md](docs/PROTOCOL.md) for the sync
contract.

## Development

Requirements: Node 22+, pnpm 10, Rust 1.88+. The desktop shell also needs the platform webview: on Linux,
`libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`.

```bash
pnpm install
```

The web app runs on an in-browser demo workspace when no relay is configured:

```bash
pnpm dev
```

To run the desktop app (a local runner node with SQLite, agents and git):

```bash
pnpm --filter @astra/desktop app:dev
```

To run the tests:

```bash
pnpm test && cargo test --workspace
```

Append `?platform=mac|windows|linux|ios|android` to a web URL to preview another platform's chrome.

### Full stack locally

This runs the relay, a runner node and the hosted web app. Agents run on your machine, in git worktrees.

```bash
cargo build -p astra-server -p astrad
```

```bash
ASTRA_DEV_AUTH=1 PORT=8787 ASTRA_ALLOWED_ORIGINS=http://127.0.0.1:5173 ./target/debug/astra-server
```

`ASTRA_DEV_AUTH=1` lets anyone sign in under any name, so it is for local use only: the relay refuses to start with
it when `DATABASE_URL` is set or when running on Cloud Run.

Get a session, then start a runner signed in as that person:

```bash
curl -s -X POST localhost:8787/v1/auth/dev-token -H 'content-type: application/json' -d '{"name":"Ada"}'
```

```bash
ASTRA_TOKEN=<token> ./target/debug/astrad run --workspace ws-dev --me p-dev-ada --node-id n-desk --relay-url http://127.0.0.1:8787
```

The runner announces itself to the workspace (as `--name`, else its host name). On _Connect agents_, pick it under
_Runs on_ to run an agent there. Start `astrad` the same way on a server to attach agents that run on that box.

```bash
VITE_ASTRA_RELAY_URL=http://127.0.0.1:8787 VITE_ASTRA_DEV_AUTH=1 pnpm dev
```

`pnpm e2e` automates all of this. It signs in, adds a repository and agents, races two builders, merges the
reviewer's pick, and checks the git result.

### Browser mode: open a computer from another one

Remote access also works from the web app, so any browser can open the workspace on one of your computers,
local-only workspaces included. On the computer, turn on _Settings, Remote access_ in the desktop app and choose
_Pair a device_. In the web app, signed in to the same account, open _Settings, Your computers_, pick the
computer and type the pairing key. The tab then shows that computer's missions, threads and approvals (_ON
<computer>_ in the header); agents keep running there, and its files, terminal and keys stay there. The relay
only passes encrypted traffic between the two.

A headless machine offers itself the same way. Its workspace stays on that machine:

```bash
ASTRA_TOKEN=<token> ./target/debug/astrad run --workspace ws-box --me p-me --node-id n-box --name "Build box" --remote-access http://127.0.0.1:8787
./target/debug/astrad pair --remote   # prints a pairing key, valid once for ten minutes
```

`pnpm e2e` covers this too: a browser pairs with `astrad` through the relay, starts a mission there and merges it.

### Phones

The Tauri project generates native iOS and Android projects (needs Xcode or the Android SDK/NDK):

```bash
pnpm --filter @astra/desktop ios:init
```

```bash
pnpm --filter @astra/desktop android:init
```

**Native apps (preview).** `apps/ios` (SwiftUI) and `apps/android` (Jetpack Compose) are fully native apps over the
same Rust core. Sign in with the account you use on your computer. Mission Control opens with your latest
Commander chat. Ask about progress or blockers, or open the sidebar and choose **Needs you** to review pending
decisions. Open a mission to message its agents, approve requests, inspect changes or merge a result. Choose
**New mission** to start work on a connected computer. Keep Astra open and online there for replies.
Tools under **Open in browser** use the web app on your sync server and may require a separate sign-in.
The native apps install beside the Tauri app as `ai.mindify.astra.preview`.

```bash
apps/ios/build-core.sh && open apps/ios/Astra.xcodeproj    # Xcode 26 or later
```

```bash
cd apps/android && ./gradlew installDebug                  # Android SDK, NDK 28.2
```

**On your own iPhone.** Three ways, the first needs nothing but a Mac:

- _Xcode, with any Apple ID._ Run the line above, plug the iPhone in, and in Xcode pick the **Astra** target →
  _Signing & Capabilities_ → your team (add your Apple ID under Xcode → Settings → Accounts). If Xcode says the bundle
  identifier is taken, change it to one of your own. Choose the iPhone as the destination and press Run; the first
  time, allow Developer Mode on the phone and trust yourself under Settings → General → VPN & Device Management. A
  free Apple ID signs the app for seven days, a paid membership for a year.
- _TestFlight._ With an Apple Developer Program membership, run the **iPhone app (TestFlight)** workflow
  (`.github/workflows/testflight.yml`, whose first lines name the four secrets it needs). It signs the app and
  uploads it; install it from the TestFlight app.
- _An unsigned build._ Every CI run keeps `astra-native-ios-unsigned` (an `.ipa`), for a tool that signs with your
  Apple ID.

To try them without an account, run a relay and a stand-in for your computer. In a debug build choose _Use another
server_, type the relay's address (from the Android emulator, `http://10.0.2.2:8787`; from a phone, your
computer's address on the same network) and sign in as a developer with the same name:

```bash
ASTRA_DEV_AUTH=1 PORT=8787 cargo run -p astra-server
cargo run -p astra-mobile --example demo_computer -- http://127.0.0.1:8787 Lin
```

### CI and releases

Release builds for every platform run in `.github/workflows/release.yml`. Desktop apps from 0.6.0 on update
themselves from the newest published release, and the web app reloads onto a new deploy; see
[docs/UPDATES.md](docs/UPDATES.md) for how, and for the update key releases are signed with. Every pull request runs
`.github/workflows/ci.yml` (lint, types, tests, Terraform, end to end) and `.github/workflows/security.yml`
(cargo audit, pnpm audit, TruffleHog, zizmor, CodeQL, dependency review). Rust is pinned in `rust-toolchain.toml`.

## Self-hosting

Host the relay and web app yourself with [docs/DEPLOY-GCP.md](docs/DEPLOY-GCP.md) (Terraform for Cloud Run, Cloud
SQL and a CDN-hosted web app). Sign-in (GitHub, Astra accounts through Clerk), Astra Member billing (Stripe),
Astra credit (off unless the relay has its own Anthropic key) and usage data (PostHog, off unless configured) are
set up as described in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Security

- Your API keys and provider tokens stay on runner nodes, in the OS keychain, and the relay never sees them. The
  web app only ever holds Astra's session token.
- The relay holds one provider key: Astra's own Anthropic key, used only by the Astra credit gateway. Prompts paid
  from Astra credit pass through the relay to Anthropic; the relay does not log or store them, only token counts
  and cost. With your own key, prompts go from your machine straight to Anthropic and never touch the relay.
- Remote access between a browser and your computer is end-to-end encrypted (Noise); the relay only forwards it.
- Every pull request is scanned for vulnerable dependencies, leaked credentials and workflow issues.

To report a vulnerability, see [SECURITY.md](SECURITY.md). Please don't open a public issue. The latest review,
its findings and their status are in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

## Repository layout

| Path                                        | What                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `apps/web`                                  | Web SaaS (Vite, offline app shell)                                                          |
| `apps/desktop`                              | Tauri 2 app: desktop, iOS and Android                                                       |
| `apps/ios` · `apps/android`                 | Native phone apps (preview): SwiftUI and Jetpack Compose over `crates/astra-mobile`         |
| `packages/tokens` · `ui` · `client` · `app` | Design tokens, UI primitives, sync client, screens                                          |
| `packages/thermal`                          | The fluid and heat solver as WebAssembly, for the Thermal design screen                     |
| `crates/*`                                  | Rust core: protocol, store, sync, runtime, LLM providers, node, `astrad`, `astra-server`    |
| `crates/astra-thermal{,-wasm}`              | Fluid and heat solver with lightening; its `astra-thermal` command and browser build        |
| `infra/gcp`                                 | Terraform for Google Cloud: Cloud Run relay, Cloud SQL, CDN-hosted web app, keyless deploys |
| `docs/`                                     | Guides: getting started, architecture, protocol, deployment, configuration, security review |
| `fixtures/`                                 | Demo workspace, conformance cases (reducer, thermal solver) and example models, Rust and TS |

## Documentation

| Guide                                        | What it covers                                                  |
| -------------------------------------------- | --------------------------------------------------------------- |
| [Getting started](docs/GETTING-STARTED.md)   | First launch to first merge                                     |
| [Architecture](docs/ARCHITECTURE.md)         | System design, runtime, data and sync, security model           |
| [Protocol](docs/PROTOCOL.md)                 | The sync contract: entities, ops, commands, relay endpoints     |
| [Deploy on Google Cloud](docs/DEPLOY-GCP.md) | Hosting the relay and web app with Terraform                    |
| [Configuration](docs/CONFIGURATION.md)       | Sign-in (GitHub, Clerk), Astra Member (Stripe), credit, PostHog |
| [Simulations](docs/SIMULATION.md)            | Reaction-network models and the `simulate` tool                 |
| [Thermal design](docs/THERMAL.md)            | The fluid and heat solver                                       |
| [Computer use](docs/COMPUTER-USE.md)         | Linking a desktop for Astra Agent to see and operate            |
| [Roadmap](docs/ROADMAP.md)                   | What's next                                                     |
| [Security review](docs/SECURITY-REVIEW.md)   | Findings, their status, and what was checked                    |

## Troubleshooting

### macOS: "Astra.app is damaged and can't be opened"

macOS says this when a downloaded app's bundle signature is missing or broken. Release builds are now always
signed: with the Developer ID and notarized when the `APPLE_*` repository secrets are set
(`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, plus `APPLE_ID`, `APPLE_PASSWORD`
and `APPLE_TEAM_ID` for notarization), and ad-hoc otherwise. The release job fails if `codesign --verify` rejects
the app.

The quickest fix is the one-line installer above. It downloads with curl, which doesn't quarantine the app, so
macOS opens it without a prompt (and it repairs builds made before this fix).

A `.dmg` downloaded in a browser and ad-hoc signed opens after you allow it once: **System Settings → Privacy &
Security → Open Anyway**. For a build downloaded before this fix, re-sign it locally and clear the quarantine flag:

```bash
codesign --force --deep --sign - /Applications/Astra.app
xattr -dr com.apple.quarantine /Applications/Astra.app
```

## License

Astra is available under the [PolyForm Noncommercial License 1.0.0](LICENSE). Personal and other noncommercial
use is permitted; commercial use requires a separate license from Mindify AI. The license also permits use by
specified noncommercial organizations, including educational institutions and public research organizations.
This is not an OSI-approved open-source license. Developers using Astra for work or with an anticipated commercial
application need a commercial license.
