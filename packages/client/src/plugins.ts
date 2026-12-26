import { mcpFingerprint, mcpServerProblem } from './mcp'
import releaseNotes from './plugins/release-notes.astra-plugin.json'
import { byteLength, MAX_SKILL_BYTES } from './skills'
import type { AgentType, Entity, Id, McpServer, McpTransport, McpValue, Role, Skill, State } from './types'

// Plugins: one file that adds skills, agent types and MCP servers together, and takes them away together. See
// "Plugins" in docs/PROTOCOL.md.
//
// A plugin adds no entity kind. A desktop app, phone or relay that meets a kind it doesn't know can't read the
// frame it came in, so a new kind would stop every older one in the workspace from syncing. Each part is an
// ordinary entity whose id says which plugin it came from, and the plugin itself is kept as a skill that is off.

/** The version of the file format this Astra reads (the file's `astraPlugin`). */
export const PLUGIN_FORMAT = 1
/** The largest plugin file, in UTF-8 bytes. */
export const MAX_PLUGIN_BYTES = 200_000
const MAX_PARTS = 20

export interface PluginSkill {
  id: string
  name: string
  description: string
  instructions: string
}

export interface PluginAgentType {
  id: string
  name: string
  role: Role
  instructions: string
}

export interface PluginMcpServer {
  id: string
  name: string
  transport: McpTransport
}

/** A plugin file, checked. */
export interface Plugin {
  id: string
  name: string
  version: string
  author: string
  description: string
  skills: PluginSkill[]
  agentTypes: PluginAgentType[]
  mcpServers: PluginMcpServer[]
}

/** Why a file can't be read as a plugin, in words for the person who opened it. */
export class PluginError extends Error {
  override name = 'PluginError'
}

const fail = (message: string): never => {
  throw new PluginError(message)
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Characters that reorder or hide text, so what a person reviews is not what an agent reads. */
const HIDDEN = /[\u200b\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u

const ROLES: readonly string[] = ['planner', 'builder', 'tester', 'reviewer', 'writer'] satisfies Role[]

function text(o: Json, field: string, where: string, max: number, optional = false): string {
  const v = o[field]
  if (v === undefined && optional) return ''
  if (typeof v !== 'string') return fail(`${where} needs "${field}" as text`)
  const s = v.trim()
  if (!s && !optional) return fail(`${where} has an empty "${field}"`)
  if (byteLength(s) > max) return fail(`${where}: "${field}" is over ${max} bytes`)
  if (HIDDEN.test(s)) return fail(`${where}: "${field}" contains hidden characters`)
  return s
}

/** Instructions: text, or an array of lines, which is easier to write and review in JSON. */
function instructions(o: Json, where: string): string {
  const v = o.instructions
  const joined = Array.isArray(v) && v.every((l) => typeof l === 'string') ? v.join('\n') : v
  return text({ instructions: joined }, 'instructions', where, MAX_SKILL_BYTES)
}

function slug(o: Json, where: string): string {
  const id = o.id
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id))
    return fail(`${where} needs an "id" of lowercase letters, digits and dashes, up to 48`)
  return id
}

function parts<T extends { id: string; name: string }>(
  o: Json,
  field: string,
  label: string,
  read: (part: Json, where: string) => T,
): T[] {
  const v = o[field]
  if (v === undefined) return []
  if (!Array.isArray(v)) return fail(`"${field}" must be a list`)
  if (v.length > MAX_PARTS) return fail(`"${field}" has more than ${MAX_PARTS} entries`)
  const seen = new Set<string>()
  return v.map((part, i) => {
    const where = `${label} ${i + 1}`
    if (!isObject(part)) return fail(`${where} must be an object`)
    const out = read(part, where)
    if (seen.has(out.id)) return fail(`Two entries in "${field}" have the id "${out.id}"`)
    seen.add(out.id)
    return out
  })
}

function values(v: unknown, field: string, where: string): McpValue[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) return fail(`${where}: "${field}" must be a list`)
  return v.map((entry) => {
    if (!isObject(entry)) return fail(`${where}: every entry of "${field}" needs a "name"`)
    const name = text(entry, 'name', `${where}, "${field}"`, 200)
    // No value: a secret, which each runner node is given by hand.
    if (entry.value === undefined || entry.value === null) return { name, value: null }
    return { name, value: text(entry, 'value', `${where}, ${name}`, 2_000, true) }
  })
}

