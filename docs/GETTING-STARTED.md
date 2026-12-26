# Getting started with Astra

This guide takes you from a first launch to your first merged result in about fifteen minutes. The app has the same
guide built in: open **Getting started** from the command palette (⌘K, or Ctrl K on Windows and Linux) or from
Settings. On Home, a card shows how far you've got and the next step to take. Steps tick themselves off as you do
them, on any device, because they are read from your workspace rather than from a checklist.

## Before you start

- **Desktop app** (macOS, Windows, Linux): agents run on your machine and your keys stay there. Install the
  app, or run it from source with `pnpm --filter @astra/desktop app:dev`.
- **Web app**: with no relay configured (`pnpm dev`), it opens a demo workspace in your browser, so you can try
  everything without connecting anything. Signed in to a relay, agents run on a runner node (the desktop app or
  `astrad`); the web app does not run agents itself.
- **Phones** (iOS, Android) show the same workspace, so you can follow missions and approve commands away from
  your desk. They do not run agents either.

## First launch: three steps

The desktop app opens on the way in, one question at a time:

1. **Account.** _Welcome to Astra._ Press **Get started**. It opens your browser to sign up or log in; when you
   finish, the app reopens signed in. A new account starts with 7 days of Sync, free, with no card: your workspace
   syncs across your devices, and Astra Agent works on your code with no key of your own. **Use Astra without an
   account** skips this step.
2. **Project.** Astra greets you by name. **Open a folder** that git manages, or **Clone from GitHub** and pick one
   of your repositories. Astra checks that the folder is a git repository and reads its branch.
3. **First mission.** You land on Home at _Start your first mission_, with the prompt ready. On the trial Astra
   Agent is already connected, so type what you want done and press Enter, or pick one of the three ideas under
   the prompt and make it yours. Without the trial you stop at **Connect agents** first, to pick an agent you
   already use, such as Claude Code or Codex.

After the trial, keep Sync for US$10 a month or carry on without syncing: your work stays on this device. Syncing
between devices, remote access, monitoring and Astra Agent are part of Astra Member. Nothing is charged unless you
choose a plan.

The trial has no card behind it, so Astra reminds you before it ends. From three days out a line under the header
says when the trial ends, with **Set up billing**, which opens Stripe's checkout for the plan you are trying. With
more than two days left the first payment is taken when the trial ends; nearer than that, the membership starts
the day you subscribe. **Later** puts the reminder away until the last day. Once the trial is over the line says
sync is paused, with **Choose a plan**.

## 1. Add a repository

Agents work on a real repository. Astra never copies your code anywhere: each agent gets its own git worktree on
the machine that runs it.

1. Choose **Open a folder** and pick the repository. To work on one of your GitHub repositories instead, choose
   **Clone from GitHub**: sign in with the code it shows, pick the repository, and Astra clones it for you.
2. Astra reads the branch the repository has (`main` or `master` when there is one). Missions branch from it. A
   folder git does not manage is not added until you say so.
3. Switch repositories at any time from the selector at the top of the sidebar. Drag the sidebar's edge to change its
   width (double-click resets it), or fold it to icons with ⌘\ (Ctrl+\ on Windows and Linux).

## 2. Connect an agent

Astra Agent is Astra's own coding agent, built in, and the default: signed in, it is connected for you on your
first project and runs on your Astra credit, so there is nothing to set up. It works in each mission's worktree
on your machine. On its setup under **Agents** you can choose its provider instead: your own Anthropic or OpenAI
key (saved in your keychain, never synced), Astra credit, or Astra Cloud. On Claude with the model left on
**Auto**, Jev picks the model for each step and decides when to compact the context.

Astra runs agents from any other vendor or harness side by side: Claude Code, Codex, Gemini CLI, LangGraph,
a local model (Ollama, LM Studio, llama.cpp), or your own command. To add one:

1. Open **Connect agents** and pick an agent from the catalog.
2. Choose where it runs: this machine, or a runner node on a server.
3. Choose when it may run commands: **Ask me**, **Ask anyone who can steer**, or **Run without asking**.

One agent is enough to start. With two or more, Astra can run them as a pipeline, a swarm or a race.

On the same screen:

