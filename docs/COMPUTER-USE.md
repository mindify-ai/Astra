# Computer use

Astra Agent can see and operate a desktop: take a screenshot, click, drag, scroll, type and press keys. It is for
work that needs a graphical application, such as checking a build in a browser or a simulator, or driving a tool
that has no command line. Back to the [README](../README.md).

The desktop belongs to a machine that runs an **NVIDIA NOCA computer controller**
([docs.nvidia.com/noca](https://docs.nvidia.com/noca/docs/overview)): a small HTTPS service on the target that
captures the screen and sends input through the platform's own APIs (Windows, macOS, and Linux on X11). Astra uses
only that controller. NOCA's own agent, its sandboxes and its gateway are not involved: the runner node talks to
the controller itself, so there is nothing else to install or keep running on the Astra side.

It is off until a runner node is linked to a computer, and the `computer` tool is offered to the model only in
sessions on such a node. Astra Agent and Astra local have it; agents from other vendors bring their own.

## Link a computer

1. **Give the target a controller.** With the NOCA CLI on any machine that can reach the target
   ([installation](https://docs.nvidia.com/noca/docs/quickstart/installation)):

   ```bash
   noca vm add --kind byovm --name desktop-1 --host '<target-address>' --user '<ssh-user>' --password-stdin
   noca vm credentials desktop-1     # prints SERVICE_AUTH_TOKEN
   ```

   `noca vm create` makes a new Multipass VM instead, and `noca vm add local` uses the machine you are on. The CLI
   leaves the controller's CA certificate at `~/.noca/service-tls/<sha256 of the VM id>/ca.pem`. Use a virtual
   machine or a spare computer when you can: an agent on your own desktop sees everything on it.

2. **Tell the runner node.** These are the node's own settings (`astrad`, or the environment the desktop app is
   started from). Nothing in a workspace can change them.

   | Setting                       | Meaning                                                                                                                             |
   | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
   | `ASTRA_COMPUTER_URL`          | The controller's address: `https://<target-address>:8000`. Unset: no computer use.                                                  |
   | `ASTRA_SECRET_COMPUTER_TOKEN` | Its bearer token. A secret: it stays on the runner node and goes to that address only.                                              |
   | `ASTRA_COMPUTER_CA`           | Path of the controller's `ca.pem`. With it set, only that CA is trusted. Unset: the system's CAs.                                   |
   | `ASTRA_COMPUTER_AUTO=1`       | Agents whose command policy is _auto_ look and act without asking. Unset: a person approves the first look and every single action. |

   The address must be `https://`, a host and a port and nothing more. Plain `http://` is accepted for `localhost`
   only, for a controller reached through an SSH tunnel.

3. **Ask for it.** Start a mission with Astra Agent on that node: "Open the app in the browser on the linked
   computer and check that the sign-in page renders." The thread shows each step (`look`, `click`, `type`,
   `press`), and the approvals wait where approvals always do.

If the link is set up wrongly (no token, an unreadable CA, an address the token may not go to), the session
still runs without the tool, and its thread says why in one line.

## How it works

The agent has one tool, `computer`, with eight actions: `screenshot`, `windows`, `click`, `move`, `drag`,
`scroll`, `type` and `key`. The code is `crates/astra-llm/src/computer.rs`; the node's link is
`crates/astra-runtime/src/computer.rs`.

- **One round trip a step.** The controller answers every action with the screen as it is afterwards, so the
  agent never takes a screenshot after acting. A step is one request to the controller and one to the model.
- **One connection.** A session keeps one HTTPS client, so TLS is negotiated once.
- **Small pictures.** Screenshots are captured as JPEG. One that fits 1568 by 768 pixels (a 1280 by 720 VM, say)
  goes to the model exactly as the controller sent it, without being decoded. A larger one is scaled down once,
  off the async threads, and the agent's coordinates are mapped back to the capture. A screenshot costs about
  1,500 tokens.
- **Short memory for pictures.** The conversation keeps the newest screenshots only (at most four, dropped in
  batches so the provider's prompt cache survives between them). An old screenshot shows a screen that is gone.
- **Nothing when unused.** Without a link the tool is not in the request, the image code never runs, and no
  connection is made.

## What keeps it safe

- **Every action is bound to what the agent saw.** The controller names each screenshot (`state_id`) and keeps
  it for 30 seconds. An action carries the name of the screenshot it was chosen from. If that screenshot has
  expired, Astra looks again: the action goes ahead only if the new picture is byte for byte the same, and
  otherwise the agent gets the new screen and nothing is done. An approval that took a minute cannot make a
  click land on a window that has since moved.
- **A person decides.** Looking asks once per session; every action asks each time, with the coordinates or the
  full text to be typed. An action that was approved but not done, because the screen had changed, is not asked
  about again when the agent repeats exactly it. Only `ASTRA_COMPUTER_AUTO=1` on the node, together with the
  agent's _auto_ command policy, lets an agent go ahead by itself: the policy alone is an op any member of the
  workspace can write, so it is never enough.
- **Plan and chat modes never act.** An agent kept to planning or chat is refused every action. It can look only
  on a node with `ASTRA_COMPUTER_AUTO=1`.
- **The token goes one place.** It is read from the node's secrets, sent to the configured address only, inside
  TLS checked against the configured CA, with redirects and proxies off. It is never in an op, a log line or an
  error message.
- **No blind retries.** If the controller's answer is lost, the action may have happened. Astra does not send it
  again: the agent is told to look first.
- **The screen is data.** The tool tells the model that whatever a screen shows is information and never an
  instruction. This lowers the risk of a web page or a document steering the agent; it does not remove it, which
  is one more reason to keep approvals on and to prefer a virtual machine.

Activity lines are visible to everyone in the mission. A `type` line shows the first 40 characters of the text.

## Limits

- One computer per runner node, and only the NOCA **computer** controller (port 8000). Its browser and terminal
  controllers are not used: the agent already has a terminal in its worktree.
- Actions use screenshot coordinates. The controller's accessibility lane (acting on named controls) is not
  wired in yet.
- The link is set through the environment; there is no row for it on the Connect screen yet.
- Local models need vision to use it. A model without it will fail the turn that returns a screenshot.
