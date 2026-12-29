# Astra architecture

Astra is a multi-agent development environment by Mindify AI. You connect coding agents from any vendor or
harness to a repository, give them one goal (a _mission_), let Astra decide how to organise them, and steer and
review them with your team. It runs on:

- the desktop (macOS, Windows, Linux),
- the web (SaaS),
- iOS and Android.

It works remotely or fully locally, with or without internet.

## Principles

1. **Local first.** Every client reads from a local replica, so the UI never waits on the network. Changes are
   ops in an append-only log, and they sync when a connection exists.
2. **Agents run where you put them.** Only _runner nodes_ execute agents: the desktop app, or `astrad` on your own
   server. Your API keys live in that machine's keychain. The SaaS backend never sees them and never runs agents;
   the only provider keys it holds are Astra's own: its Anthropic key and its Viorant run key, which Astra credit
   pays for.
3. **One UI, every platform.** One React app is mounted by the Tauri shell (desktop, iOS, Android) and by the
   web build. Layouts adapt per platform (title bars, phone chrome), but screens are shared.
4. **One protocol.** The same op format and sync frames are used between every pair of nodes: phone ↔ relay,
   desktop ↔ relay, phone ↔ desktop on the LAN. See [PROTOCOL.md](PROTOCOL.md).

## System

```
 iOS / Android (Tauri)  ──┐                         ┌── Web SaaS (PWA)
   Rust core: store+sync   │   WebSocket · MsgPack   │     RemoteClient + IndexedDB
                           ├────►  astra-server  ◄───┤
 LAN (mDNS + QR pairing) ──┤    relay · identity    │     Postgres op log · NATS fan-out
                           │   presence · routing   │
                           ▼     credit gateway     ▼
 Desktop (Tauri)  /  astrad  =  RUNNER NODE
   store + sync + agent runtime + git worktrees + OS keychain
   ├─ ACP agents (Claude Code, Codex, Gemini CLI, …) over stdio JSON-RPC
   ├─ Astra Agent (built in): your Anthropic or OpenAI key, or Astra credit through the relay
   ├─ LangGraph (HTTP runs/stream) · Viorant (HTTP /run) · custom command · MCP tools
   └─ Astra local: Claude when online ⇄ Ollama / LM Studio / llama.cpp when offline
```

| Mode            | What runs where                                           | Internet needed                |
| --------------- | --------------------------------------------------------- | ------------------------------ |
| **Local**       | The desktop alone: agents, git, data. No account.         | No (with local models)         |
| **Connected**   | Desktop runner + relay, so phone, web and teammates join. | For remote clients             |
| **Your server** | `astrad` on a box you own runs agents; any client steers. | Between clients and the server |
| **LAN**         | Phone pairs directly with the desktop by QR code.         | No                             |
| **Remote**      | Phone opens your computer's workspace through the relay.  | Yes; Astra Member              |
| **Sandbox**     | The relay starts an `astrad` on Cloud Run for one person. | Yes; Astra Member              |

**Attaching a runner node.** Every runner node puts a `node` entity when it starts. On the Connect screen, _Runs
on_ lists them (this machine first), and picking one attaches the agent there: its commands go to that node, which
connects the agent with its own keys. A mission runs on the node of its first enabled agent. To add a server, run
`astrad` there signed in to the workspace's relay (see the README).

**Cloud sandbox.** The mission composer's _Runs on_ offers the person's own runner node or a cloud sandbox, and
active missions on a computer can move there with **Continue in cloud** (existing ops only). The sandbox is an
`astrad` the relay starts as one execution of a Cloud Run job (`crates/astra-server/src/sandbox.rs`,
`crates/astrad/Dockerfile`): an ordinary runner node that signs in as that person, clones the repository (and
fetches the mission branch if pushed), runs Astra Agent through the relay, warns before caps hit, and exits when
it has had nothing to do for a while. The relay only starts and stops it; it still runs no agent. See "Cloud
sandbox" in [PROTOCOL.md](PROTOCOL.md).

**SSH hosts.** The desktop app can also start a runner node on a machine you reach over SSH, the way an editor's
remote-SSH extension does (`crates/astra-remote`, the _Remote hosts_ screen). Pick a `Host` from `~/.ssh/config`
or add `user@host[:port]`. The app then uses the system `ssh` (`BatchMode=yes`, with your keys and agent, and it
never asks for a password) to start the host's `astrad` and keep it connected, reconnecting after a dropped link.
A host without `astrad` says so, and _Install astrad_ builds it there: Astra installs Rust when the host has
none and runs `cargo install` from Astra's public source, in your home directory on the host and never as root
(about ten minutes on a small machine). The build is detached and polled with short `ssh` runs, so a dropped
link does not lose it, and the host connects once it is done. The same command is shown to run by hand. A host
that refuses your key (`Permission denied`) shows the `ssh-copy-id` command that puts the key on it, since
Astra never types a password. Hosts are also reachable from anywhere: in the command palette (⌘K / Ctrl+K), type _ssh_ to
connect, switch, disconnect or stop `astrad` on a host, or `ssh user@host[:port]` to add one and connect. While a
host is connected, connecting or failed, the header shows its status; clicking it opens the palette on those
commands.

- **Signed in**: the host's `astrad` syncs with the relay on its own, so it keeps running after the app closes.
  The session token reaches it over ssh's stdin and its environment, never a command line.
- **Local-only workspace**: the host's `astrad` serves LAN sync on its loopback only, and the desktop syncs
  through an `ssh -L` tunnel to it. The first time, they pair with a one-time code. One host at a time.

**GitHub Codespaces.** The same screen lists your codespaces (`crates/astra-remote/src/codespaces.rs`), through
your own GitHub CLI and its sign-in, so Astra holds no GitHub credential for them: `gh codespace list` reads
them, and a codespace connects as the host `codespace:<name>` (never a valid SSH destination, so it cannot
collide with one). Every script and the `-L` tunnel run through `gh codespace ssh -c <name> -- <ssh options>
<command>`: `gh` starts a stopped codespace, picks the user and key (it makes `~/.ssh/codespaces.auto` when you
have none) and tunnels `ssh` through GitHub, and from there it is an SSH host like any other, _Install astrad_
included. Connecting a stopped codespace is _Start and connect_, since GitHub bills it while it runs. When a
connected codespace's link drops, Astra reads its state first and, if GitHub stopped it (its idle timeout, or
someone stopped it), reports that instead of starting it again. _Stop codespace_ disconnects it and runs `gh
codespace stop`. A codespace needs an SSH server (GitHub's default image has one; otherwise the
`ghcr.io/devcontainers/features/sshd:1` feature), and `gh` needs the `codespace` scope (`gh auth refresh -h
github.com -s codespace`); the screen says which is missing.

**Missions on a host.** While the code editor and the terminal work on a connected host or codespace
(_WORKING ON_), a mission started from Home or _New mission_ runs there too, under _RUNS ON_: in the folder the
editor has open on the host, so the agents read and change the files you see there, never this computer's
copy. The app adds that folder as a repository of its own (`hostRepository` in `@astra/client`: its `path` is on
the host and its id is stable for the host and folder, so later missions reuse it) and names the host's runner
node as the mission's `nodeId`, so `startMission` and everything after it go to that node. The agents keep
their setup; their commands must be installed on the host, and a missing one stops the mission with a message
in its thread. Working on this computer again sends new missions back to the agents' own node.