- **Disconnect** takes an agent out of Astra. It asks first, because the agent stops what it is doing; its setup
  and its missions stay, and you can connect it again or switch its roles to another agent.

**Skills & MCP**, in the sidebar (on a phone, from the Agents tab), is where you give agents more to work with:

- **Skills** are instructions every agent gets with its task, whatever its vendor: how you write commits, how to
  run the tests.
- **MCP servers** give agents more tools over the Model Context Protocol. Agents that speak the Agent Client
  Protocol (Claude Code, Codex, Gemini CLI) get them. A token a server needs is typed on the machine that runs
  the agent and never leaves it.

### Claude Code for every seat

Connect **Claude Code** (it runs the Claude Code CLI through `claude-agent-acp`) and new missions put every
role on it: planner, builder, tester and reviewer all run as Claude Code. Astra's rules still pick the shape
(solo, pipeline, swarm, race or review loop) on your computer, and the team is set when the mission starts.

The setting is **Run every seat on Claude Code** in **Settings → Agents**, and under **Team** on the new mission
screen. It is on whenever Claude Code is connected; turn it off to build teams from every connected agent, as
before. It is kept on each device. Pressing **Customize** on the new mission screen still lets you seat anyone.

### Skills and MCP servers from the gallery

Under your own skills is a gallery of ready-made ones. Search it, open one to read it in full, and press **Add**.
It becomes an ordinary skill that you can edit or delete like your own.

