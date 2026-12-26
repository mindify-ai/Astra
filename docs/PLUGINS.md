# Writing a plugin

A plugin is one JSON file that adds skills, agent types and MCP servers to a workspace in one step, and takes them
away in one step. It holds text and settings, not code: it can't change Astra's own screens.

## Try one

1. Open **Skills & MCP → Plugins** and press **Copy sample file**, or start from
   [release-notes.astra-plugin.json](../packages/client/src/plugins/release-notes.astra-plugin.json).
2. Change its `id`, `name` and contents, and save it as `<id>.astra-plugin.json`.
3. Press **Open plugin file**, read what it adds, and press **Install plugin**.

Everyone in the workspace gets it.

## The file

```json
{
  "astraPlugin": 1,
  "id": "team-docs",
  "name": "Team docs",
  "version": "1.0.0",
  "author": "Your name",
  "description": "What it is for, in a sentence.",
  "skills": [
    {
      "id": "style",
      "name": "Docs style",
      "description": "Use when you write or edit documentation.",
      "instructions": ["Write in the second person.", "Put the outcome before the steps."]
    }
  ],
  "agentTypes": [
    {
      "id": "editor",
      "name": "Docs editor",
      "role": "reviewer",
      "instructions": "Review documentation changes for accuracy against the code."
    }
  ],
  "mcpServers": [
    {
      "id": "search",
      "name": "docs-search",
      "transport": {
        "type": "http",
        "url": "https://mcp.example.com/mcp",
        "headers": [{ "name": "Authorization" }]
      }
    }
  ]
}
```

| Field                   | Rules                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `astraPlugin`           | The version of this format: `1`                                                           |
| `id`                    | Lowercase letters, digits and dashes, up to 48. Keep it: a new `id` is a different plugin |
| `version`               | Three numbers, like `1.0.0`                                                               |
| `author`, `description` | Optional                                                                                  |
| `skills`                | `id`, `name`, `instructions`, and `description`: when to use it                           |
| `agentTypes`            | `id`, `name`, `instructions`, and `role`: planner, builder, tester, reviewer or writer    |
| `mcpServers`            | `id`, `name` and a `transport`                                                            |

- A plugin needs at least one part, and can have up to 20 of each kind. A part's `id` is unique among its kind.
- `instructions` are text, or a list of lines. One set can be up to 8,000 bytes. A brief carries 24,000 bytes of
  skills in all, shared with the rest of the workspace, so keep them short.
- An agent type doesn't name an agent, because workspaces connect different ones. The person installing picks it.
- A `transport` is `{"type": "stdio", "command", "args", "env"}` or `{"type": "http", "url", "headers"}`. Give an
  `env` entry or header a `value` only when it is not a secret. Without one it is a secret, which is typed on each
  runner node and never synced. **Never put a token in a plugin file.**
- Only agents that speak the Agent Client Protocol (Claude Code, Codex, Gemini CLI) get MCP servers.
- Hidden characters that reorder or conceal text are refused. The file can be up to 200 KB.

## Updating

Raise `version` and open the new file. Parts are matched by `id`: a changed one is replaced, a new one is added and
one that is gone is deleted. Skills and servers someone turned off stay off, and agent types stay on the agent
chosen for them. Edits made to the plugin's parts in the workspace are replaced, and the review says so first.

## What to check before installing

Skills go into every agent's brief, and an MCP server's command runs on the machine the agent runs on, with the
agent's access. The review shows all of it: read it, and install plugins only from people you trust. Astra doesn't
verify who wrote a file.