**Forwarded ports.** A connected host or codespace lists its ports under its row (`crates/astra-remote/src/ports.rs`),
so a dev server running there opens in this machine's browser, like an editor's remote mode. The host's file
session reads what listens there (`ss`, else `/proc/net/tcp*`, else `lsof`) every few seconds while the list is on
screen, keeping only ports a forward can reach (bound to the loopback or every address) and leaving out SSH and
`astrad`. _Forward_ runs an `ssh -L 127.0.0.1:<port>:localhost:<port>` (through `gh codespace ssh` for a
codespace) on the same port number here when it is free on both loopbacks, so `http://localhost:3000` here is
`localhost:3000` there and sign-in callbacks keep working; otherwise the OS picks a free port. A port that isn't
listed is forwarded by number. _Open in browser_ goes through the Rust side (`port_open`), which opens only an
address it forwarded itself. Forwards bind this machine's loopback only, are refused while the host isn't
connected (so they never start a stopped codespace), and close when you stop them, the host disconnects or the app
quits.

**Remote access and monitoring (Astra Member).** Your phone opens a computer's workspace from anywhere, local-only workspaces
included: missions, threads, side threads, approvals, steering, review and merge. The computer turns it on in
Settings, signed in to your Astra account without leaving its workspace. It keeps a WebSocket open to the relay
(`/v1/remote/listen`, `RemoteHost` in `astra-node`). A phone signed in as the same person lists your computers,
pairs once with the key the computer shows, and reopens on a replica of that workspace in its own store
(`remotes/<node-id>`), with no agents and no starter data. The relay splices the phone's socket to the computer's
and the two run the LAN protocol inside them, so the relay passes only Noise ciphertext (the hub session is
`astra_node::hub`, shared with `astrad --serve-lan`). The phone shows _ON <computer>_ in its brand bar, and
_Back to this phone_ in Settings. Agents keep running on the computer, which must be awake with Astra open. Files,
the terminal and git on the computer are not reachable from the phone yet. See docs/PROTOCOL.md "Remote access".

**Browser mode.** The web app does the same from any other computer: _Settings, Your computers_ lists them, the
same pairing key pairs the browser, and the tab then shows the computer's workspace (_ON <computer>_ in the
header) instead of your hosted one. Nothing is installed: the Noise session runs in the page
(`@astra/client`'s `noise.ts`, `tunnel.ts` and `WebRemoteAccess`), and `RemoteClient` syncs through it exactly
as it does through the relay, with its own IndexedDB cache per computer, so it keeps working through drops and
sends what you did when the computer answers again. The browser's key and pins live in IndexedDB and go when
you sign out. A browser trusts the site that serves the web app; the native apps do not have to.

**Cloud GPUs.** The _GPU compute_ screen (`/gpu`, desktop app) rents a GPU machine from Lambda or Glows.AI and
turns it into a runner node, with no change to the protocol: a rented machine is an SSH host.

- **Rent.** `crates/astra-gpu` lists what each provider rents (GPU, memory, regions with capacity, price an hour
  where the provider gives one) and launches a machine with your SSH public key on it (`~/.ssh/id_ed25519.pub`,
  then `id_ecdsa.pub`, `id_rsa.pub`), through each provider's REST API.
- **Choose in detail.** The catalogue can be searched, filtered by region, accelerator count and capacity, and
  sorted by price, count or memory. Lambda rents fixed virtual machines. Glows.AI also lets you
  pick the machine kind (GPU, vGPU, NPU or CPU only), the image it boots (one Glows.AI provides, one you add by
  its registry link, or a snapshot of an earlier machine), how many units of a class, extra CPU, memory or disk,
  container or virtual machine, and a start command, environment variables and HTTP ports to expose. Prices are
  per region, and the configuration shows the hourly and daily total before anything is rented. A launch with
  options a fixed-machine provider cannot take is refused before any request.
- **Attach.** Once the machine is running, _Attach_ adds its address as an SSH host and connects, exactly as the
  _Remote hosts_ screen does, so it shows under _Runs on_ on the Connect screen. A machine rented here has a host
  key nobody has seen, so its entry alone connects with `StrictHostKeyChecking=accept-new`: the first key is
  saved, and a key that later changes is still refused. A rented machine starts without `astrad`, so _Attach_
  installs it there first when it is missing (as _Install astrad_ does on any host) and says so while it builds.
- **SSH key.** A provider puts your SSH public key on the machine, and it is the only way Astra signs in. A
  computer with no key in `~/.ssh` is told so on the screen before anything is rented, and _Create SSH key_
  makes `~/.ssh/id_ed25519` with the system `ssh-keygen` (no passphrase; a key that exists is never replaced).
  A machine that was rented without the key, or outside Astra, refuses the sign-in: the machine's row and the
  desktop viewer then show the `ssh-copy-id` command that puts the key on it with the machine's password, and
  for Glows.AI a link to its page on where that password is shown.
- **Desktop.** A running machine's _Desktop_ opens its streamed desktop inside the app (`/gpu/desktop`): the
  Selkies web client the machine serves, NVENC video at up to 240 fps over WebSockets, in a frame that takes the
  keyboard, mouse, pointer lock, gamepads and the clipboard but never the app's origin. The desktop app reaches it
  through an `ssh -L` it opens to `127.0.0.1:8080` on the machine (`astra_remote::Desktops`, the
  `desktop_open`/`desktop_close` commands), so the desktop listens on the machine's loopback only and needs no
  login: the SSH sign-in is the way in, and SSH encrypts the stream. Where the provider publishes the port
  (a Glows.AI HTTP port), the viewer can use that address instead, and the desktop asks for its own login there.
  The forward closes when the viewer does. `images/unreal-gamedev` is an image that serves such a desktop, with
  the Unreal Engine toolchain.
- **Train.** A mission runs on the node of its first enabled agent, so a training mission is an ordinary mission
  whose first agent runs on the GPU machine.
- **Terminate.** A rented machine is billed by its provider until it is terminated, here or on the provider's
  site; closing Astra does not stop it. Terminating asks you to confirm, disconnects the host, and deletes the machine's disk.
- **Keys.** A Lambda API key and a Glows.AI SDK token are typed once and kept in this machine's keychain. The
  webview can save or forget one and learn whether one is saved; no command returns a key, a key is sent only to
  its provider's fixed HTTPS address with redirects off, and nothing about GPUs is an op, so none of it reaches
  the relay or another device. Glows.AI also sets a password on
  each machine; Astra never reads it, and instead asks for port 22 with your SSH public key on it (keys on your
  Glows.AI account work too).

**Issue trackers.** In the desktop app, Mission Control's _Issues_ lists the open issues of GitHub, Linear, Jira Cloud
and Asana, starts a mission from one, and tells the issue how the mission went.

- **The link** between a mission and an issue is the issue's address in the mission's goal
  ([PROTOCOL.md](PROTOCOL.md), "Issues"). There is no entity for it, so every client shows it, phones included.
- **Writing.** Astra never writes to a tracker by itself. Posting an update (drafted from the mission, edited by the
  person), marking an issue started and finishing it are each a button. GitHub and Asana have no started state. A
  Jira workflow with several ways to finish and none of the usual names is left to the person.
- **Other people's text.** An issue is written by whoever could file it. Its text goes into a goal as a quotation
  the person reads first, so nothing in it is taken as the mission's checks or constraints, or seats an agent
  (`goalFromIssue`). The agents still read it, as they would anything else in the goal.
- **Keys.** A Linear key, a Jira token or an Asana token is checked with its tracker and kept in this machine's keychain
  (`apps/desktop/src-tauri/src/issues.rs`); GitHub uses the app's own GitHub sign-in. No command returns a key. Each goes only to
  its tracker's fixed HTTPS address (for Jira, the person's own `*.atlassian.net` site, or Atlassian's gateway for
  a token with scopes), with redirects off (`crates/astra-issues`). Issues are not synced: the relay and teammates
  see only what is in a mission's goal.