- **Design**: frontend design, design-system fidelity, an accessibility pass, responsive layouts, a visual check.
- **[DevKits](https://github.com/MarkCodering/DevKits)**: agentic software delivery.
- **[SecKits](https://github.com/MarkCodering/SecKits)**: security audits, code review, threat models.
- **[LabKits](https://github.com/MarkCodering/LabKits)**: papers, mathematics, experiments.

Every skill that is on goes into every agent's brief, which has room for 24 KB of them, so turn on the ones you
use. The bar above your skills shows how full it is; a skill with no room is added turned off.

The **MCP servers** tab has a gallery of servers checked against their publishers' documentation. A search of three
letters or more also looks in the [official MCP Registry](https://registry.modelcontextprotocol.io), which is sent
the words you type and nothing else. Publishers Astra knows come first. Anyone can publish there, so a result only
fills in the form: check the command or URL before you save it. Astra sends a server the headers and variables you
give it; one that only takes a sign-in through the browser will not work.

### Plugins

A plugin adds skills, agent types and MCP servers in one step, and removes them in one step. In
**Skills & MCP → Plugins**, open one that comes with Astra or press **Open plugin file** for one you were given, read
what it adds, and press **Install plugin**. To write your own, see [PLUGINS.md](PLUGINS.md).

## 3. Start your first mission

A mission is one goal you give your agents. Astra decides how to organise them, gives each a role (planner,
builder, tester, reviewer, writer), and tracks everything in one thread. You do not pick agents or roles to start
one.

1. On Home, describe the goal in plain words, as you would to a teammate.
2. Optionally say when it is done and what must not change, on lines of their own. `/done` and
   `/constraint` add the headings; every agent is held to them.

   ```text
   Add token-bucket rate limiting to the gateway.

   Done when:
   - The gateway tests pass

   Constraints:
   - The public API stays unchanged
   ```

3. Press **Start mission**, or Enter in the prompt on Home (Shift+Enter starts a new line; on **New mission** and
   on phones Enter is a new line, and ⌘ Enter or Ctrl Enter starts it).

That is all a mission needs. Astra reads the goal, picks one of five shapes (Solo, Pipeline, Swarm, Race, Review
loop) and seats the team from your connected agents. To set something yourself, type it in the prompt:

| Type                                                           | To                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------- |
| `/plan` · `/chat` · `/build`                                   | Say what the agents may do: only plan, only talk, or change the code |
| `/race` · `/swarm` · `/pipeline` · `/loop` · `/solo` · `/auto` | Choose how they are organised, or leave it to Astra                  |
| `/done` · `/constraint`                                        | Say when it is done, or what must not change                         |
| `/repo` · `/branch`                                            | Work on another repository, or start from another branch             |
| `/options`                                                     | Open **New mission**, with the team, the branch and the people       |
| `@` and a file                                                 | Point the agents at it                                               |
| `@` and an agent                                               | Give it every seat; name several and the team comes from those alone |

What you set shows as a chip under the prompt; press it to take it back. The line below says what the prompt comes
to: its shape, its seats and who fills them. **More options** opens **New mission** too, where **Customize** lets
you choose the team by hand and **Options** holds the work mode and branch.

On Astra Cloud, Auto asks a decision model (Jev) and shows how sure it was. When it is not sure, the mission waits
under **Needs you** with the likeliest shapes as buttons: pick one, on the map or in the thread, and it starts.
The composer says when the prompt is sent to the model, and **Decide on this computer** keeps it local.

The **Map** shows the mission round that decision: who decided and the odds, each agent with its task, time and
last step, and the hand-offs between them lighting up as work moves.

Start small: a bug fix or a focused feature shows you the whole loop in a few minutes.

## 4. Steer an agent

You stay in charge while agents work. A message in the thread changes course without starting over.

1. Open the mission thread and watch each agent post its plan and log.
2. Type `@` to address one agent, or write to all of them.
3. Type `/btw` to ask a side question without interrupting the work.

The **Map** view shows every agent, task and dependency of a mission at a glance.

With several missions going, open **Mission Control**. Ask the commander, Astra's built-in agent, anything about
them. Beside the conversation, three views show all of them at once: **Radar** (what needs you is closest),
**Activity** (what happened last) and **Tickets** (where every task stands). Click a mission in any view to ask
about that one, and to answer what it is waiting for.

In the desktop app, **Issues** beside those views lists what your team has open in GitHub, Linear, Jira and Asana:

1. Open **Issues** and connect a tracker. GitHub uses the app's GitHub sign-in; the others take an API key, which
   stays in this computer's keychain.
2. Open an issue and choose **Start a mission**. Read the goal before you start it: the issue's text is quoted in it.
3. Click the mission in Mission Control to post an update on the issue, or to finish it. Astra writes nothing to a
   tracker until you press the button.

Pasting an issue's address into any mission's goal links the two as well.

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

| Term        | Meaning                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| Mission     | One goal for your agents, on one repository and branch.                                                           |
| Auto        | Astra reads the goal, picks a shape for the agents and seats the team. It asks you when it is not sure.           |
| Solo        | One agent does the whole thing.                                                                                   |
| Pipeline    | Agents take roles (plan, build, test, review) and work one after another.                                         |
| Swarm       | A planner slices the work; builders take a slice each, in parallel.                                               |
| Race        | Each builder attempts the whole goal; you pick the best result.                                                   |
| Review loop | A builder and a reviewer go rounds until the work passes.                                                         |
| Steer       | Message agents mid-mission to change course without starting over.                                                |
| Needs you   | Approvals and choices waiting on you, on every device.                                                            |
| Commander   | The built-in Astra Agent in Mission Control. It reads how every mission stands and answers; it changes nothing.   |
| Runner node | The machine that runs agents and keeps your keys: the desktop app, or `astrad`.                                   |
| Astra Agent | Astra's own coding agent, built in: your Anthropic or OpenAI key, or your Astra credit. Nothing to set up.        |
| Relay       | The sync server (`astra-server`). It passes ops between devices and meters Astra credit. It never sees your keys. |

## Shortcuts

| Action                                  | macOS  | Windows and Linux |
| --------------------------------------- | ------ | ----------------- |
| Go to anything, run any action          | ⌘K     | Ctrl K            |
| Start the mission you are typing        | ⌘ ↵    | Ctrl Enter        |
| Open Settings                           | ⌘,     | Ctrl ,            |
| Show or hide the terminal (desktop app) | Ctrl ` | Ctrl `            |
| Zoom in, zoom out (desktop app)         | ⌘+, ⌘- | Ctrl +, Ctrl -    |
| Actual size (desktop app)               | ⌘0     | Ctrl 0            |

## Next

- Add a server as a runner node: see _Full stack locally_ in the [README](../README.md).
- Host the relay and web app yourself: [DEPLOY-GCP.md](DEPLOY-GCP.md).
- How it all works: [ARCHITECTURE.md](ARCHITECTURE.md).
