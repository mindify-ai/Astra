// Search over the official MCP Registry. Anyone may publish there, and what an entry says is its author's word: a
// result is only ever a draft of an MCP server, for a person to read and save.

import { formatCommandLine } from './commandLine'
import { knownPublishers, type McpPublisher, mcpPublisher } from './mcpCatalog'
import type { McpTransport, McpValue } from './types'

export const MCP_REGISTRY_HOST = 'registry.modelcontextprotocol.io'
/** The registry answers searches of three letters or more. */
export const MIN_REGISTRY_QUERY = 3

export interface RegistryServer {
  /** The registry's name for it: `com.stripe/mcp`. */
  id: string
  title: string
  description: string
  version: string
  publisher: McpPublisher
  /** Its repository or website. */
  url: string | null
  /** A name to give it in the workspace. */
  name: string
  /** How Astra would reach it, or null when it cannot; `why` says why. */
  transport: McpTransport | null
  why: string | null
  /** Parts of the command or URL still to be filled in, as they are written there: `{region}`, `<path>`. */
  fill: string[]
  /** What it takes that the draft leaves out. */
  optional: string[]
}

export interface RegistryResults {
  /** From publishers Astra knows. */
  known: RegistryServer[]
  others: RegistryServer[]
  /** The registry has more than it returned. */
  more: boolean
}

export interface McpRegistry {
  /** Rejects with a readable `Error`, or with an `AbortError` when `signal` aborts. */
  search: (query: string, signal?: AbortSignal) => Promise<RegistryResults>
}

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : [])
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** An https address without credentials in it, or null. */
function webUrl(v: unknown): string | null {
  try {
    const u = new URL(str(v))
    return u.protocol === 'https:' && !u.username && !u.password ? str(v) : null
  } catch {
    return null
  }
}

const placeholders = (text: string): string[] => text.match(/\{[^{}\s]+\}/g) ?? []

/** Variables or headers: the required ones become rows, the rest are named. A secret never gets a value here. */
function values(inputs: Json[]): { values: McpValue[]; optional: string[] } {
  const out: { values: McpValue[]; optional: string[] } = { values: [], optional: [] }
  for (const i of inputs) {
    const name = str(i.name).trim()
    if (!name) continue
    const value = str(i.value) || str(i.default)
    if (i.isRequired !== true && !str(i.value)) out.optional.push(name)
    else {
      const plain = i.isSecret !== true && value !== '' && placeholders(value).length === 0
      out.values.push({ name, value: plain ? value : null })
    }
  }
  return out
}

/** Command-line arguments. Null when one is a secret: a command is shared with the workspace, so none can be in it. */
function args(inputs: Json[]): string[] | null {
  const out: string[] = []
  for (const a of inputs) {
    if (a.isRequired !== true && !str(a.value)) continue
    if (a.isSecret === true) return null
    const flag = str(a.name)
    const value = str(a.value) || str(a.default)
    if (a.type === 'named') {
      if (flag) out.push(flag)
      if (value) out.push(value)
    } else out.push(value || `<${str(a.valueHint) || flag || 'value'}>`)
  }
  return out
}

const PACKAGE = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
const IMAGE = /^[a-z0-9][\w./:@-]*$/i
const VERSION = /^\w[\w.+-]*$/

type Reach = Pick<RegistryServer, 'transport' | 'why' | 'fill' | 'optional'>
const cannot = (why: string): Reach => ({ transport: null, why, fill: [], optional: [] })

function remote(r: Json): Reach | null {
  const url = str(r.url)
  if (str(r.type) !== 'streamable-http' || !webUrl(url.replace(/[{}]/g, ''))) return null
  const h = values(list(r.headers))
  return {
    transport: { type: 'http', url, headers: h.values },
    why: null,
    fill: placeholders(url),
    optional: h.optional,
  }
}

function pack(p: Json): Reach | null {
  if (str(obj(p.transport).type) !== 'stdio') return null
  const id = str(p.identifier)
  const version = str(p.version)
  const env = values(list(p.environmentVariables))
  const before = args(list(p.runtimeArguments))
  const after = args(list(p.packageArguments))
  if (!before || !after)
    return cannot('It takes a secret on its command line, which Astra shares with the workspace.')
  let words: string[]
  const kind = str(p.registryType)
  if (kind === 'npm' || kind === 'pypi') {
    if (!PACKAGE.test(id) || (version && !VERSION.test(version))) return null
    const spec = version ? `${id}@${version}` : id
    words =
      kind === 'npm' ? ['npx', '-y', ...before.filter((a) => a !== '-y'), spec] : ['uvx', ...before, spec]
  } else if (kind === 'oci') {
    if (!IMAGE.test(id)) return null
    words = ['docker', 'run', '-i', '--rm', ...env.values.flatMap((v) => ['-e', v.name]), ...before, id]
  } else return null
  const [command = '', ...rest] = [...words, ...after]
  return {
    transport: { type: 'stdio', command, args: rest, env: env.values },
    why: null,
    fill: rest.flatMap((w) => (/^<[^<>]+>$/.test(w) ? [w] : placeholders(w))),
    optional: env.optional,
  }
}