- Lists hold the 100 most recently updated issues of each tracker, and are asked for when the screen opens or is
  refreshed. Asana lists only the tasks assigned to you.

**Robotics.** The _Robotics_ screen (`/robotics`) is a workbench for robot code in the selected repository.

- It finds robot descriptions (URDF and xacro, MuJoCo MJCF, SDF, USD) and reads URDF and MJCF into a kinematic
  tree: links, joints, axes and limits (`packages/app/src/robotics/model.ts`). The preview draws that tree as a
  skeleton you can turn and pose with a slider per joint. It is kinematics only: masses, contacts and meshes need a
  simulator. SDF files list their joints; USD files are found but not read.
- _Simulate_ writes the command that opens the file in the simulator's own viewer (MuJoCo, Gazebo) and runs it in
  the terminal dock on this machine. A file name with a control character is refused, since the command is typed
  into a terminal.
- _Missions_ are goals written for you: build a simulation, train a control policy, train from demonstrations,
  check sim-to-real robustness, convert the description, bring it up in ROS 2. Each opens _New mission_ with the
  robot and simulator filled in; the agents do the work on their runner node. The ones marked GPU are worth
  running on a rented machine.
- The web app and phones show a sample robot (they cannot read your folder), and phones start the same missions.

**Desktop sign-in.** Two separate sign-ins, on separate screens; neither signs in to the other:

