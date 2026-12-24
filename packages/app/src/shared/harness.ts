import { type AgentConnection, type State, slugify, type WorkMode } from '@astra/client'
import { agentOf, missionAgents, roleName } from '../select'

/** Which command-line harness an agent runs on, for its slash commands. */
export type Harness = 'claude' | 'codex' | 'astra'

export interface SlashCommand {
  /** Without the slash: `compact`. */
  name: string
  /** What it takes after the name, shown as a hint: `[instructions]`. */
  args?: string
  description: string
  harness: Harness
}

/** A command that changes the draft it is typed in, the moment it is picked, and is never part of the text. */
export interface DraftCommand {
  /** Without the slash: `race`. */
  name: string
  description: string
  /** What it changes, shown at the end of its row: `HOW`. */
  tag: string
  /** Other words that find it: `review` for `loop`. */
  keywords?: string[]
  /** Takes the text without the command; what it returns, if anything, replaces it. */
  run?: (text: string) => string | undefined
  /** For a command that takes a value (`/branch develop`): the values that match what was typed after it. */
  choices?: (query: string) => DraftChoice[]
}

export interface DraftChoice {
  value: string
  detail?: string
  pick: () => void
}

/** The draft commands `query` could be the start of, by name first and then by their other words. */
export function matchDraftCommands(commands: DraftCommand[], query: string): DraftCommand[] {
  const q = query.toLowerCase()
  const byName = commands.filter((c) => c.name.startsWith(q))
  const byWord = commands.filter((c) => !byName.includes(c) && c.keywords?.some((k) => k.startsWith(q)))
  return [...byName, ...byWord]
}

/**
 * The draft command being typed at the caret, if any: anywhere a word can start, unlike a message to an agent.
 * With `command` set, its name is complete and `query` is the value typed after it.
 */
export function activeDraftToken(
  text: string,
  caret: number,
  commands: DraftCommand[],
): { command: DraftCommand | null; query: string; start: number } | null {
  const before = text.slice(0, caret)
  const name = /(?:^|\s)\/([\w-]*)$/.exec(before)
  if (name) {
    const query = name[1] ?? ''
    return { command: null, query, start: caret - query.length - 1 }
  }
  const value = /(?:^|\s)(\/([\w-]+) +(\S*))$/.exec(before)
  const command = value ? commands.find((c) => c.choices && c.name === value[2]) : undefined
  if (!value || !command) return null
  return { command, query: value[3] ?? '', start: caret - (value[1]?.length ?? 0) }
}

/** `text` without what lies between `start` and `end`, and without the double space that would leave. */
export function cut(text: string, start: number, end: number): string {
  const before = text.slice(0, start)
  const after = text.slice(end)
  return before + (/(^|\s)$/.test(before) ? after.replace(/^ /, '') : after)
}

/**
 * Commands the composer offers after `/`. They are sent as the message text, as typed, and the agent's harness
 * runs them (Claude Code and Codex read a prompt that starts with `/` as a command). Only commands that make
 * sense for an agent working headless in a worktree are listed: no login, terminal or editor setup.
 * `astra` commands are handled here, in the app.
 */
export const slashCommands: SlashCommand[] = [
  // Astra
  {
    name: 'btw',
    args: '<question>',
    description: 'Ask a side question; the agents and the thread carry on',
    harness: 'astra',
  },
  {
    name: 'plan',
    args: '[message]',
    description: 'Plan only: the agents read and propose a plan, changing nothing',
    harness: 'astra',
  },
  {
    name: 'chat',
    args: '[message]',
    description: 'Chat only: talk it through with the agents, changing nothing',
    harness: 'astra',
  },
  {
    name: 'build',
    args: '[message]',
    description: 'Let the agents edit files and run commands again',
    harness: 'astra',
  },
  // Claude Code
  {
    name: 'compact',
    args: '[instructions]',
    description: 'Summarise the conversation to free context',
    harness: 'claude',
  },
  { name: 'clear', description: 'Start the conversation over', harness: 'claude' },
  {
    name: 'review',
    args: '[PR]',
    description: 'Review a pull request or the current changes',
    harness: 'claude',
  },
  { name: 'security-review', description: 'Review pending changes for security issues', harness: 'claude' },
  { name: 'init', description: 'Write a CLAUDE.md that documents the codebase', harness: 'claude' },
  {
    name: 'pr-comments',
    args: '[PR]',
    description: 'Fetch the comments on a pull request',
    harness: 'claude',
  },
  { name: 'memory', description: 'Edit the CLAUDE.md memory files', harness: 'claude' },
  { name: 'model', args: '[model]', description: 'Show or change the model', harness: 'claude' },
  { name: 'context', description: 'Show how the context window is used', harness: 'claude' },
  { name: 'cost', description: 'Show token usage for this session', harness: 'claude' },
  { name: 'todos', description: 'List the current to-do items', harness: 'claude' },
  { name: 'agents', description: 'Manage subagents', harness: 'claude' },
  { name: 'mcp', description: 'Show MCP servers and their tools', harness: 'claude' },
  {
    name: 'add-dir',
    args: '<path>',
    description: 'Let the agent work in another directory',
    harness: 'claude',
  },
  { name: 'status', description: 'Show version, model and account', harness: 'claude' },
  // Codex
  { name: 'review', description: 'Review the working tree for problems', harness: 'codex' },
  { name: 'compact', description: 'Summarise the conversation to free context', harness: 'codex' },
  { name: 'new', description: 'Start a new conversation', harness: 'codex' },
  { name: 'init', description: 'Write an AGENTS.md with instructions for Codex', harness: 'codex' },
  { name: 'diff', description: 'Show the git diff, including untracked files', harness: 'codex' },
  { name: 'undo', description: 'Undo the last turn’s changes', harness: 'codex' },
  { name: 'model', args: '[model]', description: 'Choose the model and reasoning effort', harness: 'codex' },
  { name: 'approvals', description: 'Choose what Codex may do without asking', harness: 'codex' },
  { name: 'mention', args: '<path>', description: 'Point Codex at a file', harness: 'codex' },
  { name: 'mcp', description: 'List the configured MCP tools', harness: 'codex' },
  { name: 'status', description: 'Show the session configuration and token usage', harness: 'codex' },
]

