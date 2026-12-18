# Roadmap

## Now (this first pass)

- All 18 design artboards implemented: desktop journey, Map, Board, People, per-OS title bars, and iOS/Android
  Home, Thread and Review.
- Local-first data: shared protocol, LWW reducer (Rust and TS, one conformance suite), SQLite store, sync engine.
- Runner node: worktrees, ACP / LangGraph / command / built-in adapters, five topologies (solo, pipeline, swarm,
  race, review loop) chosen by a typed decision, approvals, steering and merge.
- Built-in agent: Claude online, local OpenAI-compatible model servers offline.
- Relay server: sync, presence, command routing, Postgres or in-memory storage, dev and device-flow auth.
- Robotics workbench (robot descriptions, kinematic preview, simulator and training missions) and cloud GPU
  machines from Lambda and Glows.AI attached as runner nodes.
- Web SaaS with an offline app shell. Tauri shell for desktop and mobile. CI plus a release matrix.

## Next

1. **Auth and onboarding.** Web and desktop sign-in through the GitHub/GitLab device flow is built
   (docs/PROTOCOL.md "Auth"), and agents can be attached to any runner node of the workspace. Next: list
   repositories from the provider APIs instead of the seed, `astrad login` (device flow from the terminal instead
   of a pasted token), and online status for runner nodes from the relay's node registry.
2. **Push and PRs.** Push mission branches and open pull requests from Merge (GitHub/GitLab APIs) alongside the
   local merge.
3. **Mobile notifications.** APNs/FCM push for _Needs you_, routed by the relay.
   **Remote access and monitoring** (Astra Member, $10 a month: your phone, or the web app in a browser on another computer, on your computer's
   workspace through the relay, encrypted end to end) is built. Next: the computer's files, terminal and git from the phone over the same channel, scanning the
   pairing key as a QR code, friendly names for paired phones, and push when a remote approval waits.
4. **Relay scale-out.** NATS fan-out between relay instances, per-workspace partitions, and op-log compaction
   into snapshots.
5. **End-to-end encryption (optional).** Encrypt op bodies per workspace so the relay only routes ciphertext;
   server-side search then moves to clients.
6. **More adapters.** A2A agent cards, CrewAI, OpenAI Agents SDK, Cursor CLI. (OpenCode connects over ACP with `opencode acp`.)
7. **Bundled local models (optional).** A llama.cpp sidecar with in-app model download, for machines with no
   local server.
8. **Thread virtualization.** Windowed rendering for missions with thousands of events.
9. **Settings UI.** Relay URL, keys (stored in the keychain), local model choice, theme (light tokens already exist).
10. **Robotics and GPUs.** Install `astrad` on a rented machine automatically (today it must already be there);
    stop a machine when its mission ends; meshes in the robot preview; live reward curves
    from a training run in the mission thread.
11. **Localisation.** The type stack already falls back to Noto Sans TC / PingFang TC; strings move to catalogs.
12. **Orchestration.** Auto-orchestration is built: a prompt and an optional spec start a mission, a decision
    model or the node's rules pick the topology, and the node seats the team. Next: re-deciding mid-mission when a
    stage fails, a swarm planner that sizes its own number of slices, per-workspace tuning of the confidence a
    decision needs, and decisions metered against Astra credit.
13. **Thermal design.** The fluid and heat solver (docs/THERMAL.md) is two-dimensional and lightens for
    temperature only. Next: a stiffness check so lightening can hold a structural limit too, buoyancy for
    natural convection, and a worker thread so long lightening runs do not share the UI thread.

## Store readiness

| Platform | Needs                                                          |
| -------- | -------------------------------------------------------------- |
| macOS    | Developer ID + notarization secrets (ad-hoc signed until then) |
| Windows  | Authenticode certificate                                       |
| Linux    | Done (deb, rpm, AppImage)                                      |
| iOS      | Apple team id, provisioning, App Store review                  |
| Android  | Release keystore, Play listing                                 |
