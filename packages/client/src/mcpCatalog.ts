// MCP servers Astra suggests, and the publishers it knows. Each preset was checked against its publisher's own
// documentation, and the ones that need no key against the live server. Astra gives a server headers and variables but
// runs no OAuth sign-in, so a service that takes nothing else is not here.

import type { McpTransport } from './types'

export type McpPresetGroup = 'docs' | 'browser' | 'services' | 'basics'

export interface McpPreset {
  presetId: string
  group: McpPresetGroup
  title: string
  /** What agents see the server as; a workspace has each name once. */
  name: string
  publisher: string
  description: string
  transport: McpTransport
  /** What to know or do before it works. */
  note?: string
  /** The publisher's documentation. */
  docs: string
}

export const mcpPresetGroups: readonly { id: McpPresetGroup; label: string }[] = [
  { id: 'docs', label: 'Docs and research' },
  { id: 'browser', label: 'Browsers' },
  { id: 'services', label: 'Your services' },
  { id: 'basics', label: 'Basics' },
]

const http = (url: string, ...secretHeaders: string[]): McpTransport => ({
  type: 'http',
  url,
  headers: secretHeaders.map((name) => ({ name, value: null })),
})
const run = (command: string, ...args: string[]): McpTransport => ({ type: 'stdio', command, args, env: [] })

export const mcpPresets: readonly McpPreset[] = [
  {
    presetId: 'context7',
    group: 'docs',
    title: 'Context7',
    name: 'context7',
    publisher: 'Upstash',
    description: 'Current documentation and code examples for the libraries you use, by version.',
    transport: http('https://mcp.context7.com/mcp'),
    note: 'Works without a key up to a monthly allowance. For more, add a secret Authorization header: Bearer, then your key.',
    docs: 'https://github.com/upstash/context7',
  },
  {
    presetId: 'deepwiki',
    group: 'docs',
    title: 'DeepWiki',
    name: 'deepwiki',
    publisher: 'Cognition',
    description: 'Ask questions about any public GitHub repository and read its generated documentation.',
    transport: http('https://mcp.deepwiki.com/mcp'),
    docs: 'https://docs.devin.ai/work-with-devin/deepwiki-mcp',
  },
  {
    presetId: 'hugging-face',
    group: 'docs',
    title: 'Hugging Face',
    name: 'hugging-face',
    publisher: 'Hugging Face',
    description: 'Search models, datasets, Spaces and papers on the Hub.',
    transport: http('https://huggingface.co/mcp'),
    note: 'Public content needs no key. For your own, add a secret Authorization header: Bearer, then a read token.',
    docs: 'https://huggingface.co/settings/mcp',
  },
  {
    presetId: 'microsoft-learn',
    group: 'docs',
    title: 'Microsoft Learn',
    name: 'microsoft-learn',
    publisher: 'Microsoft',
    description: 'Search and read official Microsoft and Azure documentation and code samples.',
    transport: http('https://learn.microsoft.com/api/mcp'),
    docs: 'https://learn.microsoft.com/training/support/mcp',
  },
  {
    presetId: 'aws-knowledge',
    group: 'docs',
    title: 'AWS Knowledge',
    name: 'aws-knowledge',
    publisher: 'Amazon Web Services',
    description: 'AWS documentation, API references, architecture guidance and what is new.',
    transport: http('https://knowledge-mcp.global.api.aws'),
    docs: 'https://awslabs.github.io/mcp/servers/aws-knowledge-mcp-server',
  },
  {
    presetId: 'cloudflare-docs',
    group: 'docs',
    title: 'Cloudflare docs',
    name: 'cloudflare-docs',
    publisher: 'Cloudflare',
    description: 'Search the Cloudflare developer documentation.',
    transport: http('https://docs.mcp.cloudflare.com/mcp'),
    docs: 'https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/',
  },
  {
    presetId: 'playwright',
    group: 'browser',
    title: 'Playwright',
    name: 'playwright',
    publisher: 'Microsoft',
    description: 'Drive a real browser: open pages, click, type and read what is on the screen.',
    transport: run('npx', '-y', '@playwright/mcp@latest'),
    note: 'Needs Node.js on the machine the agent runs on.',
    docs: 'https://github.com/microsoft/playwright-mcp',
  },
  {
    presetId: 'chrome-devtools',
    group: 'browser',
    title: 'Chrome DevTools',
    name: 'chrome-devtools',
    publisher: 'Google',
    description: 'Inspect a live Chrome: performance traces, network requests, the console and the page.',
    transport: run('npx', '-y', 'chrome-devtools-mcp@latest', '--no-usage-statistics'),
    note: 'Needs Node.js and Chrome on the machine the agent runs on. Google’s usage statistics are turned off here.',
    docs: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
  },
  {
    presetId: 'github',
    group: 'services',
    title: 'GitHub',
    name: 'github',
    publisher: 'GitHub',
    description: 'Repositories, issues, pull requests, reviews and Actions runs.',
    transport: http('https://api.githubcopilot.com/mcp/', 'Authorization'),
    note: 'Authorization is the word Bearer, a space, then a personal access token. The agent can do what the token can: give it only the repositories and scopes it needs.',
    docs: 'https://github.com/github/github-mcp-server',
  },
  {
    presetId: 'linear',
    group: 'services',
    title: 'Linear',
    name: 'linear',
    publisher: 'Linear',
    description: 'Find, create and update issues, projects and comments.',
    transport: http('https://mcp.linear.app/mcp', 'Authorization'),
    note: 'Authorization is the word Bearer, a space, then a Linear API key.',
    docs: 'https://linear.app/docs/mcp',
  },
  {
    presetId: 'sentry',
    group: 'services',
    title: 'Sentry',
    name: 'sentry',
    publisher: 'Sentry',
    description: 'Look up errors, traces and releases while fixing them.',
    transport: run('npx', '-y', '@sentry/mcp-server'),
    note: 'Sign in once on the machine the agent runs on: npx -y @sentry/mcp-server auth login',
    docs: 'https://github.com/getsentry/sentry-mcp',
  },
  {
    presetId: 'stripe',
    group: 'services',
    title: 'Stripe',
    name: 'stripe',
    publisher: 'Stripe',
    description: 'Search Stripe’s documentation and work with your account’s API.',
    transport: http('https://mcp.stripe.com', 'Authorization'),
    note: 'Authorization is the word Bearer, a space, then a Stripe agent API key. Start with a sandbox key.',
    docs: 'https://docs.stripe.com/mcp',
  },
  {
    presetId: 'fetch',
    group: 'basics',
    title: 'Fetch',
    name: 'fetch',
    publisher: 'MCP project',
    description: 'Read a web page as Markdown.',
    transport: run('uvx', 'mcp-server-fetch'),
    note: 'Needs uv on the machine the agent runs on. It can also reach addresses on that machine’s own network.',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
  },
  {
    presetId: 'memory',
    group: 'basics',
    title: 'Memory',
    name: 'memory',
    publisher: 'MCP project',
    description: 'A small knowledge graph agents can write to and look things up in later.',
    transport: run('npx', '-y', '@modelcontextprotocol/server-memory'),
    note: 'Needs Node.js on the machine the agent runs on, where the memory is kept.',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
  },
]