- **GitHub on this machine** (_Clone from GitHub_ when choosing a project, or `/signin/github` from Settings): the app runs GitHub's device
  flow itself, with its built-in OAuth client id (public; no client secret is used or shipped, which rules out
  GitHub's redirect flow here). It opens GitHub with the code copied and brings the window back to the front once
  you approve. You take your GitHub name in the local workspace, and GitHub's token goes to the OS keychain so the
  Repo screen can list your repositories and clone one into `~/Astra` in one click, and Mission Control your issues. The token is passed to `git`
  through environment config only, never written to the clone or synced.
- **Sync** (_Sign in to sync_, `/signin`): an Astra account (Clerk) on a sync server, by default
  `https://goastra.cloud.run` (`DEFAULT_SYNC_SERVER` in `@astra/client`; a build's `VITE_ASTRA_RELAY_URL`, or the
  server signed in to before, takes its place). GitHub is never offered beside an Astra account (`SignIn`'s
  `member`): the web app's sign-up/log-in page opens in the default browser and hands back through a loopback port
  the Rust shell listens on (RFC 8252), which passes the one-time code to the webview and brings the window to the
  front. The webview trades it, with its PKCE verifier, for a session, and the node restarts on that workspace in
  its own store. The web app and remote access sign in the same way. Only a server without Astra accounts falls
  back to GitHub through the relay (its redirect flow, else its device flow).

## Repository

| Path                       | What                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `packages/tokens`          | `tokens.json` (Mindify AI Frontier) → CSS variables, Tailwind v4 theme, TS constants. Self-hosted fonts.      |
| `packages/ui`              | Design-system primitives: buttons, status, avatars, log well, diff view, window controls, phone chrome.       |
| `packages/client`          | Protocol types, HLC/ULID, per-field LWW reducer, and the `AstraClient` implementations (Mock, Tauri, Remote). |
| `packages/app`             | Routes and screens: every artboard, desktop and phone. Depends only on `AstraClient`.                         |
| `packages/thermal`         | Fluid and heat solver as WebAssembly (`@astra/thermal`), loaded only by the Thermal design screen.            |
| `apps/web`                 | SaaS build: Vite, service-worker app shell, Playwright screenshot script.                                     |
| `apps/desktop`             | Tauri 2 app for desktop, iOS and Android; `src-tauri` embeds `astra-node`.                                    |
| `apps/ios`                 | Native iOS app (SwiftUI), a preview beside the Tauri one: your computer's missions, from the phone.           |
| `apps/android`             | Native Android app (Jetpack Compose), the same slice.                                                         |
| `crates/astra-mobile`      | What the native apps link: sign-in, a workspace open in process, views; bound to Swift and Kotlin (UniFFI).   |
| `crates/astra-client-core` | What a client shows; the React app's rules in Rust (`fixtures/{missions,thread}-conformance.json`).           |
| `crates/astra-protocol`    | Rust protocol types, reducer and HLC; exports TS types to `packages/client/src/generated`.                    |
| `crates/astra-store`       | SQLite (WAL) op log and projections.                                                                          |
| `crates/astra-sync`        | Transport-agnostic sync engine: client state machine and server hub.                                          |
| `crates/astra-llm`         | Model providers (Anthropic Messages API, OpenAI-compatible local servers) and the tool loop.                  |
| `crates/astra-biosim`      | Reaction-network simulator (rate equations and Gillespie) behind the `simulate` tool and `astrad simulate`.   |
| `crates/astra-latex`       | Finds the TeX engines on the machine and compiles LaTeX for the code editor, with shell escape off.           |
| `crates/astra-kernel`      | Finds the Jupyter kernels of the machine and the project, and runs one per open notebook for the code editor. |
| `crates/astra-runtime`     | Agent supervisor, adapters, worktrees, the topology decision and its five engines, approvals and policies.    |
| `crates/astra-node`        | Embeddable node used by the Tauri shell and `astrad`.                                                         |
| `crates/astrad`            | Headless runner and LAN host.                                                                                 |
| `crates/astra-remote`      | SSH hosts and GitHub Codespaces as runner nodes: starts `astrad` over `ssh` (or `gh codespace ssh`); ports.   |
| `crates/astra-gpu`         | Cloud GPU machines to rent as runner nodes: Lambda and Glows.AI (desktop app).                                |
| `crates/astra-issues`      | Issues from GitHub, Linear, Jira and Asana for Mission Control (desktop app).                                 |
| `crates/astra-server`      | Axum SaaS backend: sync relay, auth, presence, node routing, Astra credit and its Claude gateway.             |
| `crates/astra-thermal`     | Fluid and heat solver with lightening: `astra-thermal` command, MCP server; `-wasm` wraps it.                 |
| `fixtures/`                | Seed workspace, and the reducer and solver conformance cases shared by Rust and TS.                           |

## Data and sync

- **Ops.** Each op is `{id (ULID), hlc, actor, body}`. Bodies:
  - `put`, `patch` and `delete` change entities;
  - `command` asks a runner node to do something;
  - `commandResult` records what happened.
- **Merging.** Scalar fields are last-writer-wins _per field_ by hybrid logical clock. Threads and logs are
  append-only entities, so there are no merge conflicts. Rust and TypeScript implement the same reducer, and
  `fixtures/ops-conformance.json` keeps them identical.
- **Commands run exactly once.** Side effects (approve, steer, merge, start) are ops addressed to the owning node.
  The node deduplicates by op id and appends a `commandResult`. A command for an offline node waits in the log.
- **Offline.**
  - Native clients keep the op log in SQLite.
  - The web keeps it in IndexedDB, and the service worker caches the app shell.
  - Ops made offline are queued and pushed after reconnecting, and the cursor-based catch-up replays what was
    missed.
- **Presence** ("Lin is reading result B") is relayed but never stored.
- **Teams.** Everyone signs in to their own workspace; a teammate joins yours with an invite link and syncs the
  same op log, live. Sessions are per workspace, and Settings lists and switches between yours. See "Shared
  workspaces" in [PROTOCOL.md](PROTOCOL.md).

## Agent runtime

- **Adapters.**
  - **ACP** (Agent Client Protocol: JSON-RPC over the agent's stdio) covers Claude Code, Codex and Gemini CLI. Its
    permission requests become Astra approvals, and its file and terminal calls are confined to the agent's
    worktree.
  - **LangGraph** over HTTP.
  - **Astra Agent** (`a-astra-agent`, `{type:"astraAgent", provider, model}`, "Built in · your key or Astra
    credit"), the default agent: `astra-llm`'s tool loop in the worktree (`adapters/astra_agent.rs`, sharing
    `adapters/tool_loop.rs` with Astra local), on the provider its setup chooses. On `auto`: the person's
    Anthropic key, else their OpenAI key, else their Astra credit through the relay's Claude gateway (the session
    holds only a gateway token), else the hosted agent. On Claude with no model chosen, the relay's decision model
    (Jev) picks the model for each step and, between the loop's thresholds, when to compact
    (`astra-llm/src/context.rs`). The hosted agent: Mindify AI hosts it, and
    the relay holds both its address (fixed in `crates/astra-server/src/agent.rs`) and Astra's own Viorant run key
    (`ASTRA_VIORANT_RUN_KEY`). Neither is in the agent entity, a client or a runner node. Each turn the runner sends
    `{"task"}` to `POST /v1/agent/run` on the relay it is signed in to, with its session; the relay checks that the
    person is an Astra Member (the free trial included) and passes the agent's reply back. The reply is the run's
    event stream: its final output becomes the message and its tool calls the message's log. The agent check asks
    `GET /v1/agent` and starts no run.
    A workspace made before this still holds the earlier built-in row, a Viorant adapter at Astra's own agent.
    No runner node has a key for that address, so the runner runs such a row as Astra Agent (`resolve` in
    `adapters/mod.rs`), and the Connect screen shows it as Astra Agent and saves it that way when it is connected again.
  - **Viorant**: your own agents hosted on Viorant (the catalog's _Viorant agent_). Each turn is one `POST {endpoint}/run` with `{"task"}` and a bearer run key. The reply's `outputs` (a string, or its `output`/`result`/… field)
    becomes the agent's message; a run event stream is read as for Astra Agent. The key, issued with `vio run-key <agent id>`, is the runner node's secret
    `viorant_run_key`: typed on the Connect screen it goes to the desktop app's keychain, and `astrad` reads
    `ASTRA_SECRET_VIORANT_RUN_KEY`. The agent check needs the key and reaches the endpoint without starting a run.
    Any workspace member can edit the endpoint, so the runner treats it as untrusted: both a run and the check
    refuse anything but `https://<name>.agents.viorant.io` on the default port, with no user info, query or
    fragment, and send with redirects off (`check_endpoint` in `adapters/viorant.rs`). The Connect screen explains a refused endpoint.
  - **Custom command**: prompt on stdin, text on stdout. A command line that starts an ACP server
    (`opencode acp`, `gemini --experimental-acp`, a `*-acp` bridge) runs as ACP even when it was saved as a
    plain command (`speaks_acp` in `process.rs`, `speaksAcp` in `@astra/client`), and empty arguments are dropped.
  - **Built-in loop**: the catalog's _Astra local_ (`a-astra`). `astra-llm`'s tool loop runs inside the runner,
    on Claude online and a local model offline (see "Astra local models" below).
- **Connecting and disconnecting.** An agent is connected on the Agents screen (`connectAgent`: the node checks
  it for real, `crates/astra-runtime/src/probe.rs`: an ACP agent is started and must answer the protocol
  handshake, a LangGraph server must be healthy and know the graph, an endpoint must answer, and passing network
  failures are tried again). _Test_ runs the same check; a connected agent that fails it is marked offline rather
  than disconnected. _Disconnect_ on the same screen, after a confirm that says how many missions it is working
  in, sends `disconnectAgent`: the agent is marked not connected, its running sessions stop, its pending
  approvals are denied, and each role it held says in its thread why it stopped. Its setup and its missions stay;
  a role is switched to another agent, or the agent connected again, to carry on. Nothing starts a disconnected
  agent (`connected_agent_of` in `orchestrator.rs`).
- **Skills.** Instructions the workspace gives every agent ("how we write commits"), managed on the Skills & MCP
  screen (`/skills`) and synced as `skill` entities. A skill is text, so it goes where every adapter can take it: the runner adds the
  enabled ones to each brief, within a size budget (`crates/astra-runtime/src/skills.rs`). The screen's gallery is
  built in (`packages/client/src/skillKits.ts`): Astra's own design skills, and kits copied from their repositories
  at a pinned commit by `pnpm skills:import`. A kit skill's scripts and references are not copied; its text says
  where they are.
- **Notes.** Pages of blocks that belong to the workspace, not to a repository (`packages/app/src/notes`,
  `packages/client/src/notes.ts`). A `note` and one `noteBlock` per top-level block sync like any entity, so a
  page is written offline and merges block by block; the editor writes only the blocks that changed, and takes a
  teammate's change to a block it did not touch. Stored blocks are read through one whitelist (`doc.ts`), which
  the editor, the previews and the Markdown/HTML/PDF exports share; nothing in a note is fetched or run on
  reading it. A note is shared outside the workspace with a `noteShare`; guests never join the sync socket:
  the relay serves them that one note and checks each of their ops against their role
  (`crates/astra-server/src/notes.rs`, `SharedNoteClient` in `packages/client/src/noteSharing.ts`).
- **MCP servers.** Tools the workspace offers its agents over the Model Context Protocol, managed on the Skills &
  MCP screen and synced as `mcpServer` entities: a command the agent starts, or a URL. The runner hands the enabled
  ones to ACP sessions in `session/new`, after Astra's own thermal server (`crates/astra-runtime/src/mcp.rs`);
  other adapters take none, and the screen says which connected agents get them. A secret (a token in a variable
  or header) is never synced: each runner node keeps its own value, in the keychain or `ASTRA_SECRET_…`, under a
  name that contains a fingerprint of the whole command or URL, so a value typed for one server is never handed
  to an edited one. See "MCP servers" in [PROTOCOL.md](PROTOCOL.md).
- **Plugins.** One file that adds skills, agent types and MCP servers together, managed on the Skills & MCP page
  (`packages/client/src/plugins.ts`, `packages/app/src/screens/Plugins.tsx`). A plugin becomes ordinary entities
  with ids that name it, so runner nodes need to know nothing about plugins. See [PLUGINS.md](PLUGINS.md).
- **Simulations.** A mission can run a simulation on the runner node and show it as a chart on Review, with no
  protocol change: a run is a committed `<name>.sim.csv` in the result's diff, and clients chart those files. The
  engine (`crates/astra-biosim`, pure Rust) is reached by Astra local's `simulate` tool and, for every
  other agent, by `astrad simulate`; any other tool that writes the same CSV is charted too. A _Simulation
  scientist_ agent type carries the model format. See [SIMULATION.md](SIMULATION.md).
- **Isolation.**
  - Each mission agent works in its own git worktree on `astra/<slug>`. A mission whose slug another mission
    on the repository already uses gets `astra/<slug>-2`, `-3`, and so on: git checks a branch out only once.
  - Race entrants and a swarm's builders get `-a`, `-b`, and so on.
  - Losing branches are kept after a merge.
- **Orchestration.** A mission is a prompt; a typed decision picks its _topology_ and the node seats the team from
  the connected agents, so nobody configures agents to start one (PROTOCOL.md, "Topologies and the decision").
  - _Solo_: one builder does the whole goal.
  - _Pipeline_: the planner writes a plan, then the work goes to builders, testers and reviewers in turn.
  - _Swarm_: the planner cuts the goal into slices, builders take one each in parallel on their own branches, the
    node merges them, and a reviewer checks the whole.
  - _Race_: every builder attempts the goal in parallel, a reviewer compares the results, and a person merges one.
  - _Review loop_: a builder and a reviewer go rounds, at most three, until the review passes.
- **The decision.** The topology is an enum in the protocol, never free text. A decision model (TypeSafe's Jev,
  asked through the relay for Astra Members) answers one choice question over the five topologies with a
  probability for each; an answer it is not sure of (under 50%) pauses the mission as _Needs you_ and a person
  picks. Without the model, a deterministic scorer on the node decides (`astra-protocol` `decision.rs`, mirrored in
  `@astra/client` and pinned by `fixtures/decision-conformance.json`), so a mission starts offline too. A prompt's
  `Done when:` and `Constraints:` lines become the mission's spec and go into every brief.
- **Mission Control.** `/control` shows every mission in three views (`packages/app/src/control/model.ts` works out
  what they draw) beside a conversation with the commander: one tool-less Astra Agent call on the person's own node,
  over a briefing of the workspace (`crates/astra-runtime/src/commander.rs`). It only reads. The contract is in
  [PROTOCOL.md](PROTOCOL.md), "Mission Control". Beside the views it lists your trackers' open issues
  ("Issue trackers", above).
- **The map.** The Map screen draws a mission round its decision: the core shows who decided and the odds of all
  five shapes, agents sit in the layout of their topology, and edges are the real hand-offs between stages, lit
  while work flows along them. Layouts and hand-offs are pure functions (`packages/app/src/screens/mapLayout.ts`).
- **Policies.**
  - Per agent: _Ask me_, _Ask anyone who can steer_, or _Run without asking_.
  - Per mission: who may approve.
  - Commands outside the worktree always ask.
  - One person steers an agent at a time.
- **Astra local models.**
  - Online, it calls the Anthropic Messages API over raw HTTP, because there is no official Rust SDK. It uses
    `claude-opus-5-5` with adaptive thinking, streaming, prompt caching and server-side fallbacks.
  - Offline, it detects Ollama, LM Studio or llama.cpp.
  - Routing is _Auto_, _Cloud only_ or _Local only_.
  - Agents that need the network show _Offline_, and their roles can be handed to the local agent.
- **Thermal design tools** ([THERMAL.md](THERMAL.md)).
  - Agents can run and lighten fluid and heat cases (`*.thermal.json`) in their worktree. The solver is
    `crates/astra-thermal`; it runs on the runner node and needs no network.
  - Astra local has it as its `simulate_thermal` tool. ACP agents are offered it as an
    MCP server in `session/new`: the runner's own executable, started as `<exe> thermal-mcp --root <worktree>`, so
    nothing extra is installed (`crates/astra-runtime/src/thermal.rs`). A host opts in by calling
    `serve_mcp_if_asked()` first in `main`; `astrad` and the desktop app do.
  - Every path is confined to the worktree, through symlinks too. The Thermal design screen runs the same solver as
    WebAssembly and never talks to a node.
- **Computer use** ([COMPUTER-USE.md](COMPUTER-USE.md)).
  - A runner node can be linked to one desktop that runs an NVIDIA NOCA computer controller. Astra Agent and Astra
    local then have a `computer` tool (`crates/astra-llm/src/computer.rs`): screenshots, mouse and keyboard, sent
    straight from the node to the controller over HTTPS.
  - The link (address, CA, token, and whether _auto_ agents may act unasked) is the node's own setting
    (`crates/astra-runtime/src/computer.rs`), never an entity. Without one the tool is not offered.
  - Each action is bound to the screenshot it was chosen from and answers with the screen afterwards. It is the
    one tool that reaches outside the worktree, so a person approves the first look and every action unless the
    node says otherwise.

## The code editor in a browser

The editor is the same screen everywhere and reads files through a `FilesHost`. The desktop app's is backed by the
Rust core. The web app opens a folder on the person's own computer (`FoldersHost`, `packages/client/src/folders.ts`),
and the files never leave the browser.

- **In place.** Chromium browsers hand the page a folder handle (the File System Access API): files are read and
  saved on disk, each save swapped in whole. The handle is kept in IndexedDB per person, workspace and repository;
  after a reload the browser may want a click before it can be used again. Signing out forgets them.
- **A copy.** Safari and Firefox only hand over a copy of the folder, so saving a file downloads it. The bar above
  the editor says so.
- **The explorer changes files where the host can.** A host that has `mkdir`, `rename` and `remove` gets the whole
  file sidebar: new files and folders, renaming in place, delete, cut, copy and paste, dragging to move, and files
  brought in from the computer by a button, a drop or a paste (`screens/Explorer.tsx`). The desktop app, a connected
  SSH host or codespace, a folder opened in place and the demo all have them; a copy of a folder is only browsed.
  A copy is made file by file through the host, and a browser moves a folder by copying it and deleting the
  original, so both work wherever the files are. Open tabs follow a move and close on a delete. The desktop
  window turns Tauri's own drag-and-drop off (`dragDropEnabled`), so drops reach the page.
- **The same rules as the desktop app.** Paths stay inside the folder, `.git` can't be opened or written, a
  save never makes a folder, text stops at 2 MB and documents at 32 MB.
- **The diff** is against the last commit there too: `gitHead.ts` reads `HEAD` from the folder's `.git` (loose
  objects and packs, SHA-1). A folder below the repository's top, a linked worktree or a submodule has no `.git`
  folder to read, so there the diff is against the last save.
- **Not in a browser:** compiling LaTeX, notebook kernels and the terminal, which need programs on the machine.
  The previews beside the source work.

## File previews (CAD, EDA and genomics)

The code editor draws hardware and genomics files as well as showing their text. A file whose extension
`packages/app/src/preview/formats.ts` recognises opens as its drawing (`opensAsPreview`; XML only when it is a
netlist), with PREVIEW / CODE in the status bar to switch; edits made in CODE redraw the preview. Everything is computed in the client from the file's text, so it
works offline and on every platform, and nothing is sent anywhere.

| Files                                      | Preview                                                                                                                                         | Simulation                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `.stl`, `.obj`                             | 3D model (three.js): orbit, wireframe; size, surface area, volume, watertightness, mass                                                         | Drop test: rigid-body fall onto a floor with [cannon-es](https://github.com/pmndrs/cannon-es) |
| `.dxf` (ASCII)                             | 2D drawing: lines, polylines with bulges, circles, arcs, ellipses, splines, text and block references, with layers switchable; units and extent |                                                                                               |
| `.kicad_pcb`                               | Board: copper, silkscreen and outline layers (switchable), pads, vias, zones; board statistics                                                  |                                                                                               |
| `.kicad_sch`                               | Schematic: symbols from the embedded library, wires, junctions, labels; component list                                                          |                                                                                               |
| `.gbr` `.gtl` `.gbl` `.gto` `.gts` `.gko`… | Gerber RS-274X layer: traces, flashes, arcs, regions                                                                                            |                                                                                               |
| `.cir` `.sp` `.spice` `.ckt`               | Waveform charts and a measurements table                                                                                                        | SPICE-subset circuit simulation: operating point and transient (`preview/spice.ts`)           |
| `.edf` `.edif` `.edn`                      | EDIF 2 0 0 netlist as a block diagram: ports, instances with their pins, nets you can select to trace; cell use                                 |                                                                                               |
| `.xml`                                     | A KiCad netlist export draws as the same block diagram. Any other XML shows its structure as a tree, and opens as code first                    |                                                                                               |
| `.vcf`, `.maf`                             | Variant table: variants along the genome, filter by text, chromosome, type and PASS, sort by any column; a summary or the selected record       | Editing: change a field, duplicate or delete a record, sort the file into genome order        |
| `.vcf.gz`, `.vcf.bgz`, `.maf.gz`           | The same table, read only, decompressed in the browser (BGZF or plain gzip)                                                                     |                                                                                               |

- **Physics.** `preview/physics.ts` builds the part's convex hull, gives it mass from the mesh volume and a
  material density, and steps cannon-es at a fixed 1/600 s. It has no renderer, so tests step it directly.
- **Circuits.** `preview/spice.ts` is a small modified-nodal-analysis solver: R, C, L, V and I sources (DC,
  PULSE, SIN, PWL), diodes with `.model`, `.tran`, `.op` and `.ic`. Transient analysis uses the trapezoidal
  rule with breakpoints at source edges; diodes converge by Newton–Raphson with junction limiting. Anything
  else in the netlist is listed as not simulated rather than silently ignored.
- **Netlists.** EDIF and KiCad XML both read into one `Design` (`preview/design.ts`), which lays the blocks out
  left to right by signal flow: feedback loops are cut where they close, each net turns in a lane of its own,
  and a wire that would cross a block goes around the diagram instead of behind it. Parts without pin
  directions face each pin towards what it connects to. A diagram too wide for the pane opens at a readable
  zoom on its inputs; FIT shows all of it.
- **Genomics.** `preview/variants.ts` reads VCF 4.x (header INFO, FORMAT, FILTER and contig lines, records,
  genotypes, the gene and consequence from VEP `CSQ`, SnpEff `ANN`, `GENE` or `GENEINFO`) and the GDC/TCGA MAF
  (any column order; only Hugo_Symbol, Chromosome and Start_Position are required) into one `VariantFile`. It
  classifies variants (SNV, MNV, insertion, deletion, complex, structural), and summarises Ti/Tv, filters, the
  most mutated genes, classifications and calls per sample. Rows it can't read are listed with the reason, not
  dropped silently. It is the one preview that edits: `Preview` takes an `onChange`, and every edit rewrites
  only the line it touches (`setField`, `deleteRecord`, `duplicateRecord`, `sortRecords`), so the rest of the
  file, CRLF line ends included, stays byte for byte; the tab turns UNSAVED and ⌘S saves as for code. A value
  is checked against its column first (POS a whole number, REF bases, ALT alleles, no tabs). A `.maf` that is
  UCSC's multiple alignment format, which shares the extension, opens as code.
- **Cost.** three.js and cannon-es load in their own chunk the first time a model is opened; the 2D views and
  the circuit solver are plain SVG and TypeScript in the app bundle.
- **Binary files.** The editor reads files as UTF-8 text (`FilesHost.read`, up to 2 MB). A format with a
  binary form (STL) opens from its bytes instead (`FilesHost.readBytes`, up to 32 MB): text opens as text to
  edit, and a binary file is drawn read only, with no CODE view and nothing to save.
- **Limits.** STEP and other binary CAD formats are not drawn. BCF (binary VCF) is not read. Variant files
  open from their bytes (`readBytes`, up to 32 MB): up to 2 MB of UTF-8 they are edited as text; a larger one,
  and every `.gz`, is shown read only (compressed files decompress up to 64 MB). The table shows 200 rows a page.
  Gerber aperture macros are skipped and counted. The drop test collides the convex hull, not the exact mesh.
  Binary DXF is not read; DXF hatches, 3D solids and images are skipped and counted. Netlist diagrams draw
  up to 400 instances (larger designs list their cells and nets), and show one level of an EDIF hierarchy:
  the top cell. Among XML netlists only KiCad's export is drawn.

The web demo carries sample files under `hardware/` (`preview/samples.ts`) and synthetic variant files under
`genomics/` (`preview/genomicsSamples.ts`).

## Documents (office files, PDF, e-books, mail)

The same editor opens documents that are not text. `documentKind()` in `preview/formats.ts` maps the
extension; the editor then reads the file as bytes (`FilesHost.readBytes`, up to 32 MB, the same call a binary
mesh opens with) and hands them to `preview/docs/document.ts`, which sniffs the content, so a renamed or
damaged file gets a readable message instead of a wrong parser. A save goes back through `writeBytes`, which
crosses the desktop IPC as base64. Everything is parsed and drawn in the client: nothing is
uploaded, no server converts anything, and it works offline.

| Files                                         | Opens as                                                                                  | Editing                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `.docx` `.docm` `.dotx` `.dotm`               | Reading column: headings, lists, tables, runs with their formatting; outline              | Paragraph text. Split and join paragraphs. Formatting of untouched runs is kept |
| `.xlsx` `.xlsm` `.xltx` `.xltm`               | Virtualised grid with sheet tabs, merged cells, formula bar                               | Values and formulas, recalculated by `formula.ts`; range clear, copy and paste  |
| `.pptx` `.pptm` `.ppsx` `.potx`…              | Filmstrip and a scaled slide canvas: text boxes, pictures, speaker notes                  | Text in shapes and placeholders                                                 |
| `.pdf`                                        | Pages (pdf.js) with selectable text, find, outline, zoom; asks for a password when needed | ORGANISE: reorder and remove pages                                              |
| `.csv` `.tsv` `.tab`                          | The same grid, switchable with CODE like the hardware previews                            | Cells; only the edited lines of the text change                                 |
| `.doc` `.xls` `.ppt` (and templates)          | Text, sheets and slide outlines read from the compound file                               | Read only                                                                       |
| `.epub`                                       | Chapters with contents and internal links                                                 | Read only                                                                       |
| `.msg` `.eml`                                 | Headers, rich or plain body, attachment list                                              | Read only                                                                       |
| `.png` `.jpg` `.gif` `.webp` `.bmp` `.avif` … | The picture, FIT or 100%                                                                  | Read only                                                                       |

- **Model and view.** Each opener is a pure function from bytes to a plain model (`TextDocument`, `Workbook`,
  `Deck`, `Book`, `Mail`, `PdfFile`, `ImageFile`). Views are controlled (`ViewProps`: `model`, `onChange`), and
  the editor owns the model: a document is unsaved when its model is not the saved one, and undo and redo are
  model history (200 steps; typing in one paragraph is one step).
- **Saving patches the original.** OOXML files are ZIP packages; saving rewrites only the parts that changed
  (`word/document.xml`, a sheet, a slide) and copies every other part as it was, so styles, macros, charts and
  anything Astra does not draw survive. A text edit is diffed against the old paragraph and spliced into the
  existing runs, which is what keeps bold, links and fonts. A workbook drops the calculation chain and asks the
  spreadsheet application to recalculate on open. PDF pages are reordered by pdf.js (`extractPages`).
- **Untrusted content.** HTML from e-books and mail goes through an allowlist (`html.ts`) into a small node
  tree that React renders; no markup from a file is ever injected. Remote pictures in mail are counted, never
  fetched. Scripts, macros and embedded objects are not run. Encrypted and DRM-protected files are refused
  with a message.
- **Cost.** The document views, the parsers and pdf.js are separate lazy chunks, loaded when the first document
  of that kind opens. pdf.js character maps, standard fonts and image decoders ship with the app rather than
  coming from a CDN.
- **Limits.** Legacy binary Office files are read only. RTF and OpenDocument are not opened. Attachments in
  mail are listed but cannot be saved. The desktop content security policy does not allow WebAssembly, so
  JBIG2 and JPEG 2000 pictures inside a PDF are not decoded there. A host without `readBytes` shows a message
  instead of the document.

The web demo carries sample documents under `documents/`.

## Notebooks (Jupyter)

A `.ipynb` file (nbformat 4) opens drawn, like the hardware previews; CODE in the status bar shows its JSON
(`preview/notebook/`, one lazy chunk).

- **Reading.** Cells show with their execution counts. Markdown cells are typeset like Markdown files (math,
  tables, task lists), with pictures the cell embeds (`attachment:`) or that come from the repository. Code
  cells are highlighted for the kernel's language. Outputs show as the notebook was saved: streams (stderr
  tinted, carriage returns applied), errors with IPython's coloured tracebacks, and each display picks the
  richest representation it can draw: HTML (a DataFrame's table), SVG, PNG, JPEG, GIF, Markdown, LaTeX, JSON,
  then plain text. A side panel names the kernel, counts the cells, flags a notebook run out of order and one
  with errors, and outlines the Markdown headings.
- **Nothing in an output runs.** HTML is rebuilt from the same allowlist as mail and books (`docs/html.ts`),
  pictures are `data:` addresses from the file, and an output that needs a script (an interactive chart, a
  widget) shows its static form with a note to open it in Jupyter.
- **Editing** follows Jupyter. ENTER (or a click on code, a double-click on Markdown) edits a cell, ESC leaves,
  SHIFT ENTER moves on; in command mode A and B add cells, D D deletes, M, Y and R change the type, X, C and V
  cut, copy and paste, ALT ↑ and ↓ move, O hides an output and Z undoes. The toolbar adds cells, clears every
  output, and undoes and redoes; the selected cell's own toolbar changes its type, moves, clears or deletes it.
- **The file stays the person's.** Writing back (`notebook.ts`) keeps every cell that wasn't touched as the very
  text it had, and in an edited cell rewrites only the values that changed, in the file's own indentation. New
  cells are written the way Jupyter writes them (sorted keys, source as lines) and get an id from nbformat 4.5.
  An unchanged notebook saves byte for byte, so a diff shows only the edit.
- **Running.** On the desktop app `host.kernel` (`KernelHost`, `crates/astra-kernel`) runs the cells, on a
  repository that is on this machine. SHIFT ENTER runs a cell and moves on, CTRL or ⌘ ENTER runs it in place,
  ALT ENTER runs it and adds a cell below; the toolbar runs one cell or all of them, interrupts (I I) and
  restarts (0 0, or two presses of RESTART, since a restart loses what the kernel has in memory). A cell
  waiting or running shows `[*]`. Runs queue in the kernel, in order, and an error stops the ones behind it.
  What a run gives (its count, streams, results, pictures, errors) is written into its cell the way Jupyter
  writes it, as an edit that is saved and undone like any other; a run is one step of undo.
- **Kernels.** The side panel lists them and says which one is running: the project's own environment
  (`.venv`, `venv`, `env`, `.conda`) first, then the Pythons of this machine that have `ipykernel`, then the
  kernels installed for Jupyter in any language. A Python notebook starts on the first of those unless it
  names an installed kernel of its own. The kernel is Jupyter's: the environment's Python runs a small driver
  (`driver.py`) that starts it with `jupyter_client` and relays its messages as lines of JSON, so nothing is
  needed beyond `ipykernel`. It starts in the notebook's folder the first time a cell is run, carries on while
  another tab shows, and is shut down when the notebook's tab closes or the editor is left; it never outlives
  the app (the driver stops it when its input ends).
- **What running may do.** Running a cell runs its code as you, like the terminal does, so it only happens
  when you ask. Looking for kernels never runs anything from the repository: an environment inside it is
  read as files, and its interpreter starts only when a kernel is started on it. A kernel is started only from
  that list, never from a path the webview names, and never from a kernel folder inside the repository.
  Outputs of a run are drawn like saved ones: nothing in them runs.
- **Limits.** `input()` is not answered, and widgets are not drawn. The kernel a notebook records is not
  rewritten when it runs on another. The web app and phones have no kernel, and neither has a repository
  opened on a remote host: there a notebook shows the outputs it was saved with. Notebooks older than nbformat
  4 show how to convert them.

The web demo carries a sample notebook under `notebooks/`.

## Writing (Markdown and LaTeX)

A `.md`, `.markdown`, `.tex`, `.ltx` or `.latex` file opens with its source beside the rendered page
(`proseKind()` in `preview/formats.ts`; CODE, SPLIT and PREVIEW in the status bar choose what shows). The page
follows what is typed, keeps the block under the cursor in view, and a double-click on it goes back to that
line of the source. The pane and its libraries (`preview/prose/`, KaTeX, the Markdown pipeline) are one lazy
chunk.

- **Markdown** is GitHub-flavoured (tables, task lists, footnotes), with `$…$` and `$$…$$` math typeset by
  KaTeX and code highlighted. Raw HTML in a file is not rendered. Pictures come from the repository, read
  through `FilesHost.readBytes` as `data:` addresses; a picture from the web is named, never fetched.
- **LaTeX, live.** `latex.ts` is a parser written for the preview: text in, a plain document model out
  (`TexDoc`), no engine and no network, so it works on the web and on phones. It follows `\input` and
  `\include`, reads `.bib` files (`bibtex.ts`), expands the document's own macros and environments, and numbers
  sections, equations, theorems, floats, references and citations the way LaTeX would. What only an engine can
  draw (TikZ, custom packages) shows as a labelled placeholder. Mistakes it can see (an undefined reference, a
  missing file, an unclosed environment, math KaTeX can't read) are listed under the page, each with its line.
- **LaTeX, compiled.** On the desktop app `host.latex` (`LatexHost`, `crates/astra-latex`) runs the TeX engine
  installed on the machine: Latexmk, Tectonic, pdfLaTeX, XeLaTeX or LuaLaTeX, the best one found unless one is
  chosen. COMPILE saves and builds; with AUTO on, the file is built when it opens and each time something is
  saved. The PDF shows in place of the live page (LIVE / PDF), keeps its scroll position across builds, and
  the last good PDF stays up when a build fails. The engine's log is read into errors and warnings with file
  and line. A file that is part of a document names its main file with `% !TEX root = ../main.tex`.
- **The engine is held back.** A build can start the moment a file an agent wrote is opened, so: shell escape
  is always off, a `latexmkrc` is never read (`-norc`), Tectonic runs `--untrusted`, TeX may write only into a
  build folder outside the repository (`openout_any=p`) and reads no hidden files, a build is stopped with its
  whole process group after two minutes, and LuaLaTeX (whose Lua can write any file) runs only when it is
  chosen by name. Paths are confined to the repository as the editor's file access is.
- **Export.** HTML writes one file that stands alone: styles, KaTeX's fonts and the repository's pictures are
  inside it, and it loads nothing. PRINT opens the system's print dialog on that page, which also saves a PDF.
  PDF (desktop) saves the engine's own output. On disk an export goes beside its source and asks before it
  replaces a file; the web demo downloads it.
- **The editor** highlights LaTeX and completes commands, environments, and the labels and citation keys the
  document defines (`shared/latexLanguage.ts`), including those from included files and `.bib` files.
- **Limits.** The live preview is an approximation: it knows the common document classes and packages, not
  TeX's macro language in full, and it does not paginate. BibLaTeX with Biber is compiled only through
  Latexmk or Tectonic. Nothing is compiled on the web or on phones.

The web demo carries a sample paper and notes under `writing/` (`preview/prose/samples.ts`).

## Performance

- UI reads come from a local in-memory replica. The reducer copies only touched collections, and long threads
  use `content-visibility`.
- The Rust core uses tokio and SQLite in WAL mode. Agent output is coalesced before it is emitted to the UI.
- Sync frames are MessagePack, and catch-up is incremental by cursor.
- Tauri bundles are small: the system webview, with no bundled Chromium.
- The web bundle is about 125 KB gzipped (app plus vendor), and fonts load per unicode range.

## Security

- **Keys.** Your keys stay in the OS keychain on runner nodes, nothing secret is synced, and the relay never sees
  them. That includes the desktop app's GitHub token (scopes `repo read:user`), used only to list and clone your
  repositories. The relay holds only Astra's own provider keys: its Anthropic key, used only by the credit
  gateway, its Viorant run key, used only for the one Viorant agent it hosts, and its TypeSafe key, used only to
  ask the decision model how to organise a mission (see "Astra credit" and "Topology decisions" below).
- **Agent sandboxing.** Agent file access is confined to its worktree, and commands follow the approval policy.
- **Tauri.** The webview's capabilities are limited to window controls, the OS info read, the folder picker,
  clipboard writes, bringing its window to the front, and opening `https://github.com/*` pages in the default browser (for sign-in). Files, processes and the network go through the Rust core, which also opens Stripe's page for Astra Member itself (an `https` address the sync server answered with).
- **Folders in the web app.** The code editor reads and writes only a folder the person picked in the browser's own
  dialog, and no file goes to the relay. As with remote access from a browser, the page is trusted: whatever can
  run script in it can use a folder while it is open.
- **In-app browser.** The workbench's browser pane and the floating mini browser load pages in a sandboxed
  iframe that can never navigate or read the app. A page from the app's own origin never keeps that origin, so it
  can't reach the app's storage or session. The **isolated sandbox** (the `ISOLATED` toggle, kept per device)
  takes the origin away from every page: an opaque origin with no cookies, storage or service workers, and no
  pop-ups, dialogs or downloads. On Chromium engines the frame is also `credentialless`, so the page loads without
  the cookies its site already has. Pages that need their own origin (most sign-ins, dev servers that check
  `Origin`) need it off.
- **Relay.** The relay authenticates with JWT (GitHub OAuth redirect flow, or the device flow without a client secret, from the web or the desktop app; the relay also speaks GitLab's device flow, which the apps don't offer for now). It keeps the OAuth client secret, sends browsers back only to allowed origins or loopback, and hands out a one-time code that only the app holding the PKCE verifier can trade in
  and enforces workspace membership. It stores ops (messages, diffs, statuses), not repositories.
- **Astra accounts (Clerk).** Clerk handles sign-up, log-in, passwords and social accounts; the browser only
  holds Clerk's session and, after the relay's exchange, Astra's JWT. The relay verifies Clerk tokens with the
  instance's public keys (no secret needed) and checks issuer, expiry, session status and `azp`. The optional
  `CLERK_SECRET_KEY` stays on the relay (Secret Manager in `infra/gcp`) and is used only to read a user's name and
  verified GitHub account. The desktop app finishes sign-in in the system browser through the relay's
  `clerk/begin` and a loopback one-time code with PKCE; the web page asks before handing a session to the app.
- **Astra Member (Stripe).** US$10 a month, for syncing through the relay, remote access and monitoring, plus a monthly Astra credit allowance. The relay refuses the sync socket for anyone else (`proRequired`). The relay alone holds
  `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (Secret Manager in `infra/gcp`), starts Checkout and the billing
  portal, and verifies every webhook's signature. Stripe is the source of truth: when a non-member tries to sync,
  the relay reads their subscriptions from Stripe, so a missed webhook cannot keep out someone who paid or is on
  the free trial. Card details stay with Stripe. Only the relay writes `plan`
  entities: it refuses pushed ops that touch one.
- **Astra credit (the Claude gateway).** Off unless the relay has `ASTRA_ANTHROPIC_API_KEY`, Astra's own key
  (Secret Manager in `infra/gcp`), which only the gateway uses (`crates/astra-server/src/llm.rs`). Each Astra
  account gets US$5 once, and an Astra Member US$5 each calendar month, metered at Anthropic's list price.
  - An agent process never gets the session token. The runner node trades it for a gateway token: a 24-hour JWT
    with audience `astra-llm` that only the gateway accepts and that can only spend that person's balance.
  - Prompts paid from credit pass through the relay to Anthropic. The relay does not log or store request or
    response bodies. It keeps token counts and cost for each request (`credit_usage`), and sends Anthropic an
    opaque id for each person (an HMAC), so abuse can be traced to an account.
  - With a person's own key, prompts go from their machine straight to Anthropic and never touch the relay.
  - Endpoints, limits and prices are in [PROTOCOL.md](PROTOCOL.md), "Credit and the Claude gateway". The
    gateway's controls and the risks that remain are in [SECURITY-REVIEW.md](SECURITY-REVIEW.md), "Astra credit
    gateway".
- **Topology decisions (the decision model).** Off unless the relay has `ASTRA_TYPESAFE_API_KEY`, Astra's own
  key (Secret Manager in `infra/gcp`), which only `crates/astra-server/src/decide.rs` uses. The relay writes the
  questions itself and sends them to one address fixed in its code, without following redirects, so the key cannot
  be used as a general proxy. What leaves the machine is the mission's goal, its "done when" and constraint lines
  and the number of connected agents, and only when the person started the mission with Jev deciding; the composer
  says so and offers the rules on this computer instead. The relay does not log or store prompts or answers.
- **LAN pairing.** It uses a one-time code from a QR scan.
- **Remote access.** The relay only splices two WebSockets carrying Noise ciphertext; it stores nothing and
  cannot read them. It lets a person reach only computers they registered, and only for Astra Members where it sells it.
  A phone pairs with a one-time code plus 80 bits of the computer's key fingerprint, then pins the full fingerprint,
  so a relay that substituted its own key is refused. Computers can forget a phone, which is cut off at once.
  A browser pairs the same way and runs the session in the page; a WebSocket there cannot carry an
  `Authorization` header, so the session token goes in `Sec-WebSocket-Protocol`, never in the address. The web
  app's host is trusted to serve the real page, which is the one thing the native apps do not need.
- **Usage data (PostHog).** Only builds with `VITE_POSTHOG_KEY` send any, and each device can turn it off in
  Settings (on by default, off when the browser sends Do Not Track or Global Privacy Control). The SDK is the
  `posthog-js/no-external` bundle, loaded lazily on the first allowed event: no autocapture, session replay,
  surveys, feature flags or remote scripts. Events are names and enums only (`app_opened`, `app_active` at most
  once a day on a device, a screen view with the route template such as `/missions/$missionId`, `mission_created`
  with its mode, `command_sent` with the command type, `message_sent`, `signed_in`/`signed_out`, the steps of the
  way in such as `project_added` with its source, `setting_changed`, `billing_opened` with the action,
  `plan_changed` with the plan before and after). Every URL, host, path and referrer property the SDK adds, and
  the page title, is stripped before sending (`scrubEvent` in `packages/client/src/telemetry.ts`). On the web, a
  screen view is a `$pageview` and every event is then reported at the site's own origin with the route template
  as its path (`https://goastra.cloud.run/missions/$missionId`), never the address actually open; the desktop and
  phone apps send `$screen` and no address at all. A signed-in person is identified
  by a truncated SHA-256 of their Astra person id, with the plan they are on and the day they were first seen as
  their only properties; signing out resets it. Code, diffs, goals, messages, names and keys are never sent.
  `docs/ANALYTICS.md` lists every event and how retention is read from them.