/** The first way to reach a server that Astra has: a URL, else a package it can start. */
function reach(server: Json): Reach {
  const ways = [...list(server.remotes).map(remote), ...list(server.packages).map(pack)].filter((w) => !!w)
  return (
    ways.find((w) => w.transport) ??
    ways[0] ??
    cannot(
      'Astra reaches servers over streamable HTTP, npm, PyPI or Docker, and this one offers none of them.',
    )
  )
}

/** A short name for agents to see: the last part, or the publisher's when that says nothing (`com.stripe/mcp`). */
function shortName(id: string): string {
  const [namespace = '', last = ''] = id.toLowerCase().split('/')
  const bare = last.replace(/(^|[-_.])(mcp|server)(?=$|[-_.])/g, '').replace(/^[-_.]+|[-_.]+$/g, '')
  if (bare) return bare
  return (
    namespace
      .split('.')
      .filter((p) => p !== 'mcp')
      .at(-1) || 'server'
  )
}

/** One entry of the registry's list, or null when it is not a server that can be shown. */
export function registryServer(entry: unknown): RegistryServer | null {
  const server = obj(obj(entry).server)
  const meta = obj(obj(obj(entry)._meta)['io.modelcontextprotocol.registry/official'])
  const id = str(server.name)
  if (!/^[\w.-]+\/[\w.-]+$/.test(id)) return null
  if ((str(meta.status) && meta.status !== 'active') || meta.isLatest === false) return null
  return {
    id,
    title: str(server.title) || id,
    description: str(server.description),
    version: str(server.version),
    publisher: mcpPublisher(id),
    url: webUrl(obj(server.repository).url) ?? webUrl(server.websiteUrl),
    name: shortName(id),
    ...reach(server),
  }
}

/** The part of a draft still to be filled in, if any: it would be saved as it is written. */
export function unfilled(transport: McpTransport, fill: readonly string[]): string | null {
  const text =
    transport.type === 'http' ? transport.url : formatCommandLine(transport.command, transport.args)
  return fill.find((f) => text.includes(f)) ?? null
}

export class RegistryUnavailable extends Error {}

/** The official registry, over the network. Only the words searched for are sent. */
export class OfficialMcpRegistry implements McpRegistry {
  constructor(
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
    private readonly timeoutMs = 10_000,
  ) {}

  private async page(search: string, signal?: AbortSignal): Promise<{ entries: unknown[]; more: boolean }> {
    const url = new URL(`https://${MCP_REGISTRY_HOST}/v0.1/servers`)
    url.search = new URLSearchParams({ search, limit: '100', version: 'latest' }).toString()
    const timeout = AbortSignal.timeout(this.timeoutMs)
    let body: unknown
    try {
      const res = await this.fetchImpl(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      })
      if (!res.ok) throw new RegistryUnavailable(`The MCP Registry answered ${res.status}.`)
      body = await res.json()
    } catch (e) {
      if (signal?.aborted || e instanceof RegistryUnavailable) throw e
      throw new RegistryUnavailable('The MCP Registry did not answer.')
    }
    const { servers, metadata } = obj(body)
    return { entries: Array.isArray(servers) ? servers : [], more: !!str(obj(metadata).nextCursor) }
  }

  async search(query: string, signal?: AbortSignal): Promise<RegistryResults> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    // The registry matches one piece of a server's name, so it gets the longest word and the rest are matched here.
    const main = words.reduce((a, b) => (b.length > a.length ? b : a), '')
    if (main.length < MIN_REGISTRY_QUERY) return { known: [], others: [], more: false }
    // Results come by name, a page at a time: `github` alone would be a page of other people's io.github.* servers.
    // So a publisher Astra knows is also asked for by its namespace.
    const direct = knownPublishers.filter((p) => p.name.toLowerCase().includes(main)).slice(0, 3)
    const [first, ...extra] = await Promise.all([
      this.page(main, signal),
      ...direct.map((p) => this.page(p.namespace, signal).catch(() => ({ entries: [], more: false }))),
    ])
    const found = new Map<string, RegistryServer>()
    for (const entry of [...extra.flatMap((e) => e.entries), ...(first?.entries ?? [])]) {
      const s = registryServer(entry)
      if (!s) continue
      const text = `${s.id} ${s.title} ${s.description} ${s.publisher.known ?? ''}`.toLowerCase()
      if (words.every((w) => text.includes(w))) found.set(s.id, s)
    }
    // One whose own name has the word comes before one whose publisher's does.
    const rank = (s: RegistryServer) => (s.id.split('/')[1]?.toLowerCase().includes(main) ? 0 : 1)
    const all = [...found.values()].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
    return {
      known: all.filter((s) => s.publisher.known),
      others: all.filter((s) => !s.publisher.known),
      more: first?.more ?? false,
    }
  }
}

/** A registry with the entries it is given, in the registry's own format; for tests and offline work. */
export class MockMcpRegistry implements McpRegistry {
  readonly searches: string[] = []
  constructor(
    private readonly entries: readonly unknown[] = [],
    private readonly fail: string | null = null,
  ) {}
  async search(query: string): Promise<RegistryResults> {
    this.searches.push(query)
    if (this.fail) throw new RegistryUnavailable(this.fail)
    const all = this.entries
      .map(registryServer)
      .filter((s) => !!s)
      .filter((s) => s.id.toLowerCase().includes(query.trim().toLowerCase()))
    return {
      known: all.filter((s) => s.publisher.known),
      others: all.filter((s) => !s.publisher.known),
      more: false,
    }
  }
}