/** The preset a saved server came from: the same way to reach it, whatever it is called. */
export const isPresetTransport = (preset: McpPreset, t: McpTransport): boolean => {
  const p = preset.transport
  if (p.type === 'http') return t.type === 'http' && t.url === p.url
  return t.type === 'stdio' && [t.command, ...t.args].join('\n') === [p.command, ...p.args].join('\n')
}

/**
 * Publishers Astra knows, by the namespace the official MCP Registry gives them. The registry lets someone publish
 * under `com.stripe/…` only after they prove they hold stripe.com, and under `io.github.<name>/…` only signed in as
 * that account: so a known namespace is the real publisher, and a familiar product name under any other is not.
 */
export const knownPublishers: readonly { namespace: string; name: string }[] = [
  { namespace: 'app.linear', name: 'Linear' },
  { namespace: 'co.huggingface', name: 'Hugging Face' },
  { namespace: 'com.atlassian', name: 'Atlassian' },
  { namespace: 'com.cloudflare', name: 'Cloudflare' },
  { namespace: 'com.figma', name: 'Figma' },
  { namespace: 'com.googleapis', name: 'Google Cloud' },
  { namespace: 'com.microsoft', name: 'Microsoft' },
  { namespace: 'com.notion', name: 'Notion' },
  { namespace: 'com.stripe', name: 'Stripe' },
  { namespace: 'com.supabase', name: 'Supabase' },
  { namespace: 'com.vercel', name: 'Vercel' },
  { namespace: 'io.github.awslabs', name: 'AWS Labs' },
  { namespace: 'io.github.chromedevtools', name: 'Chrome DevTools' },
  { namespace: 'io.github.getsentry', name: 'Sentry' },
  { namespace: 'io.github.github', name: 'GitHub' },
  { namespace: 'io.github.microsoft', name: 'Microsoft' },
  { namespace: 'io.github.modelcontextprotocol', name: 'Model Context Protocol' },
  { namespace: 'io.github.upstash', name: 'Upstash' },
]

export interface McpPublisher {
  /** The domain or GitHub account the registry verified: `stripe.com`, `github.com/upstash`. */
  verified: string
  /** Its name when Astra knows it, else null. */
  known: string | null
}

/** Who published a registry server, from its name (`com.stripe/mcp`). */
export function mcpPublisher(serverName: string): McpPublisher {
  const namespace = serverName.split('/')[0] ?? ''
  const lower = namespace.toLowerCase()
  const github = lower.startsWith('io.github.')
  const known = knownPublishers.find(
    // A domain's holder also holds what is under it; a GitHub account is that account and no other.
    (p) => lower === p.namespace || (!github && lower.startsWith(`${p.namespace}.`)),
  )
  return {
    verified: github
      ? `github.com/${namespace.slice('io.github.'.length)}`
      : lower.split('.').reverse().join('.'),
    known: known?.name ?? null,
  }
}