function transport(v: unknown, where: string): McpTransport {
  if (!isObject(v)) return fail(`${where} needs a "transport"`)
  if (v.type === 'http')
    return {
      type: 'http',
      url: text(v, 'url', where, 2_000),
      headers: values(v.headers, 'headers', where),
    }
  if (v.type !== 'stdio') return fail(`${where}: the transport "type" must be "stdio" or "http"`)
  const args = v.args ?? []
  if (!Array.isArray(args)) return fail(`${where}: "args" must be a list of text`)
  return {
    type: 'stdio',
    command: text(v, 'command', where, 1_000),
    args: args.map((a) => text({ args: a }, 'args', where, 4_000, true)),
    env: values(v.env, 'env', where),
  }
}

/** Reads a plugin file. Throws a {@link PluginError} that says what to fix. Fields it doesn't know are ignored. */
export function parsePlugin(source: string): Plugin {
  if (byteLength(source) > MAX_PLUGIN_BYTES)
    return fail(`A plugin file can be up to ${MAX_PLUGIN_BYTES / 1000} KB`)
  return readPlugin(source)
}

/** The same without the size limit: an installed plugin's record can come out a little larger than its file. */
function readPlugin(source: string): Plugin {
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch (e) {
    return fail(`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!isObject(raw) || raw.astraPlugin === undefined)
    return fail('Not an Astra plugin: it has no "astraPlugin" version')
  if (raw.astraPlugin !== PLUGIN_FORMAT)
    return fail(
      `This plugin uses format ${JSON.stringify(raw.astraPlugin)}; this Astra reads format ${PLUGIN_FORMAT}`,
    )
  const id = slug(raw, 'The plugin')
  const version = raw.version
  if (typeof version !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version))
    return fail('The plugin needs a "version" like "1.0.0"')
  const plugin: Plugin = {
    id,
    name: text(raw, 'name', 'The plugin', 80),
    version,
    author: text(raw, 'author', 'The plugin', 80, true),
    description: text(raw, 'description', 'The plugin', 400, true),
    skills: parts(raw, 'skills', 'Skill', (p, where) => ({
      id: slug(p, where),
      name: text(p, 'name', where, 80),
      description: text(p, 'description', where, 400, true),
      instructions: instructions(p, where),
    })),
    agentTypes: parts(raw, 'agentTypes', 'Agent type', (p, where) => {
      if (typeof p.role !== 'string' || !ROLES.includes(p.role))
        return fail(`${where} needs a "role": ${ROLES.join(', ')}`)
      return {
        id: slug(p, where),
        name: text(p, 'name', where, 80),
        role: p.role as Role,
        instructions: instructions(p, where),
      }
    }),
    mcpServers: parts(raw, 'mcpServers', 'MCP server', (p, where) => ({
      id: slug(p, where),
      name: text(p, 'name', where, 80),
      transport: transport(p.transport, where),
    })),
  }
  if (plugin.skills.length + plugin.agentTypes.length + plugin.mcpServers.length === 0)
    return fail('The plugin is empty: add a skill, an agent type or an MCP server')
  plugin.mcpServers.forEach((m, i) => {
    const problem = mcpServerProblem(m, plugin.mcpServers.slice(0, i))
    if (problem) fail(`MCP server ${i + 1}: ${problem}`)
  })
  return plugin
}

// ── Ids ─────────────────────────────────────────────────────────────────────

type PartKind = 'skill' | 'agentType' | 'mcpServer'

/** The skill that records an installed plugin. */
export const pluginRecordId = (pluginId: string): Id => `plugin:${pluginId}`
/** Fixed, so installing twice, or on two devices at once, gives one copy. */
export const pluginPartId = (pluginId: string, kind: PartKind, partId: string): Id =>
  `plugin:${pluginId}:${kind}:${partId}`

/** The plugin an entity came from, or null for one made by hand. */
export const pluginIdOf = (entityId: Id): string | null => /^plugin:([a-z0-9-]+)/.exec(entityId)?.[1] ?? null

/** Whether a skill is only the record of an installed plugin: never listed as a skill, and never turned on. */
export const isPluginRecord = (skill: Pick<Skill, 'id'>): boolean => /^plugin:[a-z0-9-]+$/.test(skill.id)

// ── Installed plugins ───────────────────────────────────────────────────────

export interface InstalledPlugin {
  id: string
  /** What was installed, or null when its record is missing or unreadable (it can still be removed). */
  plugin: Plugin | null
  skills: Skill[]
  agentTypes: AgentType[]
  mcpServers: McpServer[]
  /** Someone changed or deleted a part since it was installed. */
  changed: boolean
}

type Parts = Pick<State, 'skills' | 'agentTypes' | 'mcpServers'>

const samePart = (now: Entity | undefined, was: Entity): boolean => {
  if (!now) return false
  if (now.kind === 'skill' && was.kind === 'skill')
    return (
      now.name === was.name && now.description === was.description && now.instructions === was.instructions
    )
  if (now.kind === 'agentType' && was.kind === 'agentType')
    return now.name === was.name && now.role === was.role && now.instructions === was.instructions
  if (now.kind === 'mcpServer' && was.kind === 'mcpServer')
    return now.name === was.name && mcpFingerprint(now.transport) === mcpFingerprint(was.transport)
  return false
}

const partIn = (s: Parts, e: Entity): Entity | undefined =>
  e.kind === 'skill'
    ? s.skills[e.id]
    : e.kind === 'agentType'
      ? s.agentTypes[e.id]
      : e.kind === 'mcpServer'
        ? s.mcpServers[e.id]
        : undefined

/** The plugins of the workspace, by name. */
export function installedPlugins(s: Parts): InstalledPlugin[] {
  const found = new Map<string, InstalledPlugin>()
  const of = (entityId: Id): InstalledPlugin | null => {
    const id = pluginIdOf(entityId)
    if (!id) return null
    const known = found.get(id)
    if (known) return known
    const made = { id, plugin: null, skills: [], agentTypes: [], mcpServers: [], changed: false }
    found.set(id, made)
    return made
  }
  for (const k of Object.values(s.skills)) {
    const p = of(k.id)
    if (!p) continue
    if (!isPluginRecord(k)) {
      p.skills.push(k)
      continue
    }
    try {
      const plugin = readPlugin(k.instructions)
      if (plugin.id === p.id) p.plugin = plugin
    } catch {
      // Edited by hand or by a newer Astra: listed by id, and still removable.
    }
  }
  for (const t of Object.values(s.agentTypes)) of(t.id)?.agentTypes.push(t)
  for (const m of Object.values(s.mcpServers)) of(m.id)?.mcpServers.push(m)
  for (const p of found.values())
    if (p.plugin) p.changed = pluginParts(s, p.plugin, '').some((e) => !samePart(partIn(s, e), e))
  const label = (p: InstalledPlugin) => p.plugin?.name ?? p.id
  return [...found.values()].sort((a, b) => label(a).localeCompare(label(b)) || a.id.localeCompare(b.id))
}

/**
 * The entities a plugin's parts become. A part that is already there keeps whether it is on, and an agent type
 * the agent it runs on; new agent types run on `agentId`.
 */
export function pluginParts(s: Parts, plugin: Plugin, agentId: Id): Entity[] {
  return [
    ...plugin.skills.map((k): Skill => {
      const id = pluginPartId(plugin.id, 'skill', k.id)
      return { ...k, kind: 'skill', id, enabled: s.skills[id]?.enabled ?? true }
    }),
    ...plugin.agentTypes.map((t): AgentType => {
      const id = pluginPartId(plugin.id, 'agentType', t.id)
      return { ...t, kind: 'agentType', id, agentId: s.agentTypes[id]?.agentId ?? agentId }
    }),
    ...plugin.mcpServers.map((m): McpServer => {
      const id = pluginPartId(plugin.id, 'mcpServer', m.id)
      return { ...m, kind: 'mcpServer', id, enabled: s.mcpServers[id]?.enabled ?? true }
    }),
  ]
}

/** The skill that records a plugin. Off, so no runner node puts it in a brief, whatever its version. */
export const pluginRecord = (plugin: Plugin): Skill => ({
  kind: 'skill',
  id: pluginRecordId(plugin.id),
  name: `Plugin: ${plugin.name}`,
  description: 'Keeps track of an installed plugin. Leave it off.',
  instructions: JSON.stringify({ astraPlugin: PLUGIN_FORMAT, ...plugin }),
  enabled: false,
})

/** Whether installing needs an agent for a new agent type to run on. */
export const pluginNeedsAgent = (s: Parts, plugin: Plugin): boolean =>
  plugin.agentTypes.some((t) => !s.agentTypes[pluginPartId(plugin.id, 'agentType', t.id)])

/** Why a plugin can't be installed in this workspace, or null. */
export function pluginProblem(s: Parts, plugin: Plugin): string | null {
  const others = Object.values(s.mcpServers).filter((m) => pluginIdOf(m.id) !== plugin.id)
  for (const m of plugin.mcpServers)
    if (others.some((o) => o.name.trim() === m.name))
      return `This workspace already has an MCP server named ${m.name}. Rename or delete it first.`
  return null
}

/** Whether version `a` is newer than `b`. */
export function isNewerVersion(a: string, b: string): boolean {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

/** The plugins that come with Astra. */
export const pluginCatalog: Plugin[] = [parsePlugin(JSON.stringify(releaseNotes))]

/** The sample plugin's file, to start a new one from. */
export const samplePluginSource: string = `${JSON.stringify(releaseNotes, null, 2)}\n`