export const harnessLabel: Record<Harness, string> = {
  claude: 'CLAUDE CODE',
  codex: 'CODEX',
  astra: 'ASTRA',
}

/** The harness an agent connection runs on, from its id, name and adapter command; null for others. */
export function harnessOf(agent: AgentConnection | undefined): Harness | null {
  if (!agent) return null
  const command = agent.adapter && 'command' in agent.adapter ? agent.adapter.command : ''
  const hay = `${agent.id} ${agent.name} ${command}`.toLowerCase()
  if (hay.includes('codex')) return 'codex'
  if (hay.includes('claude')) return 'claude'
  return null
}

/** The harnesses the given mission agents run on (the target agent's alone when `to` is set). */
export function missionHarnesses(s: State, missionId: string, to: string | null): Set<Harness> {
  const out = new Set<Harness>()
  for (const ma of missionAgents(s, missionId)) {
    if (to && ma.id !== to) continue
    const h = harnessOf(agentOf(s, ma))
    if (h) out.add(h)
  }
  return out
}

/** Slash commands for a set of harnesses: Astra's own first, then each harness's, one row per name+harness. */
export function commandsFor(harnesses: ReadonlySet<Harness>, includeAstra = true): SlashCommand[] {
  return slashCommands.filter((c) => (c.harness === 'astra' ? includeAstra : harnesses.has(c.harness)))
}

export type MentionKind = 'file' | 'agent'

export interface Mention {
  kind: MentionKind
  /** Inserted after `@`. */
  value: string
  /** Shown in the list. */
  label: string
  detail?: string
  /** For agents: the mission agent to address. */
  missionAgentId?: string
}

/** `@` targets for a mission's agents: `@builder` addresses the Builder. */
export function agentMentions(s: State, missionId: string): Mention[] {
  return missionAgents(s, missionId)
    .filter((ma) => ma.enabled)
    .map((ma) => ({
      kind: 'agent' as const,
      value: roleName[ma.role].toLowerCase(),
      label: roleName[ma.role],
      detail: agentOf(s, ma)?.name,
      missionAgentId: ma.id,
    }))
}

/** What `@` calls a connected agent before it has a role: `@claude-code`. */
export const agentHandle = (a: AgentConnection) => slugify(a.name)

/**
 * The agents a goal names with `@`, in the order it names them: they take every seat of the mission. A mission
 * runs on one runner node, the first one's, so an agent on another node is left out.
 */
