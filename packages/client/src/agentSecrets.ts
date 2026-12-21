/**
 * Agent keys the webview may save on this machine (an allowlist; the Rust shell enforces the same one): the
 * Viorant run key, your own Anthropic and OpenAI keys for Astra Agent (and Anthropic's for Astra local), and the
 * secrets of the workspace's MCP servers under the name `mcpSecretName` gives them.
 */
export type AgentSecretName = 'viorant_run_key' | 'anthropic_api_key' | 'openai_api_key' | `mcp_${string}`

/** The run key for agents hosted on Viorant. */
export const VIORANT_RUN_KEY: AgentSecretName = 'viorant_run_key'

/** Your own Anthropic API key: with one saved, Astra Agent and Astra local use it for Claude. */
export const ANTHROPIC_API_KEY: AgentSecretName = 'anthropic_api_key'

/** Your own OpenAI API key: with one saved (and no Anthropic key), Astra Agent uses it. */
export const OPENAI_API_KEY: AgentSecretName = 'openai_api_key'

/** The domain every Viorant-hosted agent lives under. */
export const VIORANT_AGENT_DOMAIN = 'agents.viorant.io'

/**
 * Why the run key may not be sent to `endpoint`, or null if it may. Mirrors `check_endpoint` in
 * `crates/astra-runtime/src/adapters/viorant.rs`, which is the check that counts: `https`, a host under
 * `agents.viorant.io`, the default port, and no user info, query or fragment.
 */
export function viorantEndpointProblem(endpoint: string): string | null {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    return 'Enter the agent URL, like https://agent-….agents.viorant.io'
  }
  if (url.username || url.password) return 'The URL must not contain a user name or password'
  // `URL` reports an empty `?` or `#` as '', but the runner node still refuses it.
  if (url.search || url.hash || /[?#]/.test(endpoint)) return 'The URL must not have a query or fragment'
  if (url.protocol !== 'https:') return 'The URL must start with https://'
  if (url.port) return 'The URL must use the default port'
  const sub = url.hostname.endsWith(`.${VIORANT_AGENT_DOMAIN}`)
    ? url.hostname.slice(0, -(VIORANT_AGENT_DOMAIN.length + 1))
    : ''
  if (!sub || sub.endsWith('.')) return `The host must be under ${VIORANT_AGENT_DOMAIN}`
  return null
}

/**
 * Astra's own agents on Viorant: Astra Agent's, and the one the built-in row pointed at before Astra Agent
 * moved to Astra Cloud. Mirrors `ASTRA_HOSTED` in `crates/astra-runtime/src/adapters/viorant.rs`.
 */
const ASTRA_HOSTED = [
  'agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io',
  'agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io',
]

/**
 * Whether a Viorant row points at one of Astra's own agents. No runner node has a key for those: the runner
 * runs such a row as Astra Agent on Astra Cloud, and the Connect screen shows it that way.
 */
export function astraHostedEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint.trim())
    return url.protocol === 'https:' && ASTRA_HOSTED.includes(url.hostname)
  } catch {
    return false
  }
}

/** The environment variable a headless runner node (`astrad`) reads a secret from. */
export const agentSecretEnvVar = (name: AgentSecretName) => `ASTRA_SECRET_${name.toUpperCase()}`

/**
 * Agent keys on this machine (the desktop app): saved to the OS keychain, where this machine's runner node
 * reads them. Write-only by design: you can ask whether a key is saved, never read it back. Keys never go
 * into an op, so they never reach the relay or another device.
 */
export interface AgentSecretsHost {
  /** Whether a key is saved under `name`. */
  has(name: AgentSecretName): Promise<boolean>
  /** Saves `value` under `name`; an empty value forgets it. */
  set(name: AgentSecretName, value: string): Promise<void>
}

/** The desktop app's keychain, through the Rust shell. */
export const tauriAgentSecrets: AgentSecretsHost = {
  async has(name) {
    const core = await import('@tauri-apps/api/core')
    return core.invoke<boolean>('agent_secret_has', { name })
  },
  async set(name, value) {
    const core = await import('@tauri-apps/api/core')
    try {
      await core.invoke<void>('agent_secret_set', { name, value })
    } catch (e) {
      throw new Error(typeof e === 'string' ? e : e instanceof Error ? e.message : String(e))
    }
  },
}

/** Keys in memory, for tests and design review. Records the names it was asked to save (never the values). */
export class MockAgentSecrets implements AgentSecretsHost {
  readonly saved: AgentSecretName[] = []
  private readonly values = new Map<AgentSecretName, string>()
  constructor(initial: Partial<Record<AgentSecretName, string>> = {}) {
    for (const [k, v] of Object.entries(initial)) if (v) this.values.set(k as AgentSecretName, v)
  }
  async has(name: AgentSecretName) {
    return (this.values.get(name) ?? '').trim() !== ''
  }
  async set(name: AgentSecretName, value: string) {
    this.saved.push(name)
    if (value.trim()) this.values.set(name, value.trim())
    else this.values.delete(name)
  }
}
