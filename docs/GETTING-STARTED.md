# Getting started with Astra

This guide takes you from a first launch to your first merged result in about fifteen minutes. The app has the same
guide built in: open **Getting started** from the command palette (⌘K, or Ctrl K on Windows and Linux) or from
Settings. On Home, a card shows how far you've got and the next step to take. Steps tick themselves off as you do
them, on any device, because they are read from your workspace rather than from a checklist.

## Before you start

- **Desktop app** (macOS, Windows, Linux): agents run on your machine and your keys stay there. It includes
  Astra Code, a coding agent that runs on OpenCode, so a first mission needs nothing else installed. Install the
  app, or run it from source with `pnpm --filter @astra/desktop app:dev`.
- **Web app**: with no relay configured (`pnpm dev`), it opens a demo workspace in your browser, so you can try
  everything without connecting anything. Signed in to a relay, agents run on a runner node (the desktop app or
  `astrad`); the web app does not run agents itself.
- **Phones** (iOS, Android) show the same workspace, so you can follow missions and approve commands away from
  your desk. They do not run agents either.

## First launch: with an account, or without

Astra Code works on Claude, and that has to be paid for. In the desktop app, Welcome gives you two ways to
start:

- **Start free** signs you in with an Astra account, in your browser. The account comes with US$5 of Claude
  credit for the built-in agent, once, and no card is asked for. When you finish, the app reopens signed in.
- **Open a local folder** works without an account. Astra Code then needs your own Anthropic API key (see
  step 2), or you connect another agent you already use, such as Claude Code or Codex.

With an account, the short way to a first mission is: **Start free**, then **Open a local folder**, wait for
Astra Code to connect itself, type a goal on Home and press **Start mission**. Steps 1 to 3 below go through it.

A free account does not sync: your work stays on this device. Syncing between devices, remote access and
monitoring are part of Astra Member (US$10 a month). Members also get US$5 of credit each calendar month; it is
spent before the one-time US$5 and does not carry over to the next month.

## 1. Add a repository

Agents work on a real repository. Astra never copies your code anywhere: each agent gets its own git worktree on
the machine that runs it.

1. On Welcome, choose **Open a local folder** and pick the repository. To work on one of your GitHub
   repositories instead, sign in to GitHub from Welcome and pick it; Astra clones it for you.
2. Astra detects the default branch. Missions branch from it.
3. Switch repositories at any time from the selector in the top bar.

## 2. Connect an agent

In the desktop app the first agent needs no setup: once a folder is open, Astra Code, the built-in coding agent,
connects itself, as long as something can pay for it. What pays is decided on the machine that runs it, each time
the agent starts:

- **Your own Anthropic API key**, if one is saved on that machine. To save one, open **Connect agents**, choose
  **Astra Code** and type it under **Your Anthropic API key**. It is kept in that machine's keychain, the agent
  talks straight to Anthropic with it, and Astra credit is not used.
- **Astra credit** otherwise, if you are signed in. The agent's requests then go through the sync server, which
  counts their cost against your balance at Anthropic's list price.

With neither, the agent cannot start, and Astra opens **Connect agents** instead, where you add a key or pick
another agent. Astra Code uses Claude Sonnet 5.5 unless you choose Opus 5.5 or Haiku 5.5 in its setup there.
When the credit runs out the agent says "Astra credit is used up. Add your own Anthropic key in Connect, or become
an Astra Member." Settings shows your balance under Membership, on the web app and phones too. Prices and limits
are in [PROTOCOL.md](PROTOCOL.md), "Credit and the Claude gateway".

Astra also runs agents from any other vendor or harness side by side: Claude Code, Codex, Gemini CLI, LangGraph,
a local model (Ollama, LM Studio, llama.cpp), or your own command. To add one:

1. Open **Connect agents** and pick an agent from the catalog.
2. Choose where it runs: this machine, or a runner node on a server.
3. Choose when it may run commands: **Ask me**, **Ask anyone who can steer**, or **Run without asking**.

Connect two or more agents to split work between them or race them against each other.