export function mentionedAgents(roster: AgentConnection[], goal: string): AgentConnection[] {
  if (!goal.includes('@')) return []
  const named = roster
    .map((agent) => ({ agent, at: mentionIndex(goal, agentHandle(agent)) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((x) => x.agent)
  return onOneNode(named, named)
}

/** The `agents` that can share a mission with `team`: those on its runner node, or that name none. */
export function onOneNode(agents: AgentConnection[], team: AgentConnection[]): AgentConnection[] {
  const node = team.find((a) => a.nodeId)?.nodeId
  return node ? agents.filter((a) => !a.nodeId || a.nodeId === node) : agents
}

/** Where `@handle` stands as a word of its own (not `@handle/pkg` or `@handle.ts`), or -1. */
function mentionIndex(text: string, handle: string): number {
  for (let at = text.indexOf(`@${handle}`); at >= 0; at = text.indexOf(`@${handle}`, at + 1)) {
    const before = text.charAt(at - 1)
    const after = text.slice(at + handle.length + 1, at + handle.length + 3)
    if ((!before || /[\s(]/.test(before)) && !/^(?:[\w/-]|\.\w)/.test(after)) return at
  }
  return -1
}

const looksLikeFile = (t: string) => /^[\w@.-][\w@./-]*\.[\w]+$/.test(t) && !t.includes('://')

/**
 * Files people can `@`-mention without reading the disk: every path a mission on this repository changed or an
 * agent touched. The composer adds the repository's own files when the host can list them.
 */
export function knownFiles(
  s: Pick<State, 'missions' | 'results' | 'messages' | 'missionAgents'>,
  repoId: string,
): string[] {
  const missions = new Set(
    Object.values(s.missions)
      .filter((m) => m.repoId === repoId)
      .map((m) => m.id),
  )
  const out = new Set<string>()
  for (const r of Object.values(s.results)) {
    if (missions.has(r.missionId)) for (const f of r.diff) out.add(f.path)
  }
  for (const m of Object.values(s.messages)) {
    if (!missions.has(m.missionId)) continue
    for (const l of m.log) if (looksLikeFile(l.target)) out.add(l.target)
  }
  for (const ma of Object.values(s.missionAgents)) {
    if (!missions.has(ma.missionId)) continue
    for (const l of ma.latest) if (looksLikeFile(l.target)) out.add(l.target)
  }
  return [...out].sort()
}

/** Ranks `items` against what was typed: prefix matches first, then substring, then subsequence. */
export function rank<T>(items: T[], query: string, key: (t: T) => string, limit = 8): T[] {
  const q = query.toLowerCase()
  if (!q) return items.slice(0, limit)
  const scored: { t: T; score: number }[] = []
  for (const t of items) {
    const k = key(t).toLowerCase()
    const base = k.split('/').pop() ?? k
    let score = -1
    if (base.startsWith(q)) score = 0
    else if (k.startsWith(q)) score = 1
    else if (k.includes(q)) score = 2
    else {
      let i = 0
      for (const ch of k) if (ch === q[i]) i++
      if (i === q.length) score = 3
    }
    if (score >= 0) scored.push({ t, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || key(a.t).length - key(b.t).length)
    .slice(0, limit)
    .map((x) => x.t)
}

/**
 * The `/` or `@` token being typed at the caret, if any. `/` only counts at the start of the message, or after
 * the `@agent` mentions that start it (`@builder /plan`).
 */
export function activeToken(
  text: string,
  caret: number,
): { trigger: '/' | '@'; query: string; start: number } | null {
  const before = text.slice(0, caret)
  const slash = /^((?:@[\w.-]+\s+)*)\/([\w-]*)$/.exec(before)
  if (slash) return { trigger: '/', query: slash[2] ?? '', start: slash[1]?.length ?? 0 }
  const at = /(^|\s)@([\w@./-]*)$/.exec(before)
  if (at) {
    const query = at[2] ?? ''
    return { trigger: '@', query, start: caret - query.length - 1 }
  }
  return null
}

/** A message that is an Astra `/btw` side question: its question, or null. */
export function sideQuestion(text: string): string | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim())
  return m ? (m[1] ?? '').trim() : null
}

/** A message that sets agents' work mode: `/plan`, `@builder /chat`, `/build carry on`. */
export interface WorkDirective {
  workMode: WorkMode
  /** The mission agents named with `@` before the command; null when none were (the message's target). */
  agents: string[] | null
  /** What follows the command, sent to the same agents in the new mode; empty sends nothing. */
  rest: string
}

const workModes: Record<string, WorkMode> = { build: 'build', plan: 'plan', chat: 'chat' }

/**
 * Reads `/build`, `/plan` or `/chat`, optionally after `@agent` mentions. An `@role` names every agent in that
 * role (a race has several builders). Null when the message is not one, or names someone who isn't an agent here.
 */
export function workDirective(text: string, mentions: Mention[]): WorkDirective | null {
  const m = /^((?:@[\w.-]+\s+)*)\/(\w+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  const workMode = m ? workModes[m[2] ?? ''] : undefined
  if (!m || !workMode) return null
  const names = (m[1] ?? '').split(/\s+/).filter(Boolean)
  const agents: string[] = []
  for (const name of names) {
    const hits = mentions.filter((x) => x.kind === 'agent' && `@${x.value}` === name.toLowerCase())
    if (hits.length === 0) return null
    for (const h of hits)
      if (h.missionAgentId && !agents.includes(h.missionAgentId)) agents.push(h.missionAgentId)
  }
  return { workMode, agents: names.length > 0 ? agents : null, rest: (m[3] ?? '').trim() }
}
