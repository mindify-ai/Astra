import { sha256 } from '@noble/hashes/sha2.js'
import type { AgentSecretName } from './agentSecrets'
import { speaksAcp } from './commandLine'
import type { AgentConnection, McpServer, McpTransport, McpValue } from './types'

/** The name of Astra's own MCP server; a workspace server may not take it. */
export const MCP_RESERVED_NAME = 'astra-thermal'

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/**
 * Lowercase hex SHA-256 of a transport as compact JSON: `["stdio", command, [args], [[name, value]…]]` or
 * `["http", url, [[name, value]…]]`. The runner node computes the same string
 * (`crates/astra-runtime/src/mcp.rs`); `fixtures/mcp-conformance.json` pins both.
 */
export function mcpFingerprint(transport: McpTransport): string {
  const pairs = (values: McpValue[]) => values.map((v) => [v.name, v.value])
  const canonical =
    transport.type === 'stdio'
      ? ['stdio', transport.command, transport.args, pairs(transport.env)]
      : ['http', transport.url, pairs(transport.headers)]
  return toHex(sha256(new TextEncoder().encode(JSON.stringify(canonical))))
}

/**
 * The name a runner node keeps a transport's secret `variable` under. It contains the transport's fingerprint,
 * so a value typed for one command, argument list or URL is never handed to another: an edit changes the name,
 * and the value has to be typed again by someone who sees what it now goes to.
 */
export function mcpSecretName(transport: McpTransport, variable: string): AgentSecretName {
  const name = variable
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
  return `mcp_${mcpFingerprint(transport).slice(0, 16)}_${name}`
}

/** The variables and headers of a transport. */
export const mcpValues = (transport: McpTransport): McpValue[] =>
  transport.type === 'stdio' ? transport.env : transport.headers

/** The names of a transport's secrets: the values each runner node has to be given. */
export const mcpSecrets = (transport: McpTransport): string[] =>
  mcpValues(transport)
    .filter((v) => v.value === null && v.name.trim() !== '')
    .map((v) => v.name.trim())

/** Whether an agent's sessions are given the workspace's MCP servers: only agents spoken to over ACP. */
export function takesMcpServers(agent: Pick<AgentConnection, 'adapter'>): boolean {
  const a = agent.adapter
  if (!a) return false
  return a.type === 'acp' || a.type === 'opencode' || (a.type === 'command' && speaksAcp(a.command, a.args))
}

/** Why a server can't be saved as it is, or null. The runner node leaves such a server out too. */
export function mcpServerProblem(
  draft: Pick<McpServer, 'name' | 'transport'>,
  others: Pick<McpServer, 'name'>[],
): string | null {
  const name = draft.name.trim()
  if (!name) return 'Give the server a name'
  if (name === MCP_RESERVED_NAME) return `${MCP_RESERVED_NAME} is Astra's own server`
  if (others.some((o) => o.name.trim() === name)) return 'Another server has this name'
  const t = draft.transport
  if (t.type === 'stdio') {
    if (!t.command.trim()) return 'Enter the command that starts the server'
  } else {
    let url: URL
    try {
      url = new URL(t.url.trim())
    } catch {
      return 'Enter the server URL, like https://mcp.example.com/mcp'
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'The URL must start with https://'
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (t.headers.some((h) => h.value === null) && url.protocol !== 'https:' && !local)
      return 'A secret header is only sent over https'
  }
  if (mcpValues(t).some((v) => !v.name.trim())) return 'Every variable and header needs a name'
  return null
}