On the same screen:

- **Disconnect** takes an agent out of Astra. It asks first, because the agent stops what it is doing; its setup
  and its missions stay, and you can connect it again or switch its roles to another agent.
- **Skills** are instructions every agent gets with its task, whatever its vendor: how you write commits, how to
  run the tests.
- **MCP servers** give agents more tools over the Model Context Protocol. Agents that speak the Agent Client
  Protocol (Claude Code, Codex, Gemini CLI) get them. A token a server needs is typed on the machine that runs
  the agent and never leaves it.

## 3. Start your first mission

A mission is one goal you give your agents. Astra plans it, gives each agent a role (planner, builder, tester,
reviewer, writer), and tracks everything in one thread.

1. On Home, describe the goal in plain words, as you would to a teammate.
2. Pick **Split the work** to divide it between agents, or **Race** to have each one attempt the whole goal.
3. Press **Start mission**, or ⌘ Enter (Ctrl Enter) from the goal box. **More options** opens the full launch
   screen, where you choose the team and the base branch.

Start small: a bug fix or a focused feature shows you the whole loop in a few minutes.

## 4. Steer an agent

You stay in charge while agents work. A message in the thread changes course without starting over.

1. Open the mission thread and watch each agent post its plan and log.
2. Type `@` to address one agent, or write to all of them.
3. Type `/btw` to ask a side question without interrupting the work.

The **Map** view shows every agent, task and dependency of a mission at a glance.

## 5. Approve or deny a command

Agents ask before they run anything you have not allowed. Requests wait under **Needs you** until someone who may
decide answers.

1. Find the request on Home under **Needs you**, or in the mission thread.
2. Read the command the agent wants to run.
3. Press **Approve** to let it run, or **Deny** and tell the agent what to do instead.

## 6. Review and merge the result

When agents finish, you compare their results, read the diff and the test checks, and merge the one you want.

1. Open the review. A raced mission shows each result side by side, with the reviewer agent's pick marked.
2. Open the code review to read the diff file by file and comment on lines.
3. Press **Merge** on the result you want, or request changes.

The **Git** screen shows branches, pull requests and conflicts for everything your agents touched.

## Words worth knowing

| Term           | Meaning                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| Mission        | One goal for your agents, on one repository and branch.                                                           |
| Split the work | Agents take roles (plan, build, test, review) and share the goal.                                                 |
| Race           | Each agent attempts the whole goal; you pick the best result.                                                     |
| Steer          | Message agents mid-mission to change course without starting over.                                                |
| Needs you      | Approvals and choices waiting on you, on every device.                                                            |
| Runner node    | The machine that runs agents and keeps your keys: the desktop app, or `astrad`.                                   |
| Astra Code     | The coding agent built into the desktop app. It runs on OpenCode, with Claude.                                    |
| Astra Agent    | Astra's hosted agent on Viorant. Connect it with a Viorant run key (`vio run-key <agent id>`).                    |
| Astra credit   | Claude usage for Astra Code, paid by Astra: US$5 once with an account, and US$5 a month for Astra Members.        |
| Relay          | The sync server (`astra-server`). It passes ops between devices and meters Astra credit. It never sees your keys. |

## Shortcuts

| Action                                  | macOS  | Windows and Linux |
| --------------------------------------- | ------ | ----------------- |
| Go to anything, run any action          | ⌘K     | Ctrl K            |
| Start the mission you are typing        | ⌘ ↵    | Ctrl Enter        |
| Open Settings                           | ⌘,     | Ctrl ,            |
| Show or hide the terminal (desktop app) | Ctrl ` | Ctrl `            |

## Next

- Add a server as a runner node: see _Full stack locally_ in the [README](../README.md). For Astra Code
  there, install OpenCode on the server and see "Astra credit" in [CONFIGURATION.md](CONFIGURATION.md).
- Host the relay and web app yourself: [DEPLOY-GCP.md](DEPLOY-GCP.md).
- How it all works: [ARCHITECTURE.md](ARCHITECTURE.md).
