# Astra protocol

The contract shared by the Rust core (`crates/astra-protocol`) and the TypeScript client
(`packages/client`). JSON field names are **camelCase**, enum values are **camelCase strings**, and tagged
unions use a `type` field (entities use `kind`). Optional values are `null`, never omitted.

## Entities

Every entity has `kind` and `id`. Clients hold a normalized `State` with one map per kind.

| kind           | fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `person`       | `id, name, initials`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `repository`   | `id, name, source: github\|gitlab\|local, defaultBranch, path: string\|null, remoteUrl: string\|null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agent`        | `id, name, vendor, category: codingAgent\|harness\|protocol\|local, transport, adapter: Adapter\|null, runsOn: local\|server, nodeId: string\|null, commandPolicy: askMe\|askSteerers\|auto, status: connected\|settingUp\|notConnected\|offline, requiresNetwork: bool`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `mission`      | `id, number, title, shortName, goal, mode: split\|race, repoId, baseBranch, branch, status: draft\|working\|needsYou\|done\|merged, approvalPolicy: owner\|steerers, ownerId, nodeId: string\|null, stats: DiffStats\|null, createdAt, archivedAt: string\|null, topology: Topology\|null, decision: Decision\|null, spec: MissionSpec\|null, workMode: build\|plan\|chat` (see "Topologies and the decision")                                                                                                                                                                                                                                                                                                                    |
| `missionAgent` | `id, missionId, agentId, role: planner\|builder\|tester\|reviewer\|writer, enabled: bool, status: idle\|queued\|working\|needsYou\|done\|offline, statusDetail: string\|null, steeredBy: string\|null, task: string\|null, startedAt: string\|null, branch: string\|null, latest: LogLine[], agentTypeId: string\|null, workMode: build\|plan\|chat` (the custom agent type it was added as; what it may do, see [Work modes](#work-modes); a missing `workMode` reads as `build`)                                                                                                                                                                                                                                                |
| `task`         | `id, missionId, title, role, missionAgentId: string\|null, column: queued\|working\|needsYou\|done, note: string\|null, mergedBy: string\|null, approvalId: string\|null, order: number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `message`      | `id, missionId, author: Author, steering: string\|null, to: string\|null, body, plan: PlanStep[], log: LogLine[], approvalId: string\|null, at, side: string\|null` (the side thread it belongs to, `side-<ulid>` chosen by the client; `null` is the main thread)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `approval`     | `id, missionId, missionAgentId, prompt, command: string\|null, state: pending\|approved\|denied, decidedBy: string\|null, decidedAt: string\|null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `result`       | `id, missionId, label, missionAgentId, branch, stats: DiffStats, checks: passed\|failed\|pending\|none, reviewerPick: bool, diff: DiffFile[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `merge`        | `id, missionId, resultId: string\|null, into, stats: DiffStats, checks, approvedBy, note: string\|null, keptBranches: string[], at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `membership`   | `id` (= `"<missionId>:<personId>"`), `missionId, personId, access: owner\|steer\|watch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agentType`    | `id, name, role, agentId, instructions`: a custom agent type, a base role on a default agent (vendor or harness) with its own instructions. Clients put and delete them; a runner node adds `instructions` to the brief of every mission agent whose `agentTypeId` names it.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `node`         | `id, name, ownerId, platform, startedAt`: a runner node (the desktop app or `astrad`). Each runner node puts its own entry, as its own actor, every time it starts with the runtime on. `name` is the host name unless the node was given one (`astrad --name`); `ownerId` is the person it runs as. Clients list these as the places an agent can run (`agent.nodeId`).                                                                                                                                                                                                                                                                                                                                                          |
| `plan`         | `id` (= the person's id), `personId, tier: free\|pro, renewsAt: string\|null, cancelAtPeriodEnd: bool, level: sync\|pro\|max\|null, trialEndsAt: string\|null`: a person's Astra plan; `pro` is Astra Member (Sync US$10, Pro US$20 or Max US$100 a month, through Stripe, or the no-card trial), which unlocks syncing through the relay, remote access and monitoring. `level` is which membership (`null` on `free`; a plan from before levels reads as `null`, which clients take as `sync`); `trialEndsAt` is when the person's no-card trial ends or ended, kept after it. **Only the relay writes it** (actor `server`, see "Billing"); it rejects a pushed op that puts, patches or deletes a plan. No plan means `free`. |
| `skill`        | `id, name, description, instructions, enabled: bool`: named instructions every agent in the workspace gets in its brief (see "Skills"). Clients put, patch and delete them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mcpServer`    | `id, name, transport: McpTransport, enabled: bool`: an MCP server the workspace offers its agents (see "MCP servers"). Clients put, patch and delete them. `name` is what agents see the server as.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `note`         | `id, title, ownerId, createdAt, updatedAt`: a page of the workspace, not tied to a repository (see "Notes"). Clients put, patch and delete them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `noteBlock`    | `id, noteId, pos, body`: one top-level block of a note. Blocks sort by `pos` as plain strings, then by `id`; `body` is the block as JSON text.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `noteShare`    | `id, noteId, role: view\|comment\|edit, scope: public\|invite\|person, personId: string\|null, personName: string\|null, createdBy, createdAt`: access to one note for people outside the workspace (see "Sharing a note"). Clients write links; the relay writes `person` shares.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `noteComment`  | `id, noteId, blockId: string\|null, authorId, authorName, body, createdAt, resolved: bool`: a comment on a note or on one of its blocks, by a member or a guest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Value types:

- `Adapter` =
  `{type:"acp", command, args: string[]}` |
  `{type:"langgraph", endpoint, graph}` |
  `{type:"viorant", endpoint}` (your own agent hosted on Viorant: each turn is `POST {endpoint}/run` with
  `{"task"}`; the run key stays on the runner node as secret `viorant_run_key`) |
  `{type:"astraAgent", provider: auto|anthropic|openai|credit|cloud, model: string|null}` (Astra Agent, built
  into every runner node: see "Astra Agent". No key or address is part of it. A row written before the provider
  choice, `{type:"astraAgent"}`, reads as `provider: auto, model: null`) |
  `{type:"command", command, args: string[]}` |
  `{type:"builtin", provider: auto|cloud|local, model: string|null}` |
  An agent row written by an earlier version with `{type:"opencode", model}` (Astra Code, now removed) is read
  with `adapter: null`, and clients do not offer it. Connect OpenCode as an ACP agent (`opencode acp`) instead.
- `McpTransport` =
  `{type:"stdio", command, args: string[], env: McpValue[]}` |
  `{type:"http", url, headers: McpValue[]}`
- `McpValue` = `{name, value: string|null}`: one environment variable or header. `value: null` is a **secret**:
  each runner node supplies it from its own secret store, and it never enters an op.
- `Author` = `{type:"person", personId}` | `{type:"agent", missionAgentId}`
- `LogLine` = `{verb, target}`; `PlanStep` = `{text, state: done|active|pending}`
- `DiffStats` = `{files, additions, deletions}`
- `Topology` = `solo|pipeline|swarm|race|loop`
- `Decision` = `{state: pending|review|decided, source: jev|rules|person, topology: Topology|null,
confidence: number|null, probabilities: {topology, p}[], size: number|null, risk: number|null,
needsTests: number|null, model: string|null, decidedBy: string|null, decidedAt: string|null}`. Every number is
  a whole percent, 0 to 100, so the Rust and TypeScript halves hold equal values.
- `MissionSpec` = `{doneWhen: string[], constraints: string[]}`
- `DiffFile` = `{path, lines: {kind: ctx|add|del, text}[]}`
- Timestamps are RFC 3339 UTC strings.

`State` = `{ workspaceId, me, people, repositories, agents, missions, missionAgents, tasks, messages,
approvals, results, merges, memberships, agentTypes, nodes, plans, skills, mcpServers, notes, noteBlocks, noteShares, noteComments, presence }`. Each entity map is `Record<id, Entity>`.
`presence` is `Presence[]`, where `Presence` = `{personId, missionId: string|null, activity, at}`. Presence is
ephemeral: it's relayed but never stored in the op log.

## Ops

All changes are ops. An op is `{id, hlc, actor, body}`:

- `id`: a ULID.
- `hlc`: a hybrid logical clock string `"<ms 16 digits>:<counter 6 digits>:<nodeId>"`, so string order is
  causal order.
- `actor`: the personId or nodeId that made the op.

| body `type`     | fields                               | semantics                                                                                               |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `put`           | `entity`                             | Create or replace. Last writer wins by `hlc` per entity.                                                |
| `patch`         | `entityKind, id, fields`             | Last writer wins **per field** by `hlc`. Ignored if the entity is unknown.                              |
| `delete`        | `entityKind, id`                     | Tombstone (see visibility below).                                                                       |
| `command`       | `node, command`                      | A side effect addressed to runner node `node`. Executed **exactly once** by that node (dedup by op id). |
| `commandResult` | `commandOp, ok, error: string\|null` | Appended by the node after it executes a command.                                                       |

**Visibility after deletes.** A deleted entity keeps its last data and field clocks, hidden. Later ops still
update those hidden fields by the same last-writer-wins rule. An entity is visible when it has no tombstone, or
when its newest field clock is newer than the tombstone. So a write that is concurrent with a delete but newer
than it revives the entity, whatever order the two arrive in. A put older than a tombstone is recorded hidden. The
Rust reducer also ignores a write that would make the entity invalid. Both reducers are checked against every
causal arrival order of `fixtures/ops-conformance.json`.

`Command` (tagged by `type`):

- `startMission{missionId}`
- `approve{approvalId}`, `deny{approvalId}`
- `sendMessage{missionId, to: string|null, body, side: string|null}`: `side` set asks a side question (see below)
- `takeSteering{missionAgentId}`, `releaseSteering{missionAgentId}`
- `pause{missionAgentId}`, `resume{missionAgentId}`
- `merge{resultId}`
- `connectAgent{agentId}`, `testAgent{agentId}`, `disconnectAgent{agentId}`
- `switchAgent{missionAgentId, agentId}`: run that role on another connected agent (vendor or harness)
- `setWorkMode{missionAgentId, workMode}`: let an agent build, or keep it to planning or chat (read-only)
- `addAgent{missionAgentId}`, `removeAgent{missionAgentId}`: add a role to a mission or take one off
- `setTopology{missionId, topology}`: choose how a mission's agents are organised, while its decision waits for a person
- `archiveMission{missionId, archived: bool}`, `deleteMission{missionId}`: owner only

A client creates a mission by issuing `put` ops for the mission and its memberships, then a `startMission`
command. It puts missionAgents too only when a person made the team by hand; otherwise the runner node seats the
team (see "Topologies and the decision"). A mission runs on one runner node (`mission.nodeId`): by default, the
node its first enabled agent runs on, or, with no team yet, the node of the first connected agent. A client may
name another one, as the desktop app does while it works on an SSH host or a codespace: that host's node, with a
repository whose `path` is a folder on that host.

**Attaching an agent to a runner node.** `agent.nodeId` says which runner node runs an agent, and every command
about the agent (`connectAgent`, `testAgent`, `disconnectAgent`) is addressed to that node. To move an agent to another node (say
`astrad` on a server), a client puts the agent with the new `nodeId` and sends `connectAgent` to that node.
`runsOn` is `local` when the node is the client's own (the desktop app) and `server` otherwise.

### Rules for runner nodes

- **Authorization.**
  - Approvals and merges may be decided by the mission owner. Members with `steer` access may also decide them
    when the mission's `approvalPolicy` is `steerers`, or when the agent's `commandPolicy` is `askSteerers`.
  - `sendMessage`, `takeSteering`, `switchAgent`, `setWorkMode`, `setTopology`, `addAgent` and `removeAgent` need
    owner or steer access.
  - `sendMessage` with `to` set also needs the agent's steering lock; the node takes it implicitly when it is free. A side
    question (`side` set) needs no lock and takes none.
  - The runner checks the command actor against its local person ID (`State.me`). Only that person can
    connect, test, disconnect, pause, resume, add or switch an agent, ask a side question or restart a stopped
    session via `sendMessage`. Teammates with steering access can still message an active session.
  - Both `startMission` and `setTopology` require the actor to own the mission and the runner. For a headless
    runner, set `--me` or `ASTRA_ME` to the signed-in person ID. The default is the node ID.
  - These checks run on the node. Workspace members can still write shared agent, skill and MCP settings.
    Review shared settings before running work. The client and mock are not authorization boundaries.
- **Only a connected agent runs.** A node starts no session for an agent whose `status` is `notConnected`:
  `startMission` and a `sendMessage` that would restart it are rejected with
  `<name> is not connected. Connect it again, or switch this role to another agent`, and a side question to it is
  answered by the built-in model.
- **Identity.** The relay checks every pushed op against the signed-in person. A `command` must be authored by
  that person; any other op by that person or by the connection's own node id (so a runner node writes its
  `node` entity as itself). Presence is rewritten to that person. Runner nodes sign in to the relay with a person's session; there is no separate node identity yet.
- **IDs the node creates:**
  - approvals: `ap-<ulid>`
  - messages: `msg-<ulid>`
  - side threads are named by the client: `side-<ulid>` (a `message.side` and `sendMessage.side`)
  - tasks: `t-<ulid>`; the task that asks a person to choose a topology is `t-<missionId>-topology`
  - the missionAgents of a team it seats: `<missionId>-ma-<i>`, in running order
  - results: `res-<missionId>` (split) or `res-<missionId>-<a|b…>` (race)
  - merge: the merge id is the mission id
- **Failures.** A mission that stops on an error goes to `needsYou`, with an agent message
  `The mission stopped: …`.
- **Agent ↔ approval mapping.** An agent permission request becomes an `approval` put plus a missionAgent patch
  `status: needsYou`. The decision resumes or cancels the agent.

### Who writes what

| command            | client writes                                                                                                                                                                                                                           | node writes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sendMessage`      | The `message` put, `author.type = person` (with `side` set for a side question)                                                                                                                                                         | Delivers `body` to the target agent, or to every enabled agent when `to` is null; writes no duplicate message. If `to` is set and free, patches `steeredBy = actor`; if someone else holds it, rejects. An agent that is not running (it finished, failed, or its node restarted) is started again in its worktree with its role's brief and `body`; with `to` null and nobody running, every enabled `idle` agent is. A worktree that is no longer on disk is made again on the agent's branch first (a race's reviewer works in a plain directory), patching the missionAgent `branch` if it had none. Rejects the restart on a `merged` mission: its worktrees were removed and nothing could be merged again. When a restarted agent's turn ends, the node patches it back to `done`; if the mission already has a `result` on the agent's branch, what the turn changed is committed there and the result's `stats` and `diff` are patched (and the mission's `stats`, when it is the mission's branch), so a later `merge` takes it. **With `side` set** (a side question, which never interrupts the mission): the same checks, and `to`, when set, must be an agent of the mission. Nothing is delivered to any agent, no agent is started or resumed, and `steeredBy` is not touched. The answering agent is `to`, else the planner, else the first enabled agent. The node asks it through its own adapter, in a separate one-shot session that never touches its live one, with the mission's context (goal, agents, the recent main thread and this side thread so far): the session works in a throwaway snapshot of the agent's branch (its last commit; else the mission's branch, else the base branch; an empty directory when none is on this node), which is removed afterwards, and every command and permission request in it is refused without creating an `approval`. A built-in agent, or one whose session fails to start, fails, gives no answer or times out, is answered instead by one call to the built-in model without tools. The node then writes one agent `message` in the same side thread: `side` = the command's, author = the answering agent; `steering`, `to` and `approvalId` null, no plan or log. When neither can answer, that reply says it can't answer and why. Side replies never patch a missionAgent. Clients show side messages only in the side panel, never in the main thread. |
| `approve` / `deny` | Only the command                                                                                                                                                                                                                        | Patches the approval (`state, decidedBy, decidedAt`) and the missionAgent status (`working`/`idle`). The linked task goes to `working` on approve, or to `done` with note `Denied by <actor>` on deny. Then the node resumes or cancels the agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `merge`            | Only the command                                                                                                                                                                                                                        | Writes the `merge` entity (`id = missionId`), patches mission `status = merged`, and patches the linked `needsYou` task to `done` with `mergedBy`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `startMission`     | Mission put (`status = draft`, `number = max + 1`, `topology = null`, `decision` pending, or a person's decision), memberships, and missionAgents (`queued`) only for a team made by hand                                               | Decides the topology if the decision is pending, puts the missionAgents of the team it seats, and patches `decision`, `topology` and `mode`; a decision in `review` stops there (`status = needsYou`). Then patches mission `status = working` and writes tasks/messages as agents run. Agent messages use `author.type = agent`; plans go in `plan`, edits and commands in `log` (`verb` = edit\|run\|read). `missionAgent.latest` keeps the last 3 log lines.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `setTopology`      | Only the command                                                                                                                                                                                                                        | Rejects it unless the mission's decision is in `review`. Patches `decision` (`state = decided`, `source = person`, `decidedBy`), closes the topology task, seats the team and starts the mission.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `switchAgent`      | Only the command                                                                                                                                                                                                                        | Rejects an unknown agent, one without an adapter, one that isn't `connected`, or a merged mission. Patches the missionAgent `agentId` and `statusDetail = switched from <old name>`. A running session is cancelled; if the agent was mid-task the task is handed to the new agent in the same worktree, so the mission carries on. An agent that has not started yet just starts on the new one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `setWorkMode`      | Only the command                                                                                                                                                                                                                        | Rejects an unknown agent, and merged or archived missions. Patches the missionAgent `workMode` when it changes; nothing restarts. The agent's next turn is briefed in the new mode, and from the moment of the patch its node refuses the agent's edits and commands in `plan` and `chat` (see [Work modes](#work-modes)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `addAgent`         | The missionAgent put (`status = queued`, `enabled = true`)                                                                                                                                                                              | Nothing more for a `draft` mission: `startMission` picks it up. On a split mission under way, starts it in the mission worktree (made again on the mission branch if it is no longer on disk) with its role's brief. Rejects builders for races and swarms that have started, merged missions, and agents that aren't connected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `removeAgent`      | Only the command                                                                                                                                                                                                                        | Patches the missionAgent `enabled = false, status = done, statusDetail = removed, steeredBy = null` and stops its session; a task it was on closes with note `Removed from the mission` and the mission carries on. The entity stays, so its messages keep their author. Rejects removing the last enabled agent, or one with a pending approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `archiveMission`   | Only the command                                                                                                                                                                                                                        | Owner only. Archiving patches `archivedAt = now` (and `status = needsYou` if it was `working`), denies pending approvals, stops running agents (`status = idle, statusDetail = stopped: archived`) and stops the mission's run without a failure message. An archived mission rejects `startMission`, `sendMessage`, `switchAgent`, `addAgent` and `removeAgent`. `archived = false` patches `archivedAt = null`; agents restart when messaged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `connectAgent`     | The whole agent as a `put` (its setup, `nodeId`, `status = settingUp`), not a patch: a catalog agent may exist only in this client's store, and a patch of an entity the relay never saw is ignored everywhere else                     | Checks the agent for real with its adapter, short of a session or a run (`crate::probe`): an ACP agent is started in a scratch folder and must answer the `initialize` handshake within 120 s; a plain command must exist and be executable; a LangGraph server must answer `/ok` and know the graph; a Viorant agent must answer without a server error (never `/run`); Astra Agent asks the relay (`GET /v1/agent`), which starts no run. HTTP checks time out after 10 s and are tried again twice after a passing failure (timeout, refused connection, 502–504). Then patches `status` (`connected` or `notConnected`) and, when connected, `nodeId` = itself. A failure's `error` is a sentence that says what to change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `testAgent`        | Only the command                                                                                                                                                                                                                        | The same check as `connectAgent`, on the agent as it is. A pass patches `status = connected`. A failure on an agent that was `connected` or `offline` patches `status = offline` (its setup stays; the next passing test or connect brings it back), otherwise `notConnected`. An agent disconnected while the check ran is left as it is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `disconnectAgent`  | A patch of the agent `status = notConnected` (so every node stops starting it at once, even while the agent's own node is offline), then the command to the agent's node and to the node of every mission under way that uses the agent | Patches the agent `status = notConnected`; `nodeId` and the rest of its setup stay, so it can be connected again. Then, for each mission agent on it that this node is running or shows as `working`/`needsYou`: denies its pending approvals (`decidedBy` = the actor), stops its session, closes its open task with note `Stopped: <agent> was disconnected`, patches it `status = idle, statusDetail = stopped: agent disconnected`, and writes one agent message saying so. A split mission whose run this ends goes to `needsYou` without a `The mission stopped` message; a race carries on with its other builders. The missions stay: a person switches the role to another agent (`switchAgent`) or connects this one again, then sends a message. Running it again changes nothing more.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `deleteMission`    | Only the command                                                                                                                                                                                                                        | Owner only. Stops everything as `archiveMission` does, removes the mission's worktrees (its branches stay in the repository), then deletes the mission and its missionAgents, tasks, messages, approvals, results, merge and memberships.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Topologies and the decision

A mission's **topology** is how its agents are organised. There are five:

| `topology` | Shape                                                                                          | `mode`  |
| ---------- | ---------------------------------------------------------------------------------------------- | ------- |
| `solo`     | One builder does the whole goal                                                                | `split` |
| `pipeline` | Planner, builder, tester, reviewer, one after another on the mission branch                    | `split` |
| `swarm`    | A planner cuts the goal into slices; builders take one each, in parallel; the node merges them | `split` |
| `race`     | Builders attempt the whole goal on their own branches; a reviewer picks one                    | `race`  |
| `loop`     | A builder and a reviewer go rounds (at most 3) until the review ends `Verdict: pass`           | `split` |

`mission.mode` is kept for clients from before topologies and is always the one in the table. A mission with
`topology: null` is from before them, or not yet decided: read it as `race` when `mode` is `race`, else `solo`
with one enabled agent and `pipeline` with more (`@astra/client` `topologyOf`).

**The decision.** `mission.decision` records who chose the topology and how sure they were.

- A person names it: the client puts `decision: {state: decided, source: person, topology, decidedBy, decidedAt}`
  with no odds. A team made by hand with no topology named is `solo` for one agent and `pipeline` for more.
- Otherwise the client puts `decision: {state: pending, source: jev|rules}` and no missionAgents. On
  `startMission` the node decides. For `jev` it asks its relay (`POST /v1/decisions`, below); if the relay cannot
  answer (not signed in, no membership, not configured, any error), or for `rules`, it uses the rules: a
  deterministic scorer over the prompt that exists in `crates/astra-protocol/src/decision.rs` and
  `packages/client/src/decision.ts` and is pinned by `fixtures/decision-conformance.json`.
- A `jev` answer with `confidence` under 50 is not acted on. The node patches `decision.state = review`, sets the
  mission to `needsYou` and puts the task `t-<missionId>-topology` ("Choose how to run this"). `startMission` is
  then refused with `choose how to run this mission first` until a person sends `setTopology`. The rules never
  ask.

`probabilities` holds all five topologies with whole percents that sum to 100, most likely first. `size`, `risk`
and `needsTests` are the signals that shape the team.

**The team.** For a decided mission with no missionAgents the node seats one: the roles the topology needs
(`roles_for`: a pipeline gets a planner for a larger goal, a tester when tests are worth having and a reviewer
when it is risky; a swarm two builders, three for a very large goal; a race two or three builders and a reviewer)
on the agents connected to that node, each role on the agent whose name suits it best, one agent holding several
roles when there are few. It puts them as `<missionId>-ma-<i>` in running order,
each in the mission's `workMode`. With no connected agent the command is refused: `no agent is connected on this
computer. Connect one in Agents, then start the mission again`.

**The spec.** `mission.spec` is the part of the prompt under `Done when:` and `Constraints:` (also `Must not:`,
and `- [ ]` checklists), parsed by the client (`parseMissionSpec`); `mission.goal` is the rest. The node adds both
lists to every brief, and tells a loop's reviewer to check each "done when" line.

**Swarm.** The planner's reply is read for lines `Slice A: …`, `Slice B: …`; a missing slice falls back to the
whole goal. Builders work in their own worktrees on `<branch>-<a|b…>`, the node commits each and merges them into
the mission branch in order, then the tester and reviewer run on the merged tree and one result is written. A
slice that conflicts stops the mission: `slice B conflicts with the slices merged before it`. A swarm's builders
are fixed once it starts.

**Loop.** The reviewer is asked to end its reply `Verdict: pass` or `Verdict: changes`; the last verdict in the
reply counts, and a reply with none ends the loop. On `changes` the builder gets the review as its next brief. After 3 rounds the result is written anyway, and its
task carries the note `The reviewer still asks for changes after 3 rounds`.

### Decisions (relay HTTP API)

The relay holds Astra's own TypeSafe key (`ASTRA_TYPESAFE_API_KEY`) and asks the decision model, TypeSafe's Jev on
TypeSafe's own API, at the address fixed in `crates/astra-server/src/decide.rs`. The key appears in
no op, entity, client, runner node, reply or log; the relay sends it to that address only and follows no
redirect. The relay writes the questions itself (one choice over the five topologies, two scores, one yes/no), so
a caller supplies a prompt and nothing else. Without the key the feature is off. It comes with Astra Member, the
free trial included, on the same terms as Astra Agent.

| Request                                                                        | Response                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/decisions` (bearer session)                                           | `200 {enabled: true}`: this person may ask here. Asks nothing. `401 {error: "unauthorized"}`; `403 {error: "proRequired"}`; `503 {error: "notConfigured"}`                                                                                                                                                                                                                                     |
| `POST /v1/decisions` (bearer session, `{goal, doneWhen, constraints, agents}`) | `200 {topology, confidence, probabilities, size, risk, needsTests, model}`, in whole percent. `400 {error: "badRequest"}` (no goal, a goal over 16 KiB, more than 24 lines in a list); `401`, `403`, `503` as above; `429 {error: "rateLimited" \| "dailyLimit"}`; `502 {error: "upstream", status}`, `{error: "badReply"}` or `{error: "unreachable"}`; `504 {error: "timeout"}` (15 seconds) |

- **Who sends.** The runner node, with the session of the person signed in on it, for a mission whose decision
  is `pending` with `source: jev`. `GET /v1/credit/offer` carries `decisions: true` where a client may offer it.
- **What leaves the machine.** The mission's goal, its "done when" and constraint lines and the number of
  connected agents. No code, file names or repository names. A client that offers Jev says so where the mission is
  started, and offers the rules instead.
- **Strict reading.** An option that is not a topology, odds that are missing or a refusal is a `502 badReply`,
  never a guess; the node then decides by the rules.
- **Limits.** One person may ask 20 times a minute. `ASTRA_DECISIONS_DAILY` caps the decisions all people
  together ask for in a UTC day. Decisions are not counted against Astra credit. Prompts and answers pass through
  and are never logged or stored.

### Astra Agent's model router and context manager

The same decision model, key, gate and limits (each question counts as one decision) answer two more questions
for Astra Agent. As with topologies, the relay writes the questions; a caller sends only the fields below, and
any other field is `400 badRequest`.

| Request                                                                              | Response                                                                                                                                     |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/agent/model` (bearer session, `{task}`)                                    | `200 {model, confidence, decidedBy}`: `model` is `claude-haiku-5-5`, `claude-sonnet-5-5` or `claude-opus-5-5`; `confidence` in whole percent |
| `POST /v1/agent/compact` (bearer session, `{task, contextPercent, lastStep, steps}`) | `200 {compact, p, decidedBy}`: `p` is the yes in whole percent, and `compact` is `p >= 50`                                                   |

Errors are those of `POST /v1/decisions`. `task` is at most 16 KiB, `lastStep` (an activity line such as
`edit src/x.rs`, or `null`) at most 600 bytes, and `contextPercent` 0 to 100.

- **Model.** On Claude (the person's Anthropic key, or credit) with `model: null`, the runner asks before every
  turn, with that turn's prompt, and runs the step on the answer: Haiku for a mechanical step, Sonnet for ordinary
  work, Opus for hard reasoning. The step's log starts with `using <what pays> · <model> · Jev <confidence>%`.
  With no answer (not a member, not offered here, an error) the default model runs, and nothing is shown.
- **Compaction.** Before each model call after the first, the runner estimates the conversation at three bytes
  to a token, against a 200,000-token window. Below 50% it never compacts; at 85% or more it always does. In
  between it asks `POST /v1/agent/compact`, at most once for every ten points the context grows, and compacts on
  a yes. Compacting asks the model for a summary of the work so far (no tool runs) and replaces the conversation
  with the task and that summary; the step's log gets `compact context <before>% → <after>%`. Without a relay,
  the runner compacts at the hard limit only, and so does Astra local.

## Skills

A `skill` is text, so it reaches an agent the one way every adapter shares: its brief. When a runner node starts
a turn it appends the workspace's enabled skills to the brief, after the role's brief and before a custom agent
type's instructions:

```
Skills for this workspace. Follow a skill whenever its description fits what you are doing.

## <name>
When to use: <description>        (left out when the description is empty)
<instructions>
```

- Skills with an empty name or empty instructions are skipped. The order is by name, then id.
- **Size limits**, in UTF-8 bytes: one skill's instructions are cut at 8,000; a brief carries at most 24,000 of
  them. A skill that no longer fits is not loaded, and the brief ends with
  `Not loaded (over the size limit): <names>`. `@astra/client` `skillsLoad` applies the same rule, so the UI shows
  what will load.
- Side questions get no skills. A message delivered to a session that is already running is delivered as typed
  (after the work-mode note below, if any); skills are in the briefs that start or restart a turn.

## Work modes

A missionAgent's `workMode` says what it may do with its worktree. Clients set it when they put the agent and
change it with `setWorkMode`. `mission.workMode` is the mode a whole mission starts in: the node gives it to every
agent of a team it seats.

| `workMode` | The agent                                                         |
| ---------- | ----------------------------------------------------------------- |
| `build`    | Edits files and runs commands, as its `commandPolicy` allows      |
| `plan`     | Reads the code and answers with a plan; changes nothing           |
| `chat`     | Answers in conversation, reading files only to answer; no changes |

In `plan` and `chat` the runner node:

- puts a short note before every brief and every delivered message (`[Astra: plan only] …`,
  `[Astra: chat only] …`) that tells the agent not to change anything;
- refuses, without creating an `approval` or asking anyone, every permission request, file write
  (`fs/write_text_file`) and terminal of an ACP session, and every writing tool (`write_file`, `edit_file`,
  `simulate`, `simulate_thermal`) and command of the built-in agent, whatever the agent's `commandPolicy`. It
  reads the mode at each request, so a change applies within a running turn. A refused permission request is
  logged on the agent as `refused (read-only): <prompt>`.

Adapters that run their own tools (plain commands, LangGraph, Viorant, Astra Agent) get the note only.

Clients offer the mode as `/plan`, `/chat` and `/build` in the mission composer. A message that starts with one
(optionally after `@role` mentions, which name every agent in that role) sets the mode of the agents it names,
else of the message's target, else of every enabled agent, then sends what follows the command to the same
agents. `@astra/client` `missionWorkMode` gives the mode every enabled agent shares, and a new agent added with
`addAgent` starts in it.

## Mission Control

The commander is the built-in Astra Agent of a person's own runner node, asked how all of their missions stand. Its
conversations add no entity and no command, so a node or client from before them keeps syncing: they are `message`
entities and `sendMessage` commands under a reserved mission id.

- `missionId` is `mission-control`, which names no mission. Clients never list it as one.
- `side` is the conversation (`side-<ulid>`, chosen by the client). It is required.
- `to` is the id of the _mission_ the person had chosen while asking, or null for all of them. (On every other
  message it is a missionAgent.)
- A question's author is the person. An answer's is `{type:"agent", missionAgentId:"commander"}`, which names no
  missionAgent; its `log` starts with `{verb:"using", target}`, what Astra Agent ran on.

The client puts the question and sends the command to the person's own node (this computer's, else the one of
theirs that started last). The node:

- answers only its owner, since an answer spends their key or credit, and rejects anyone else by command result;
- runs one Astra Agent call without tools, on the provider and model Astra Agent is set to there ("Astra Agent",
  below) and never on another vendor's agent. The call reads a briefing made from the synced state: missions, their
  agents, tickets (`task`), pending approvals, results, merges and recent messages, and the conversation so far;
- writes one answer in the same conversation. When Astra Agent can't answer, that message says why.

The commander only reads: it starts, steers, approves and merges nothing. Answers name missions as `#014`, which
clients turn into links. A node from before Mission Control rejects the command with
`unknown or archived mission mission-control`, which clients show as a request to update that computer. Messages
sync like any other, so members of a shared workspace can read them.

## Issues

A mission that works on an issue of GitHub, Linear, Jira or Asana has the issue's address in its `goal`: on a line
that starts with `Issue: `, else the first such address in the text (`missionIssue` in `@astra/client`). There is no
entity or field for it, so older clients and nodes are unaffected. Issues themselves, and trackers' keys, are never
ops.

## MCP servers

An `mcpServer` is handed to agent sessions that take MCP servers: those spoken to over ACP (the `acp`
adapter, and `command` adapters that start an ACP server). LangGraph, Viorant, Astra Agent, plain commands and the
built-in agent get none.
When a session starts, the node sends Astra's own server (`astra-thermal`, when the host serves it) and then the
workspace's enabled servers, by name, as the `mcpServers` of ACP `session/new`:

- `stdio` → `{name, command, args, env: [{name, value}]}`; `command` is resolved to an absolute path on the node.
- `http` → `{type: "http", name, url, headers: [{name, value}]}`, only to an agent whose `initialize` answer has
  `agentCapabilities.mcpCapabilities.http: true`.

A server is **left out** (with one line in the mission agent's log, never a value) when: it has no name, the
name is `astra-thermal` or another server's; its command is not on the node's `PATH`; its URL is not `http(s)`; a
secret header would go over plain `http` to anything but this machine; the agent does not take HTTP servers; or a
secret has no value on this node.

**Secrets and the trust model.** Any workspace member can write an `mcpServer`, so nothing in it is a secret and
a node never hands one over blindly:

- A secret's value lives only in a node's secret store (the desktop app's keychain; `ASTRA_SECRET_<NAME>` for
  `astrad`), under the name `mcp_<fp16>_<var>`: `<fp16>` is the first 16 hex digits of the transport's
  **fingerprint**, and `<var>` the variable or header name lowercased with anything but `a-z0-9` as `_`.
- The fingerprint is the lowercase hex SHA-256 of the transport as compact JSON:
  `["stdio", command, [args…], [[name, value]…]]` or `["http", url, [[name, value]…]]`.
- So a value typed for one command line or URL is never given to another: when anyone edits the command, an
  argument, the URL or any variable, the name changes, the server is left out on that node, and the value has to
  be typed again by someone who sees what it now goes to. `fixtures/mcp-conformance.json` pins fingerprints and
  names for both implementations.
- A stdio server's command is chosen by a workspace member and runs on the runner node with the agent's access,
  exactly like an agent's own `command` (see SR-03 in `docs/SECURITY-REVIEW.md`): share a workspace only with
  people you would let run commands on your runner nodes.

## Plugins

A plugin is one JSON file that adds skills, agent types and MCP servers together and takes them away together.
`@astra/client` `plugins.ts` reads the file; [PLUGINS.md](PLUGINS.md) describes it for people writing one.

Plugins add **no entity kind and no command**. A node, phone or relay that meets a kind it doesn't know can't decode
the frame it came in, so a new kind would stop every older app in the workspace from syncing. Everything is an entity
that older versions already read:

- Each part is an ordinary `skill`, `agentType` or `mcpServer` with a fixed id,
  `plugin:<pluginId>:<kind>:<partId>`. Installing twice, or on two devices at once, gives one copy.
- The plugin itself is recorded as a `skill` with the id `plugin:<pluginId>`, `enabled: false`, and the checked file
  as JSON in `instructions`. It is off, so no runner node of any version puts it in a brief. Clients don't list it
  as a skill; one from before plugins shows it as `Plugin: <name>`, off.
- Installing and updating is one batch: deletes for parts the new version no longer has, a `put` for each part, then
  the record. An update keeps whether a skill or server is on, and the agent an agent type runs on.
- Removing deletes the parts and the record.

Runner nodes treat a plugin's parts like any others, so the size limits for skills and the trust model for MCP
servers apply unchanged.

## Notes

A note is a page for ideas, plans and specs. It belongs to the workspace, not to a repository, so it is the same
in every repository and on every device, and it syncs like everything else: written locally first, sent when the
relay is reachable. Writing notes is part of Astra Member (every level, from Sync); clients refuse the writes for
anyone else, and reading and exporting are never refused.

- **One entity per block.** A `note` holds the title; each top-level block is its own `noteBlock`. Two people
  editing different blocks both keep their work, and two people editing the same block resolve per field, last
  writer wins, as everywhere.
- **Order.** `pos` is a string of `0-9A-Za-z` that sorts as plain bytes. A block placed between two others gets a
  key between theirs (`posBetween` in `packages/client/src/notes.ts`), so a move or an insert writes one block.
  Equal keys (two devices inserting at the same place) sort by `id`.
- **Body.** `body` is JSON text of one node, `{type, attrs?, content?, marks?, text?}`, in the shape ProseMirror
  uses. Readers accept only the node types, marks and attributes they know and show anything else as plain text
  (`parseBlock`): links are `http`, `https` or `mailto`; a picture is an embedded raster `data:` URL; an `embed`
  is `{kind: web|youtube|pdf, src, title}` where `src` is an `https` address, a YouTube video id, or a
  `data:application/pdf` URL. Nothing in a body is fetched or run on reading it: a web or video embed loads only
  when the reader asks for it, in a sandboxed frame.
- **Size.** A body is at most 3,000,000 characters; clients shrink pictures before embedding them and refuse a
  larger block rather than store it.
- **Writing.** Clients write only what changed: a put for a new block, a patch of `body` and/or `pos`, a delete,
  and a patch of the note's `updatedAt`. Opening a note writes nothing. Deleting a note deletes its blocks,
  shares and comments.

## Sharing a note (relay HTTP API)

A member shares one note with people outside the workspace by putting a `noteShare`: an op like any other, so a
link can be made offline and works once it has synced. Whoever opens it is a **guest**: they never join the
workspace or its sync socket. The relay shows them that one note and takes their ops after checking each against
their role.

| scope    | who it lets in                                           | `id`                                              |
| -------- | -------------------------------------------------------- | ------------------------------------------------- |
| `public` | anyone with the link; reading needs no account           | `ns-<32 hex>`: 128 random bits, the link's secret |
| `invite` | anyone who signs in with the link, each recorded by name | the same                                          |
| `person` | one signed-in person an `invite` link let in             | `ns-<noteId>-<personId>`, written by the relay    |

| role      | may                                                                             |
| --------- | ------------------------------------------------------------------------------- |
| `view`    | read the note                                                                   |
| `comment` | also read comments, add their own, and edit, resolve or delete their own        |
| `edit`    | also change the note's title and blocks, and resolve or delete anyone's comment |

A note has at most one link (`public` or `invite`); a member changes its scope or role with a patch and turns it
off with a delete. A link's **code** is `<shareId>~<noteId>~<workspaceId>`, and the web app opens
`<web app>/?astraNote=<code>` as that note alone.

| Request                                                    | Response                                                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/shared/note?code=&after=` (bearer token optional) | `200 {role, signInFor: role\|null, me: Person\|null, cursor, unchanged, note, blocks, comments}`; `401 {error: "signInRequired"}`; `404 {error: "notFound"}` |
| `POST /v1/shared/note/ops` `{code, ops}` (bearer token)    | `200 {cursor}`; `403 {error: "forbidden"}`; `401 {error: "signInRequired"}`; `404 {error: "notFound"}`; `413 {error: "tooManyOps"}` (more than 200)          |

- **Who you are decides the role.** Not signed in: a `public` link reads as `view`, and `signInFor` says what
  signing in would give when that is more. Signed in: the link's role; or the role of your own `person` share,
  whichever is more with a `public` link. A member of the note's workspace always gets `edit`. Commenting and
  editing always need an account, so every op has an author.
- **An `invite` link records who opens it.** The first signed-in read appends, as `server`, a `person` share with
  the link's role and the person's name. Members can change that role or delete the share. A person share keeps
  working after the link is turned off; while the link is on, someone removed can open it again, so turning the
  link off is how to keep them out. A relay started with `ASTRA_DISABLE_INVITES=1` refuses to record anyone
  (`403 {error: "invitesDisabled"}`); `public` links still open.
- **Reading.** `blocks` are in order; `comments` is empty for `view`. Shares are never shown to a guest.
  `cursor` moves whenever the note, its blocks, shares or comments change; passing it back as `after` answers
  `{unchanged: true}` without the note, which is how a guest's page stays current (it asks every few seconds).
- **Writing.** Each op must be one the role allows, about this note: a put, patch (`pos`, `body`) or delete of
  one of its blocks and a patch of its `title`/`updatedAt` for `edit`; a `noteComment` put with the caller as
  `authorId`, and patches (`body`, `resolved`) and deletes as the table says. A block or comment of another note
  can't be reached, even by an id that exists. One op that isn't allowed refuses the whole request and nothing
  is written. Accepted ops are stamped by the relay (its clock, the caller as `actor`, the client's op id) and
  appended to the workspace's log, so members see them live.
- **Unknown and turned-off links look the same** (`404 notFound`), whether the secret, the note or the workspace
  is wrong.
- The relay reduces a workspace's notes from its op log on demand and keeps them in process, like fan-out.

## Sync wire protocol

WebSocket at `/v1/sync`. Frames are MessagePack by default; JSON with `?format=json`. Frames are tagged by `t`.

| direction       | frames                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| client → server | `{t:"hello", workspaceId, nodeId, cursor, token}`, `{t:"push", ops}`, `{t:"presence", presence}`                        |
| server → client | `{t:"welcome", cursor}`, `{t:"ops", ops, cursor}`, `{t:"ack", ids}`, `{t:"presence", presence}`, `{t:"error", message}` |

- `cursor` is the server's per-workspace sequence number.
- On `hello` the server sends `welcome{cursor: head}`, then replays every op after the client's cursor in
  `ops` frames. Each frame's `cursor` is the sequence number of its last op.
- Pushed ops are deduplicated by `id`, echoed to the pusher as `ops`, then acknowledged with `ack`.
- A runner node receives `command` ops addressed to it; commands for a node that is offline stay in the log
  until it reconnects.
- `presence` frames carry `Presence[]` both ways. Client → server replaces that connection's entries; server →
  client is the whole workspace.
- A node's local cursor (`snapshot().cursor`, `astra://ops`) is its local op-log sequence, not the relay's.
- **Scaling limit.** Live fan-out reaches only sockets on the same relay instance; sequence numbers stay correct
  across instances. Run one relay instance until NATS or Postgres `LISTEN/NOTIFY` fan-out lands.

The same protocol runs over the LAN: a phone talks directly to a desktop node over a Noise-encrypted WebSocket
after QR pairing. Remote access runs it through the relay, still encrypted end to end (see "Remote access").

## Local API (Tauri and LAN)

| call                         | returns / does                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot()`                 | `{state, cursor}`                                                                                                                                          |
| `apply(ops)`                 | Appends ops locally and syncs them.                                                                                                                        |
| event `astra://ops`          | `{ops, cursor}`                                                                                                                                            |
| event `astra://presence`     | `Presence[]`                                                                                                                                               |
| event `astra://connectivity` | `{online, relay: connected\|disconnected\|disabled\|proRequired}` (`proRequired`: the relay syncs only for Astra Members, see "Sync is for Astra Members") |

Clients reduce ops into `State` with the same rules in Rust and TypeScript. `fixtures/ops-conformance.json`
holds shared cases that both implementations must pass.

## Auth (relay HTTP API)

JSON, camelCase. The relay runs GitHub's OAuth **redirect flow** (it keeps the client secret) and proxies the
GitHub/GitLab **device flow**, because the providers' device endpoints don't allow browser CORS. The provider's
access token is used once to read the profile and then discarded.

| Request                                                                  | Response                                                                                                                                                                                                         |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/auth/device/start` `{provider: github\|gitlab}`                | `200 {deviceCode, userCode, verificationUri, verificationUriComplete: string\|null, interval, expiresIn}`; `503 {error: "notConfigured" \| "deviceFlowDisabled" \| "badClientId"}`; `400 {error: "badProvider"}` |
| `POST /v1/auth/device/poll` `{provider, deviceCode}`                     | `200 {status: "pending"}` \| `{status: "slowDown", interval}` \| `{status: "expired"}` \| `{status: "denied"}` \| `{status: "complete", session}`; the same `503`s as start                                      |
| `POST /v1/auth/redirect/start` `{provider: github, redirect, challenge}` | `200 {url}` (GitHub's authorize page); `503 {error: "notConfigured" \| "redirectNotConfigured"}`; `400 {error: "badProvider" \| "badRedirect" \| "badChallenge"}`                                                |
| `GET /v1/auth/redirect/callback?code&state` (GitHub's redirect)          | `303` to `redirect` with `astraCode=<one-time code>`, or `authError=denied\|expired\|notConfigured\|badClientId\|network\|server`; `400` page for a missing, forged or expired `state` (never redirects)         |
| `POST /v1/auth/redirect/exchange` `{code, verifier}`                     | `200 {session}`; `400 {error: "invalidCode"}` (unknown, used, expired, or the wrong verifier)                                                                                                                    |
| `POST /v1/auth/dev-token` `{name}` (only with `ASTRA_DEV_AUTH=1`)        | `200 {session}`                                                                                                                                                                                                  |
| `POST /v1/auth/clerk/exchange` `{token}` (a Clerk session token)         | `200 {session}`; `503 {error: "notConfigured"}`; `401 {error: "invalidToken"}`; `502 {error: "providerError"}` (Clerk's keys or Backend API unreachable)                                                         |
| `GET /v1/auth/clerk/begin?redirect&challenge` (the apps open it)         | `303` to the web app (`ASTRA_WEB_URL`, else the first allowed origin) with `astraHandoff=<redirect>&astraChallenge=<challenge>`; `400`/`503` page when the link or the server isn't set up                       |
| `POST /v1/auth/clerk/handoff` `{token, redirect, challenge}`             | `200 {url}` (`redirect` with a one-time `astraCode`); `400 {error: "badRedirect" \| "badChallenge"}`; and the exchange's errors                                                                                  |
| `GET /v1/me` (bearer token)                                              | `200 {person, workspaceId}`; `401 {error: "unauthorized"}`                                                                                                                                                       |

- `notConfigured`: no client id for that provider. `deviceFlowDisabled` and `badClientId` mean the OAuth app is set
  up wrong (device flow not enabled; a client id the provider doesn't know, which GitHub answers with `404`); the
  relay logs them as errors. A device code the provider doesn't recognise polls as `expired`.
- **Redirect flow.** The app makes a PKCE pair (RFC 7636, `S256`: `challenge` = base64url(SHA-256(`verifier`)))
  and calls `start` with the address to come back to. `redirect` must be on an `ASTRA_ALLOWED_ORIGINS` origin (any
  origin in dev auth mode when that is unset), a loopback `http://127.0.0.1|localhost|[::1]:<port>` (the desktop
  app, RFC 8252) or exactly `ai.mindify.astra:/signin` (the native phone apps, see "Phone sign-in"). The relay
  signs a `state` (HS256 with the JWT secret, audience `astra-oauth-state`, 10 minutes) holding `redirect`, `challenge` and the callback URL, and returns GitHub's authorize URL. GitHub sends the
  browser to `<ASTRA_PUBLIC_URL or the request's host>/v1/auth/redirect/callback`; the relay trades GitHub's code
  with the client secret, signs the person in as the device flow does, and sends the browser to `redirect` with a
  one-time `astraCode` (two minutes, in memory, one attempt). The app trades it in with `verifier`. Neither
  GitHub's code nor its token reaches the app, and the code is useless without the verifier.
- `redirectNotConfigured`: a client id but no `GITHUB_CLIENT_SECRET` (or GitLab, which has no redirect flow
  here); apps then use the device flow.
- The web and desktop apps offer GitHub only for now; the relay still accepts `gitlab`.
- **Astra accounts (Clerk).** The web app signs people up and in with Clerk and trades the Clerk session token
  for an Astra session at `clerk/exchange`. The relay checks it against the instance's public keys
  (`<issuer>/.well-known/jwks.json`, cached, refetched for an unknown `kid`): RS256, `iss` = the instance
  (`ASTRA_CLERK_ISSUER`, or the Frontend API host inside `CLERK_PUBLISHABLE_KEY`), `exp`/`nbf`, `sts` (when
  present) `active`, and `azp` (when present) one of `ASTRA_ALLOWED_ORIGINS` (any origin in dev auth mode when
  that is unset). With `CLERK_SECRET_KEY` (server-side only) the relay reads the user once from Clerk's Backend
  API: their name, and a GitHub external account whose verification is `verified`. That person signs in as
  `p-gh-<login>` in `ws-gh-<login>`, the same person and workspace GitHub sign-in gives them. Everyone else is
  `p-ck-<clerk user id>` in `ws-ck-<clerk user id>`; without the secret key the name comes from optional `name` /
  `username` claims (Clerk → Sessions → Customize session token), else "Astra member". No email is stored.
- **Phone sign-in.** The native iOS and Android apps open `clerk/begin` the way the desktop app does (next item), with
  `redirect=ai.mindify.astra:/signin`: a private-use URI scheme (RFC 8252, 7.1), compared whole. On iOS the system's
  sign-in browser gives the callback only to the app that asked. On Android another app could claim the scheme and
  receive the code, but without the PKCE verifier, which never leaves the app, the code is worthless. An app that
  starts a sign-in of its own is what the web page's question ("Continue only if you just chose to sign in from
  the app") is for, as with loopback. On a server that doesn't know this callback yet, the apps offer the GitHub
  device flow.
- **Desktop sign-in with an Astra account.** The desktop app makes a PKCE pair, listens on loopback, and opens
  `clerk/begin` in the system browser (its only opener permission besides `https://github.com/*`). The relay sends
  the browser to the web app, which signs in with Clerk, asks the person to confirm, and calls `clerk/handoff`;
  `redirect` must be loopback. The browser goes to `redirect` with a one-time `astraCode`, which the desktop app
  trades in with its verifier at `redirect/exchange`, as in the GitHub redirect flow.
- `Session` = `{token, workspaceId, person: Person, expiresAt}`.
- `token` is an HS256 JWT (`sub` = personId, `ws` = workspaceId, 30-day expiry).
- On first sign-in the relay writes the person entity into the workspace op log.

**Desktop sign-in.** The desktop app runs the same redirect flow from its webview, coming back through a loopback
listener in the Rust shell (or the device flow when the relay has no client secret), so the relay always allows the
Tauri origins (`tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`) besides
`ASTRA_ALLOWED_ORIGINS`. The shell then keeps the session (the Astra token only) in its local settings and
restarts its node on the session's workspace. That workspace gets its own store, under `workspaces/<workspaceId>`
in the app data directory, so the local-only workspace's unsynced ops are never pushed to the relay. Signing out
returns to the local-only store.

**Sync authentication.** At `hello` the relay verifies the session, checks the token's `ws` against
`workspaceId` and checks current membership in the directory. Invalid or expired sessions, mismatches,
missing memberships and the reserved `nodeId` of `server` receive an unauthorized error and close code 4401. A socket that hasn't completed a `hello` within
10 seconds is closed the same way (`hello timeout`), and the relay reads sync messages of at most 32 MiB.

**Sync is for Astra Members.** On a relay that sells Astra Member (it has the Stripe key and price; see
"Billing"), a `hello` from a person whose plan isn't `pro` gets `{t: "error", message: "proRequired"}` and the
socket is closed with code 4402. This applies to every person and to the runner nodes signed in as them, in
their own workspace and in ones they joined. The session is still good: signing in, `/v1/me`, workspaces, invites
and billing all answer, so the person can subscribe. Clients keep the session, report `relay: proRequired`
(`astra://connectivity`), and retry (at most every 30 s), so syncing starts by itself once the plan is on: when
Stripe's webhook arrives, or when a retried `hello` makes the relay ask Stripe itself (see "Stripe is the source
of truth" under "Billing"). When a membership ends, the relay sends the same `error` frame on the person's open sync
connections and closes them. A relay without Stripe keys syncs for anyone signed in.

## Shared workspaces (relay HTTP API)

Signing in opens your own workspace (`ws-gh-<login>`, `ws-ck-<id>`; everyone signed in with dev auth shares
`ws-dev`). Teammates work in one workspace by invitation: the owner creates a single-use link.
The teammate opens it, signs in and confirms. The relay makes them a `member` of that workspace and gives them a session for it. Their clients
then sync the same op log as everyone else in it, live (replay from the cursor, then fan-out, presence).

| Request                                                     | Response                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/workspaces` (bearer token)                         | `200 {workspaces: [{id, name, role: owner\|member}], current}` (ordered by id; `current` is the token's workspace); `401` |
| `POST /v1/workspaces/switch` `{workspaceId}` (bearer token) | `200 {session}` for that workspace; `403 {error: "notMember"}`; `401 {error: "unauthorized"}`                             |
| `POST /v1/invites` `{missionId, access}` (owner)            | `200 {code, url, workspaceId, expiresAt}`. Both fields are optional. Invalid access returns `400 badAccess`.              |
| `POST /v1/invites/preview` `{code}` (bearer)                | `200 {workspaceId, inviterId}`. The link remains unused.                                                                  |
| `POST /v1/invites/accept` `{code}` (bearer)                 | `200 {session, joined}`. The first successful request consumes the link.                                                  |
| `POST /v1/invites/revoke` (owner)                           | `200 {revoked: true}`. Invalidates all unused links in the current workspace. Existing members keep access.               |

- All four calls require a session. Creating and revoking links require the current workspace's owner role
  (`403 ownerRequired` for members, `403 notMember` for nonmembers). Preview and redemption both reject
  expired, unknown, used or revoked codes and codes whose inviter no longer owns the workspace (`400 invalidInvite`).
- **Invite codes** are HS256 JWTs signed with the session secret under their own audience (`astra-invite`).
  Each contains the workspace, inviter, optional mission and access (`steer` by default or `watch`), nonce
  and seven-day expiry. The directory tracks pending nonces. Redemption consumes the nonce and records
  membership atomically. The relay rejects links issued before migration `0005_invites`.
- The web link is `<web URL>/#astraInvite=<code>`. The fragment stays out of the initial HTTP request.
  When the relay has no web address, `url` is null and apps share the bare code. Clients can also parse
  legacy query links and `astra://join?invite=<code>`. The web app asks for confirmation after sign-in.
- `ASTRA_DISABLE_INVITES=1` blocks creation, preview and acceptance with `403 invitesDisabled`. Revocation
  remains available. Turning invitations off does not remove members or revoke pending invitations.
- **Accepting.** New members get a `person` op and optional mission membership, followed by their plan.
  Existing members get a session with `joined: false` and keep their roles. For a lost response, list the
  workspaces and switch to the joined workspace. Reusing the link returns `400 invalidInvite`.
- **Sessions are per workspace.** A token's `ws` claim must match the `hello`'s `workspaceId` (see "Sync
  authentication"); `switch` trades a session for one in another workspace you belong to. The web app remembers
  the workspace each person last had open and switches back to it after signing in. The desktop app makes these
  calls from its Rust shell with the token it keeps (`workspaces_*` commands) and restarts on the new workspace,
  in that workspace's own store. A runner node (`astrad --token`) serving a shared workspace takes a session
  for that workspace.

## Billing (Astra Member, relay HTTP API)

Astra Member comes in three levels, billed monthly through Stripe: **Sync** (US$10, `STRIPE_PRO_PRICE_ID`),
**Pro** (US$20, `STRIPE_MEMBER_PRO_PRICE_ID`) and **Max** (US$100, `STRIPE_MEMBER_MAX_PRICE_ID`). Every level
covers syncing through the relay (the `/v1/sync` socket, see "Sync is for Astra Members") and remote access and
monitoring (see "Remote access"); they differ in the Astra credit each adds every month (see "Credit"). A level
whose price is not set is not sold, and neither is one whose Stripe price is not exactly what the apps show:
active, US dollars, every month, per membership, at US$10, US$20 or US$100. The relay reads each price from Stripe
at startup and again before a Checkout (trusting an answer for ten minutes); when Stripe cannot be asked it sells
as configured. A price set for two levels stays with the cheaper one. Signing in, the rest of the HTTP API and Astra on your own machine are not
gated, and no level turns any agent on. The wire names (`pro`, `alreadyPro`, `proRequired`, `STRIPE_PRO_PRICE_ID`)
predate the name and are kept: `tier: pro` means any membership, the trial included. The relay holds
`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; apps only ever get a Stripe page to open.

| Request                                                          | Response                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/billing/offer` (no sign-in)                             | `200 {enabled, levels, trialDays, trialLevel}`: the levels sold here, cheapest first (`[]` and `enabled: false` when none), the no-card trial new accounts start with (`0` when off) and its level (`sync`)                                                                                       |
| `POST /v1/billing/checkout` `{returnUrl, level?}` (bearer token) | `200 {url}` (Stripe Checkout for the level's price; `level` defaults to `sync`); `401 {error: "unauthorized"}`; `400 {error: "badRedirect" \| "badLevel"}`; `409 {error: "alreadyPro"}`; `503 {error: "notConfigured"}` (also for a level whose price is not set); `502 {error: "providerError"}` |
| `POST /v1/billing/portal` `{returnUrl, level?}` (bearer token)   | `200 {url}` (Stripe's billing portal; with `level`, a paying member on another level gets the portal's page to switch to it); `404 {error: "noSubscription"}` (never checked out); and checkout's `401`/`400`/`503`/`502`                                                                         |
| `GET /v1/billing/begin?action=upgrade\|manage&level=?`           | `303` to `<web app>/settings?astraBilling=<action>` (with `&astraLevel=<level>` for an upgrade that names one; older desktop apps open it in the browser); `400 {error: "badAction"}`; `503 {error: "notConfigured"}`                                                                             |
| `GET /v1/billing/done?astraBilling=success\|cancelled`           | `200`: a page that says to go back to Astra. Where Stripe returns to when the desktop or phone app opened its page                                                                                                                                                                                |
| `POST /v1/billing/webhook` (Stripe, `Stripe-Signature`)          | `200 {received: true}`; `400 {error: "badSignature" \| "badEvent"}`; `503 {error: "notConfigured"}`; `500` when applying the event failed (Stripe retries)                                                                                                                                        |

- `returnUrl` follows the redirect flow's rule (an allowed origin, or loopback). Stripe comes back to it with
  `astraBilling=success` or `astraBilling=cancelled`. Checkout tags the session and the subscription with the
  person (`client_reference_id`, `metadata.astra_person`) and reuses their Stripe customer when there is one.
- **One page per plan.** Checkout uses the chosen level's own price, tags the session and the subscription with the
  level (`metadata.astra_level`), and writes "Astra Member Pro · $20 a month (USD). …" above the pay button
  (`custom_text.submit`). Plans are named and priced alike in the apps, on that page and in Stripe (product name,
  price nickname and lookup key): `fixtures/member-plans.json`, which both test suites read. A paying member who
  picks another plan in Settings gets the portal with `flow_data.type: subscription_update_confirm` for their
  subscription's membership item and that level's price, coming back to `returnUrl` afterwards: Stripe's page
  shows the new price and what changes on the next invoice. Already on that level, or when Stripe refuses the
  flow (the portal configuration does not allow switching to that price), it is the portal's home instead.
- **From the app to Stripe.** BECOME A MEMBER (in Settings, and in the strip shown while sync is paused) calls
  checkout and opens the page it returns. The web app does it in its own tab and comes back to where it was. The
  desktop and phone apps' shell calls checkout (and the portal) with the session token it keeps, with
  `returnUrl` set to this relay's `/v1/billing/done`, and opens Stripe's page in the default browser itself
  (the `billing_open` command; only an `https` page): nobody signs in to the web app on the way, and the app
  turns sync on by itself once the webhook has arrived. The webview never opens the page, so its allowlist of
  addresses cannot silently refuse one Stripe serves from another domain (a custom Checkout domain); when no
  browser could be started the app says so (`notOpened`). An app that is not signed in to a sync server offers
  SIGN IN TO BECOME A MEMBER instead, since Stripe's page is asked for with the session. Besides the allowed
  origins and loopback, `returnUrl` may be that `done` page on the host the request came to, or on the relay's
  public address (`ASTRA_PUBLIC_URL`, for a proxy in front that rewrites `Host`).
  `/v1/billing/begin` remains for apps from before that: the web app keeps its `astraBilling=upgrade|manage`
  through sign-in (in `sessionStorage`, since signing in can replace the page), opens the membership in Settings
  once signed in and continues to Stripe from there.
- **Customer details.** Checkout requires a billing name and address and a phone number, and offers a tax ID field
  (`billing_address_collection=required`, `phone_number_collection[enabled]=true`,
  `tax_id_collection[enabled]=true`); for a returning customer it saves them on the customer
  (`customer_update[address|name]=auto`; Stripe saves the phone itself).
- **Promotion codes.** Checkout shows an "Add promotion code" field (`allow_promotion_codes=true`). Codes are made in
  the Stripe Dashboard (Product catalog → Coupons, then a promotion code on the coupon) and can be limited to the
  membership price, first-time customers, a number of redemptions or an expiry date. A coupon's duration decides
  how many renewals it discounts (once, a number of months, or forever).
- **Free trial, at sign-up.** Signing up starts it: when a person signs in and has never had a trial or a
  subscription, the relay records a no-card trial of Sync for `STRIPE_TRIAL_DAYS` days (default `7`; `0` turns it
  off; at most 730; only where a level is sold) and puts their `plan` (`tier: pro`, `level: sync`,
  `cancelAtPeriodEnd: true`, `renewsAt` = `trialEndsAt` = its end). A person signed in before trials existed gets
  it the first time the relay looks at their membership. Nothing is asked of Stripe and no card is taken. While it
  runs the person is a member, syncs, and the Astra agent is paid from their one-time grant (a trial adds no
  monthly allowance). When it ends without a subscription the relay records `free` (keeping `trialEndsAt`, so it
  never starts again), puts the plan and closes their sync sockets. Checkout no longer sends
  `trial_period_days`: a person who subscribes during their trial pays from the day it ends
  (`subscription_data[trial_end]`, sent only when at least 48 hours and 5 minutes are left, Stripe's minimum;
  otherwise the subscription starts at once). Checkout always takes the card (`payment_method_collection=always`).
- **Changing level.** Checkout tags the subscription with its level (`subscription_data[metadata][astra_level]`).
  A paying member changes level, or cancels, in the billing portal (the apps send them there; checkout refuses
  them with `alreadyPro`), so nobody holds two subscriptions. The relay reads the level from the subscription's
  price, whatever the metadata says.
- **Invoices.** Stripe makes an invoice for every subscription payment and, with the
  account's customer emails turned on (Dashboard → Settings → Customer emails: successful payments; Billing →
  Subscriptions and emails), emails it with the receipt. Members find past invoices in the billing portal, opened
  with `STRIPE_PORTAL_CONFIGURATION_ID` when set (else the account's default portal). With
  `STRIPE_AUTOMATIC_TAX` on, Checkout also sends `automatic_tax[enabled]=true`: Stripe Tax adds tax from the
  billing address, and the subscription keeps it for renewals.
- **Webhook.** `Stripe-Signature` must carry `t` within five minutes and a `v1` HMAC-SHA256 of `"<t>.<raw body>"`
  with the signing secret. Handled events: `checkout.session.completed` (links the customer to the person, then
  reads the subscription; sessions without `metadata.astra_person` belong to other products on the same Stripe
  account and are ignored) and `customer.subscription.created|updated|deleted|paused|resumed`. The person is
  `metadata.astra_person`, else the person linked to the customer. The tier is `pro` while the status is
  `active`, `trialing` or `past_due` and an item is one of the membership prices, whose level it is; otherwise
  `free` (a person still on their no-card trial stays on it). `renewsAt` is the current period's end. State is kept per person, and an event older than the stored one changes nothing. Event times
  are whole seconds and events arrive in any order, so of two states from the same second a `pro` one stays: a
  subscription paid at Checkout is `incomplete` and then `active` within a second, and its `created` event may
  come last.
- **Stripe is the source of truth.** A webhook can be late, lost, or refused (`badSignature`: the endpoint's
  signing secret is not the relay's), so the relay does not depend on it alone. It reads the person's
  subscriptions from Stripe (`GET /v1/subscriptions/search`, `metadata["astra_person"]:"<person>"`; the key needs
  subscription read access) and stores the result as a webhook would have: a live membership if they have one
  (one that isn't ending first), else the latest subscription. It does so
  - on `checkout`, for someone who is not a member on record: a person whose payment the relay never heard of
    gets `alreadyPro` instead of a second subscription;
  - on a sync `hello` and a remote-access request from someone who is not a member on record: at once the first
    time, every 10 seconds for half an hour after they were sent to Checkout, otherwise at doubling intervals
    (1 minute up to 6 hours), so retrying apps don't become a stream of Stripe requests. Someone who paid, or
    started the free trial, syncs within a retry or two (Stripe's search can lag a new subscription by up to a
    minute);
  - on a `hello` from a member whose period ended more than an hour ago with no renewal or cancellation event:
    a subscription Stripe lists as ended ends the membership; one it doesn't list, or Stripe not answering
    (5 seconds), changes nothing.
- **Plans in the op log.** When a person's plan changes, the relay puts their `plan` entity (actor `server`) into
  every workspace they belong to, and puts it again into the workspace they sign in to. A pushed op that puts,
  patches or deletes a `plan` is refused like an op with the wrong actor (`error` frame, socket closed).
- **No agent is part of the plan.** Clients no longer connect `a-astra` (now named "Astra local") because of a
  plan; people connect it on the Connect screen like any other agent. Astra Agent comes with the plan, as its own
  check at the relay (see "Astra Agent on Astra Cloud"), not by a client connecting it.

## Astra Agent

Astra Agent (`{type:"astraAgent", provider, model}`) is Astra's own coding agent, built into every runner node.
On every provider but `cloud` it runs `astra-llm`'s tool loop in the mission agent's worktree, under its command
policy, like any local agent. `provider` says what it runs on:

- `auto` (the default): the person's own Anthropic key on the runner node, else their own OpenAI key, else
  their Astra credit, else Astra Cloud. A key always wins over credit.
- `anthropic`, `openai`: that key only (`anthropic_api_key`, `openai_api_key`: the desktop app's keychain, or
  `ASTRA_SECRET_ANTHROPIC_API_KEY` / `ASTRA_SECRET_OPENAI_API_KEY`, or the vendor's own `ANTHROPIC_API_KEY` /
  `OPENAI_API_KEY` on the node). Keys go to the vendor's fixed address only, with redirects off.
- `credit`: the signed-in person's Astra credit, through the relay's Claude gateway (below). The runner trades
  the session for a gateway token (`POST /v1/llm/token`) before every turn, and the agent's requests carry only
  that token.
- `cloud`: the hosted agent on Astra Cloud (below). It works off the machine, so it does not edit the worktree.

A chosen provider that can't run says what is missing and never falls back to another. `model` is used with the
providers it fits (a `claude-…` model with Anthropic and credit, any other with OpenAI); `null` is each
provider's default, and on Claude it lets Jev choose ("Astra Agent's model router and context manager", above).
`connectAgent` and `testAgent` check the chosen provider without running anything: a key must be accepted by
its vendor (`GET /v1/models`), credit needs a gateway token, and `cloud` asks `GET /v1/agent`.

## Credit and the Claude gateway (relay HTTP API)

Astra credit is Claude usage that Astra pays for. Every Astra account gets US$5 once. Each membership adds an
allowance every calendar month (UTC), spent before the one-time grant and not carried over: Sync US$5, Pro US$15,
Max US$90 (`ASTRA_CREDIT_MEMBER_MONTHLY_USD`, `ASTRA_CREDIT_PRO_MONTHLY_USD`, `ASTRA_CREDIT_MAX_MONTHLY_USD`).
Moving up a level within a month raises that month's allowance to the new level's; the no-card trial adds none.
The relay holds one provider key, Astra's own (`ASTRA_ANTHROPIC_API_KEY`), and pays Anthropic with it; a person's
own keys stay on their runner node and never come here. Amounts are micro-USD (a millionth of a US dollar).
Without the key the feature is off. Astra Agent on credit (`provider: auto` with no key, or `credit`) is paid
from it; Astra Agent on Astra Cloud is not: it comes with the membership ("Astra Agent on Astra Cloud" below).

| Request                                                             | Response                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/credit/offer` (no sign-in)                                 | `200 {enabled, grantMicros, memberMonthlyMicros, levels, models, astraAgent}`: `levels` is `{sync, pro, max}`, each `{monthlyMicros}`, what each membership gets a month. With credit off, `enabled: false`, zeros and no models. `astraAgent` is true when the relay runs Astra Agent |
| `GET /v1/credit` (bearer token)                                     | `200 {enabled: true, balanceMicros, grantedMicros, usedMicros, member, paused, models}`; `401 {error: "unauthorized"}`; `503 {error: "notConfigured"}`; `500 {error: "internal"}`                                                                                                      |
| `POST /v1/llm/token` (bearer token)                                 | `200 {token, expiresAt}`: a gateway token, good for 24 hours; `401 {error: "unauthorized"}`; `503 {error: "notConfigured"}`                                                                                                                                                            |
| `POST /v1/llm/anthropic/v1/messages` (gateway token, Messages body) | The provider's reply, streamed or whole; errors in Anthropic's shape, `{type: "error", error: {type, message}}`: `400`, `401`, `402`, `429`, `502`, `503`                                                                                                                              |

- **Balance.** `balanceMicros` is what can be spent now: what is left of the grant plus what is left of this
  month's allowance. `grantedMicros` and `usedMicros` are the one-time grant. `member` is
  `{period: "YYYY-MM", grantedMicros, usedMicros, resetsAt}` for an Astra Member and `null` otherwise. `models`
  lists what the credit covers, `{id, name, default}`, the default first. The account is made on the first read.
- **The gateway token.** A session never reaches an agent process. The runner trades it for a gateway token (a
  JWT with `aud: "astra-llm"`) and gives the agent only that. It is accepted by the gateway alone: every endpoint
  that takes a session refuses it, and the gateway refuses a session. All it can do is spend that person's
  balance.
- **Using the gateway.** It is Anthropic's Messages API under another base URL, `<relay>/v1/llm/anthropic/v1`,
  with the gateway token where the API key goes (`x-api-key`, or `Authorization: Bearer`). `anthropic-version`
  is passed on, and so are the `anthropic-beta` flags that change how a reply is shaped and not what it costs
  (interleaved thinking, fine-grained tool streaming, thinking block binding, thinking updates); any other flag
  is left out. The caller's credentials are not passed on, and the relay follows no redirect with its key. The
  request body is at most 10 MB.
- **What it covers.** The models below, at Anthropic's list price, and these request fields only: `model`,
  `messages`, `system`, `max_tokens`, `stream`, `tools`, `tool_choice`, `thinking`, `metadata`, `stop_sequences`,
  `temperature`, `top_p`, `top_k`, `output_config`, `cache_control`, `service_tier` (`auto` or `standard_only`)
  and `inference_geo` (`global`). Tools must run on the caller's side: no `type`, `custom`, or a `bash_`,
  `text_editor_` or `memory_` type. Anything else is `400 invalid_request_error` naming the field or tool, because
  a field the meter does not know may change what a request costs (a faster mode, another region, tools that run
  at the provider). The relay replaces `metadata` with an id that is the same for all of one person's requests
  and means nothing outside the relay.

  | Model               | Input | Cache write, 5 min | Cache write, 1 h | Cache read | Output |
  | ------------------- | ----- | ------------------ | ---------------- | ---------- | ------ |
  | `claude-sonnet-5-5` | $2    | $2.50              | $4               | $0.10      | $10    |
  | `claude-opus-5-5`   | $4    | $5                 | $8               | $0.20      | $20    |
  | `claude-haiku-5-5`  | $0.10 | $0.125             | $0.20            | $0.01      | $0.50  |

  US dollars per million tokens. A `claude-haiku-5-5` request whose whole prompt is over 100,000 tokens is five
  times these prices. A request's cost is rounded up to a micro-USD.

- **Charging.** A request is charged from the token counts in its reply (`usage`): the allowance first, then the
  grant. A streamed reply passes through byte for byte and is charged at its end, whether or not the caller is
  still listening. One that stops before its final counts is charged for its prompt and for what had streamed
  (three bytes to a token), and recorded as estimated. A provider error is passed back as it came and costs
  nothing. The relay keeps the token counts and the cost of each request, never the prompt or the reply.
- **Limits.** While a request runs, the relay sets aside what it could cost (its prompt, taken as three bytes to a
  token, and its `max_tokens` of output), so parallel requests cannot spend the same balance twice. `max_tokens`
  is cut to 32,000 and to what the balance can pay for; a person can end at most about one reply below zero.
  When the balance cannot pay for the prompt and 1,024 tokens of output, the answer is `402 billing_error`,
  "Astra credit is used up. Add your own Anthropic key in Connect, or become an Astra Member." One person may
  have 8 requests running and start 120 a minute (`429 rate_limit_error`). The money set aside lives in the relay
  process, which is one more reason it runs as one instance.
- **The daily budget.** `ASTRA_CREDIT_DAILY_BUDGET_USD` caps what all one-time grants together spend in a UTC day.
  Past it, a request that would draw on a grant gets `402` ("Astra's free credit is paused until tomorrow (UTC).
  …"), `paused` is true in `GET /v1/credit`, and a member's allowance still pays.

## Usage (relay HTTP API)

How Astra is used, for the people who run the relay. `ASTRA_ADMINS` names them by person id; unset, nobody may read
it. `GET /v1/me` answers `admin: true` for them, which is how the web app knows to offer the screen.

| Request                                      | Response                                                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/admin/usage?days=30` (bearer token) | `200` the report; `401 {error: "unauthorized"}`; `403 {error: "forbidden"}`: not an admin, or a session that did not come from signing in (a cloud sandbox's); `503 {error: "noDatabase"}`: the in-memory backend; `500 {error: "internal"}` |

- **Range.** The last `days` UTC days, today included: 30 unless given, 1 to 90.
- **Report.** `{generatedAt, days, people, activeDay, activeWeek, activeMonth, now, before, daily, funnel, cohorts,
  plans, actions, topologies, models, list}`. `now` and `before` (the same number of days before the range) are
  `{newPeople, activePeople, missions, merges, messages, creditMicros}`, and `daily` has the same per `day`. `funnel`
  is `{joined, active, startedMission, merged}` of the people who joined in the range. `cohorts` are the last eight
  weeks people joined in, `{week, people, active}`, `active[n]` being how many were active `n` weeks later. `plans`,
  `actions` and `topologies` are `{name, count, people}`; an action is `<op type>:<command or entity kind>`. `models`
  is the credit spent by model. `list` is `{id, name, joinedAt, plan, lastActive, activeDays, missions, merges,
  messages, creditMicros}` for the 200 most recently active people.
- **Active** is a day on which a person wrote an op (other than a `plan`, `person`, `membership`, `node` or `agent`),
  had a mission or a merge, or spent credit. Ops are dated by when they reached the relay.
- **Privacy.** Only kinds, ids, enums and dates are read out of an op, never the text in it, and the answer names
  people by id and display name only. It is read in a read-only transaction, ten seconds a query at most.

## Astra Agent on Astra Cloud (relay HTTP API)

Mindify AI hosts Astra Agent. The relay holds its address, fixed in `crates/astra-server/src/agent.rs`, and Astra's
own Viorant run key (`ASTRA_VIORANT_RUN_KEY`). Neither appears in an op, an agent entity, a client, a runner node, a
reply or a log; the relay sends the key to that address only and follows no redirect. Without the key the feature
is off. Astra Agent comes with Astra Member, the free trial that starts at sign-up included: where the relay sells the
membership (Stripe configured) the person must be on `pro` at any level (Sync, Pro or Max), and a relay without
Stripe lets everyone signed in use it.

| Request                                         | Response                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/agent` (bearer session)                | `200 {enabled: true}`: this person may run Astra Agent here. Starts no run. `401 {error: "unauthorized"}`; `403 {error: "proRequired"}`; `503 {error: "notConfigured"}`                                                                                                                                                                                                                     |
| `POST /v1/agent/run` (bearer session, `{task}`) | The agent's reply, as it came (`POST {address}/run` with `{"task"}` and the relay's key). `400 {error: "badRequest"}` (no task, or over 256 KiB); `401`, `403`, `503` as above; `429 {error: "rateLimited" \| "tooMany" \| "dailyLimit"}`; `502 {error: "upstream", status, detail}` (the agent's error, the key masked) or `{error: "unreachable"}`; `504 {error: "timeout"}` (15 minutes) |

- **Who sends.** The runner node, for Astra Agent on `provider: cloud` (or on `auto` where there is no key and no
  credit), with the session of the person signed in on it. It reads the reply like a Viorant one: `outputs` (a string, or its `final_output`,
  `output`, `result`, `response`, `text`, `message` or `content`), else those fields of the body, else the body.
- **Run events.** A reply that is a run's event stream (two or more JSON objects, each with a string `kind`,
  with whitespace or nothing between them) is read as events: the last non-blank `final_output` is the message
  body ("The run ended without an answer." when there is none), and the message's log gets `call <tool>` for a
  `task.tool_call`, `failed <tool>: <reason>` for a `task.tool_result` with `ok: false`, and `memory <names>` for a
  `memory.loaded`. A tool named `server__tool` reads `tool (server)`. Clients read a stored body that still holds
  the stream the same way, for display only. `fixtures/agent-reply-conformance.json` pins both readers.
  It does the same for an agent whose adapter is `{type:"viorant"}` at one of Astra's own agents, the row
  workspaces held before Astra Agent moved to Astra Cloud: no runner node has a run key for that address.
- **Limits.** One person may have 2 runs going and start 10 a minute. `ASTRA_AGENT_DAILY_RUNS` caps the runs all
  people together start in a UTC day. The counters live in the relay process, one more reason it runs as one
  instance. Tasks and replies pass through and are never logged or stored.

## Cloud sandbox (relay HTTP API)

A mission runs on its `nodeId`. The composer's **Runs on** choice is either one of the person's own runner nodes or
the cloud sandbox: an `astrad` the relay starts for that person as one execution of a Cloud Run job
(`ASTRA_SANDBOX_JOB`). The relay still never runs an agent. The sandbox is an ordinary runner node,
`n-sandbox-<personId>`, that signs in with a session the relay issues for that person and that workspace, syncs
like any other node and exits by itself. No entity, op or command is added for it.

It comes with Astra Member from `ASTRA_SANDBOX_MIN_LEVEL` up (default `sync`, the first paid level). Where the relay
does not sell the membership (no Stripe) everyone signed in may use it. Without `ASTRA_SANDBOX_JOB` the feature is
off and clients do not show the choice.

| Request                                                    | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/sandbox` (bearer session)                         | `200 {enabled: false}` where the feature is off, else `200 {enabled: true, allowed, minLevel, state: "off" \| "starting" \| "running", nodeId, workspaceId, startedAt, endsAt, remainingMinutes, idleMinutes, sessionMinutes, dailyMinutes, usedMinutes, error}`. `allowed: false` means the person's plan is below `minLevel`. `endsAt` and `remainingMinutes` are set while `starting` or `running` (`null` while `off`). `error` is why the last start failed, once. Starts nothing. `401 {error: "unauthorized"}` |
| `POST /v1/sandbox/start` (bearer session, `{workspaceId}`) | The same status, `starting` or `running`. Starting one that is already there for this workspace changes nothing. `403 {error: "proRequired" \| "notAMember"}`; `409 {error: "elsewhere"}` (this person's sandbox is running for another workspace); `429 {error: "rateLimited" \| "dailyLimit"}`; `502 {error: "unavailable"}` (Cloud Run refused); `503 {error: "notConfigured"}`                                                                                                                                    |
| `POST /v1/sandbox/stop` (bearer session)                   | `200` with the status, `off`. Cancels the execution. Stopping nothing is not an error.                                                                                                                                                                                                                                                                                                                                                                                                                                |

- **State.** `starting` from the start call until the sandbox's node connects to the relay, then `running` until
  it disconnects. A sandbox that has not connected after 4 minutes is cancelled and reported in `error`.
- **What the client writes** (`prepareSandboxMission` in `packages/client/src/sandbox.ts`), before the mission:
  a `repository` whose `path` is under `/workspace` and whose `remoteUrl` is the one to clone (id
  `r-sandbox-<hash>`), and an Astra Agent `agent` attached to the sandbox node (`a-sandbox-<hash>`,
  `provider: auto`). The mission then names that repository, that node and that agent.
- **Handoff from a computer (`Continue in cloud`).** Uses existing ops only (no new entity kind or command, so
  older apps and nodes still sync). `handoffMissionToSandbox` checks that the mission is active and not already
  on the sandbox node, checks that the repository has a credential-free `https://` `remoteUrl`, runs the optional
  branch publish/verify step before moving anything, calls `prepareSandboxMission`, pauses active local mission
  agents best-effort so two nodes never run the mission at once, patches `mission.nodeId` and `mission.repoId`
  plus each `missionAgent.agentId` to the sandbox agent, and sends `startMission` to the sandbox node. If
  `startMission` fails or times out, it patches the mission and seats back to their previous values and resumes
  any paused local agents. Repeating a handoff for a mission already on the sandbox node is a no-op.
- **What the sandbox does.** A node started with a clone root (`astrad --clone-root`, `ASTRA_CLONE_ROOT`) clones
  a repository whose path is under that root and is not there yet, before the mission's first worktree, and
  fetches the mission's base and mission branch into local `refs/heads/*` when present on the remote so a
  handed-off mission resumes from its pushed commits. Only `https://` URLs without credentials are cloned or
  fetched, with no prompt, so v1 reaches public repositories only. The disk goes with the sandbox: work comes
  back as the mission's results and diffs, not as a push.
- **Keys.** The sandbox holds no provider key of anyone's. Its Astra Agent runs on Astra Cloud or on the person's
  Astra credit through the relay, with the sandbox's session, like any node without a key.
- **Limits and notices.** One sandbox per person. It exits after `ASTRA_SANDBOX_IDLE_MINS` (default 15) with no
  mission working, queued or waiting on someone (`astrad --exit-when-idle-mins`). While a mission is only waiting
  on a person (`needsYou`), it stays up so the worktree survives and posts a reminder message after 30 minutes.
  The job's timeout ends it after `ASTRA_SANDBOX_SESSION_MINS` (default 240) or when the daily allowance runs
  out, whichever is nearer. The relay passes `ASTRA_SANDBOX_MAX_SECS` (60 seconds below that hard timeout) so
  `astrad` can flush active streams and post a `"Cloud sandbox stopped: <reason>"` message before exit. Both the
  sandbox and the relay warn active missions once when 10 minutes remain. `ASTRA_SANDBOX_DAILY_MINS`
  (`sync,pro,max`, default `60,180,720`) and `ASTRA_SANDBOX_TRIAL_DAILY_MINS` (default 30; 0 keeps the trial out)
  cap a person's minutes in a UTC day. Counters live in the relay process and start again with it, one more
  reason it runs as one instance.

## Remote access and monitoring (Astra Member, relay)

Remote access lets you open a computer's workspace from your phone, or from the web app in a browser on
another computer, anywhere, including a local-only workspace that never syncs with a relay. The relay is only a
rendezvous: it splices a WebSocket from the device to one from the computer, and the two run the LAN protocol
inside them (Noise_XX, then the sync frames; see "Sync wire protocol"). The relay sees only Noise ciphertext and
stores nothing. "Phone" below means either kind of device.

Every request carries the Astra session in `Authorization: Bearer`. A browser cannot set that header on a
WebSocket, so `dial` also takes the session as a subprotocol: the page offers `astra-remote` and
`bearer.<token>` in `Sec-WebSocket-Protocol`, and the relay answers with `astra-remote` (a token without
`astra-remote` beside it is ignored, and the token is never put in the address). A person reaches only the
computers they registered themselves. When the relay sells Astra Member (Stripe
configured), the person must be on `pro`; a relay without Stripe lets every signed-in person use it.

| Request                                                                                        | Response                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/remote/hosts`                                                                         | `200 {hosts: [{nodeId, name, fingerprint, workspaceId, personId, since}]}`: your computers online now, by name; `401 {error: "unauthorized"}`; `403 {error: "proRequired"}`                    |
| `GET /v1/remote/listen?nodeId&name&fingerprint&workspaceId&personId` (WebSocket, the computer) | Registered while open. Text frames from the relay: `{t:"ready"}`, then `{t:"incoming", session}` per phone. `400 {error: "badHost"}`; `429 {error: "tooManyHosts"}` (16); `401`/`403` as above |
| `GET /v1/remote/dial?nodeId` (WebSocket, a device)                                             | Spliced to the computer once it accepts, within 15 s; otherwise closed with `4404 hostOffline`. `404 {error: "hostOffline"}`; `503 {error: "busy"}`; `401`/`403` as above                      |
| `GET /v1/remote/accept?session` (WebSocket, the computer)                                      | Spliced to the waiting phone. Only the person who registered the computer. `404 {error: "noSession"}`; `401`                                                                                   |

- `fingerprint` is the hex SHA-256 of the computer's Noise static key. `workspaceId` and `personId` are the
  workspace the computer serves and who you are in it; the phone opens a replica of that workspace as that
  person. A second `listen` for the same computer replaces the first.
- Spliced sockets pass binary messages only (at most 128 KiB each); the relay pings both sides.
- **Pairing.** The computer accepts a phone whose Noise static key it has paired, or whose `hello.token` is
  `pair:<code>` with a valid one-time code, which pairs it (as on the LAN). The computer shows a _pairing key_:
  the eight-character code, then the first 20 hex digits (80 bits) of its fingerprint, e.g.
  `K7QM-2XRD · 9F3A 81C2 77E0 4B1D A9C3`. The phone checks the fingerprint the relay lists against that prefix,
  then pins the whole fingerprint in the handshake, so a relay that swapped keys would need one whose SHA-256
  starts with those 80 bits. Codes last ten minutes and work once. A computer can forget a phone; it is cut off
  within 25 s and must pair again.
- **From a browser.** The web app runs the same session in the page (`packages/client/src/noise.ts`, on the
  audited `@noble` primitives; `fixtures/noise-conformance.json` pins every byte of a session, and both the Rust
  and the TypeScript tests check it). Inside the tunnel the sync frames are MessagePack maps with the same field
  names as the JSON frames. The browser makes its own Noise key on first use and keeps it, with the fingerprints
  it has pinned, in IndexedDB for that origin; signing out erases both. It counts a computer as paired only when
  the relay lists the node id with the fingerprint it pinned. The computer it is showing is remembered per tab.
  What this does and does not protect: the relay and the network see only ciphertext, as with a phone. The page
  itself is served by the web app's host, so a browser trusts that host to send the real app, and anything that
  can run script in the page (or read the browser profile) can use the stored key. Forgetting the browser on the
  computer cuts it off. Use the native apps where that matters.
- **Headless.** `astrad run --remote-access <relay> --token <session>` offers a node's workspace the same way
  (the workspace is not synced to that relay), and `astrad pair --remote` prints a pairing key.
- **Limits.** The registry is in process (one relay instance). The computer must be awake with Astra running;
  commands for it wait in its own log as usual. Files, the terminal and git on the computer are not reachable
  through remote access.
