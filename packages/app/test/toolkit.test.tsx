import {
  demoSeed,
  designSkills,
  MockAgentSecrets,
  MockClient,
  MockMcpRegistry,
  mcpPresets,
  mcpSecretName,
  type Op,
  saveSkill,
} from '@astra/client'
import { skillKits } from '@astra/client/skillKits'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

/** Records every op the UI submits, to prove a secret never enters one. */
class RecordingClient extends MockClient {
  sent: Op[] = []
  protected override async send(ops: Op[]): Promise<void> {
    this.sent.push(...ops)
    return super.send(ops)
  }
}

const entry = (server: Record<string, unknown>) => ({
  server: { version: '1.0.0', description: '', ...server },
})
const remote = (url: string) => ({ remotes: [{ type: 'streamable-http', url }] })
const registry = new MockMcpRegistry([
  entry({ name: 'com.notion/mcp', title: 'Notion', ...remote('https://mcp.notion.com/mcp') }),
  entry({
    name: 'io.github.someone/notion-pro',
    title: 'Notion Pro',
    ...remote('https://{team}.example.com/mcp'),
  }),
])

afterEach(cleanup)

const newClient = () => new RecordingClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
const mount = (
  client: MockClient,
  path = '/skills',
  opts: { platform?: 'mac' | 'ios'; agentSecrets?: MockAgentSecrets; mcpRegistry?: MockMcpRegistry } = {},
) => {
  const { platform = 'mac', agentSecrets, mcpRegistry = registry } = opts
  render(
    <AstraApp
      client={client}
      platform={platform}
      history={{ memory: path }}
      host={{ mcpRegistry, ...(agentSecrets ? { agentSecrets } : {}) }}
    />,
  )
  return userEvent.setup()
}
const skillNamed = (client: MockClient, name: string) =>
  Object.values(client.getState().skills).find((k) => k.name === name)
const serverNamed = (client: MockClient, name: string) =>
  Object.values(client.getState().mcpServers).find((m) => m.name === name)
const ready = () => screen.findByRole('region', { name: 'In your workspace' })

describe('Skills & MCP', () => {
  it('is in the sidebar, and its tabs hold what is half written', async () => {
    const user = mount(newClient(), '/')
    await user.click(await screen.findByRole('link', { name: 'Skills & MCP' }))
    await ready()
    await user.click(screen.getByRole('button', { name: 'New skill' }))
    await user.type(screen.getByLabelText('Name'), 'Half')

    await user.click(screen.getByRole('tab', { name: /^MCP servers/ }))
    expect(await screen.findByRole('button', { name: 'New MCP server' })).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: /^Skills/ }))
    expect(await screen.findByLabelText('Name')).toHaveProperty('value', 'Half')

    // Another one can be looked at too, and the draft is marked in the list.
    await user.click(screen.getByRole('button', { name: 'Commit style' }))
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Commit style')
    await user.click(screen.getByRole('button', { name: 'Half' }))
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Half')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.queryByRole('button', { name: 'Half' })).toBeNull()
  })

  it.each(['/agents', '/setup/agents'])('takes over the tabs %s used to have', async (path) => {
    mount(newClient(), `${path}?tab=mcp`)
    expect((await screen.findByRole('tab', { name: /^MCP servers/ })).getAttribute('aria-selected')).toBe(
      'true',
    )
    expect(await screen.findByRole('button', { name: 'New MCP server' })).toBeTruthy()
  })

  it('is reached from the phone’s Agents tab, where the open item is a sheet', async () => {
    const client = newClient()
    const user = mount(client, '/agents', { platform: 'ios' })
    await user.click(await screen.findByRole('link', { name: /Skills & MCP/ }))
    await ready()
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Frontend design' }))
    const sheet = await screen.findByRole('dialog', { name: 'Frontend design' })
    await user.click(within(sheet).getByRole('button', { name: 'Add to workspace' }))
    await waitFor(() => expect(skillNamed(client, 'Frontend design')?.enabled).toBe(true))
  })
})

describe('skills', () => {
  it('are written, turned off and deleted', async () => {
    const client = newClient()
    const user = mount(client)
    const mine = await ready()
    expect(within(mine).getByText('0.2 OF 24 KB IN EVERY BRIEF')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'New skill' }))
    const form = screen.getByRole('form', { name: 'New skill' })
    expect(within(form).getByRole('button', { name: 'Save skill' })).toHaveProperty('disabled', true)
    await user.type(within(form).getByLabelText('Name'), 'Release notes')
    await user.type(within(form).getByLabelText('When to use it'), 'Use when you cut a release.')
    await user.type(within(form).getByLabelText('Instructions'), 'List what changed for users.')
    await user.click(within(form).getByRole('button', { name: 'Save skill' }))
    expect(await screen.findByText('Saved')).toBeTruthy()
    expect(skillNamed(client, 'Release notes')).toMatchObject({
      description: 'Use when you cut a release.',
      instructions: 'List what changed for users.',
      enabled: true,
    })

    await user.click(within(mine).getByRole('switch', { name: 'Use Commit style' }))
    expect(client.getState().skills['sk-commit-style']?.enabled).toBe(false)

    await user.click(screen.getByRole('button', { name: 'Delete Release notes' }))
    await user.click(screen.getByRole('button', { name: 'Keep' }))
    expect(skillNamed(client, 'Release notes')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Delete Release notes' }))
    await user.click(screen.getByRole('button', { name: 'Delete Release notes' }))
    await waitFor(() =>
      expect(Object.values(client.getState().skills).map((k) => k.name)).toEqual(['Commit style']),
    )
  })

  it('are found across the kits, read in full, and added', async () => {
    const client = newClient()
    const user = mount(client)
    await ready()
    await user.type(screen.getByLabelText('Search skills'), 'threat')
    const seckits = screen.getByRole('list', { name: 'SecKits' })
    expect(screen.queryByRole('list', { name: 'Design' })).toBeNull()
    await user.click(within(seckits).getByRole('button', { name: 'Threat model' }))
    const panel = screen.getByRole('complementary', { name: 'Threat model' })
    expect(within(panel).getByRole('link', { name: 'Source' }).getAttribute('href')).toMatch(
      /^https:\/\/github\.com\/MarkCodering\/SecKits\//,
    )
    // Looking adds nothing.
    expect(client.sent).toEqual([])
    await user.click(within(panel).getByRole('button', { name: 'Add to workspace' }))
    await waitFor(() => expect(skillNamed(client, 'Threat model')?.enabled).toBe(true))
    expect(await within(seckits).findByText('Added')).toBeTruthy()

    await user.clear(screen.getByLabelText('Search skills'))
    await user.type(screen.getByLabelText('Search skills'), 'Our zebra rules')
    await user.click(screen.getByRole('button', { name: 'Write it yourself' }))
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Our zebra rules')
  })

  it('that do not fit in the brief are added turned off, and say so', async () => {
    const client = newClient()
    for (const n of [1, 2, 3])
      await saveSkill(client, { name: `Big ${n}`, description: '', instructions: 'x'.repeat(7_700) })
    const user = mount(client)
    await ready()
    expect(screen.queryByRole('button', { name: 'Add all Design skills' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Security audit' }))
    await user.click(screen.getByRole('button', { name: 'Add, turned off' }))
    expect(await screen.findByText(/^Security audit was added turned off/)).toBeTruthy()
    expect(skillNamed(client, 'Security audit')?.enabled).toBe(false)
  })

  it('of a kit are added together, leaving one written by hand under the same name as it is', async () => {
    const client = newClient()
    const own = await saveSkill(client, {
      name: 'accessibility pass',
      description: 'Our own checklist.',
      instructions: 'Follow the team accessibility checklist.',
    })
    const user = mount(client)
    await ready()
    await user.click(screen.getByRole('button', { name: 'Add all Design skills' }))
    await waitFor(() => expect(Object.values(client.getState().skills)).toHaveLength(designSkills.length + 1))
    expect(client.getState().skills[own]?.instructions).toBe('Follow the team accessibility checklist.')
    // The gallery opens the one the workspace has.
    await user.click(screen.getByRole('button', { name: 'Accessibility pass' }))
    expect(screen.getByLabelText('Instructions')).toHaveProperty(
      'value',
      'Follow the team accessibility checklist.',
    )
  })

  it('show a whole kit when it is chosen', async () => {
    const user = mount(newClient())
    await ready()
    const devkits = skillKits.find((k) => k.id === 'devkits')
    const cells = () => within(screen.getByRole('list', { name: 'DevKits' })).getAllByRole('listitem').length
    expect(cells()).toBeLessThan(devkits?.skills.length ?? 0)
    await user.click(screen.getByRole('button', { name: 'DevKits' }))
    expect(cells()).toBe(devkits?.skills.length)
    expect(screen.queryByRole('list', { name: 'SecKits' })).toBeNull()
  })
})

describe('MCP servers', () => {
  const path = '/skills?tab=mcp'

  it('say which agents get them, and what this machine still needs', async () => {
    mount(newClient(), path, { agentSecrets: new MockAgentSecrets() })
    const mine = await ready()
    expect(within(mine).getByText(/^Given to Claude Code, Codex.* LangGraph does not take/)).toBeTruthy()
    expect(within(mine).getByText('npx -y @modelcontextprotocol/server-github')).toBeTruthy()
    expect(await within(mine).findByText('Needs GITHUB_PERSONAL_ACCESS_TOKEN on this machine')).toBeTruthy()
  })

  it('save a secret on this machine only, under a name tied to the command', async () => {
    const client = newClient()
    const agentSecrets = new MockAgentSecrets()
    const user = mount(client, path, { agentSecrets })
    const mine = await ready()

    await user.click(screen.getByRole('button', { name: 'New MCP server' }))
    const form = screen.getByRole('form', { name: 'New MCP server' })
    await user.type(within(form).getByLabelText('Name'), 'tools')
    await user.type(within(form).getByLabelText('Command'), 'uvx some-server --quiet')
    await user.click(within(form).getByRole('button', { name: '+ Add variable' }))
    await user.type(within(form).getByLabelText('Name 1'), 'API_KEY')
    expect(within(form).getByLabelText('Value 1')).toHaveProperty('type', 'password')
    await user.type(within(form).getByLabelText('Value 1'), 'sk-very-secret-000')
    await user.click(within(form).getByRole('button', { name: '+ Add variable' }))
    await user.type(within(form).getByLabelText('Name 2'), 'MODE')
    await user.selectOptions(within(form).getByLabelText('Kind 2'), 'plain')
    await user.type(within(form).getByLabelText('Value 2'), 'fast')
    await user.click(within(form).getByRole('button', { name: 'Save server' }))

    await waitFor(() => expect(serverNamed(client, 'tools')).toBeTruthy())
    const server = serverNamed(client, 'tools')
    if (!server) throw new Error('not saved')
    expect(server.transport).toEqual({
      type: 'stdio',
      command: 'uvx',
      args: ['some-server', '--quiet'],
      env: [
        { name: 'API_KEY', value: null },
        { name: 'MODE', value: 'fast' },
      ],
    })
    const name = mcpSecretName(server.transport, 'API_KEY')
    expect(agentSecrets.saved).toEqual([name])
    expect(await agentSecrets.has(name)).toBe(true)
    expect(JSON.stringify(client.sent)).not.toContain('sk-very-secret-000')
    // With its value saved here, it is simply on.
    expect(await within(mine).findByText('uvx some-server --quiet')).toBeTruthy()
    expect(screen.queryByText('Needs API_KEY on this machine')).toBeNull()

    // Editing the command gives the secret another name: the old value is forgotten, and asked for again.
    const edit = await screen.findByRole('form', { name: 'Edit MCP server' })
    await user.clear(within(edit).getByLabelText('Command'))
    await user.type(within(edit).getByLabelText('Command'), 'uvx something-else')
    await user.click(within(edit).getByRole('button', { name: 'Save server' }))
    expect(await within(mine).findByText('Needs API_KEY on this machine')).toBeTruthy()
    expect(await agentSecrets.has(name)).toBe(false)
  })

  it('in a browser, name the variable a runner node reads a secret from, and refuse a bad server', async () => {
    const client = newClient()
    const user = mount(client, path)
    const mine = await ready()
    expect(within(mine).getByText('NEEDS GITHUB_PERSONAL_ACCESS_TOKEN ON EACH RUNNER NODE')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'New MCP server' }))
    const form = screen.getByRole('form', { name: 'New MCP server' })
    await user.type(within(form).getByLabelText('Name'), 'github')
    await user.selectOptions(within(form).getByLabelText('Reached by'), 'http')
    await user.type(within(form).getByLabelText('URL'), 'https://mcp.example.com/mcp')
    expect(within(form).getByText('Another server has this name')).toBeTruthy()
    expect(within(form).getByRole('button', { name: 'Save server' })).toHaveProperty('disabled', true)
    await user.type(within(form).getByLabelText('Name'), '-remote')
    await user.click(within(form).getByRole('button', { name: '+ Add header' }))
    await user.type(within(form).getByLabelText('Name 1'), 'Authorization')
    expect(within(form).queryByLabelText('Value 1')).toBeNull()
    expect(
      within(form).getByText(/^SET ASTRA_SECRET_MCP_[0-9A-F]{16}_AUTHORIZATION ON THE RUNNER NODE$/),
    ).toBeTruthy()
    await user.click(within(form).getByRole('button', { name: 'Save server' }))
    await waitFor(() => expect(serverNamed(client, 'github-remote')).toBeTruthy())

    await user.click(within(mine).getByRole('switch', { name: 'Use github-remote' }))
    expect(serverNamed(client, 'github-remote')?.enabled).toBe(false)
    await user.click(within(mine).getByRole('button', { name: 'github' }))
    await user.click(screen.getByRole('button', { name: 'Delete github' }))
    await user.click(screen.getByRole('button', { name: 'Delete github' }))
    await waitFor(() => expect(client.getState().mcpServers['mcp-github']).toBeUndefined())
  })

  it('are added from the gallery: at once without a key, through the form with one', async () => {
    const client = newClient()
    const agentSecrets = new MockAgentSecrets()
    const user = mount(client, path, { agentSecrets })
    await ready()
    await user.click(screen.getByRole('button', { name: 'Add DeepWiki' }))
    await waitFor(() =>
      expect(serverNamed(client, 'deepwiki')?.transport).toEqual(
        mcpPresets.find((p) => p.presetId === 'deepwiki')?.transport,
      ),
    )

    await user.click(screen.getByRole('button', { name: 'Set up Linear' }))
    expect(serverNamed(client, 'linear')).toBeUndefined()
    await user.type(screen.getByLabelText('Value 1'), 'Bearer lin_secret_000')
    await user.click(screen.getByRole('button', { name: 'Add to workspace' }))
    await waitFor(() => expect(serverNamed(client, 'linear')).toBeTruthy())
    expect(agentSecrets.saved).toHaveLength(1)
    expect(JSON.stringify(client.sent)).not.toContain('lin_secret_000')

    // One whose name is taken by another server opens the form to say so.
    await user.click(screen.getByRole('button', { name: 'Set up GitHub' }))
    expect(screen.getByText('Another server has this name')).toBeTruthy()
  })

  it('are found in the registry, known publishers first, and only ever as a draft', async () => {
    const client = newClient()
    const user = mount(client, path)
    await ready()
    await user.type(screen.getByLabelText('Search MCP servers'), 'notion')
    const known = await screen.findByRole('list', { name: 'From publishers Astra knows' })
    expect(within(known).getByText('BY Notion')).toBeTruthy()
    expect(screen.queryByText('Notion Pro')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Show 1 from publishers Astra does not know' }))
    await user.click(screen.getByRole('button', { name: 'Review Notion Pro' }))
    expect(screen.getByText(/^Astra does not know this publisher/)).toBeTruthy()
    // Its address has a part to fill in, so it can't be saved as it is.
    expect(screen.getByText('Replace {team} with your own')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add to workspace' })).toHaveProperty('disabled', true)
    expect(client.sent).toEqual([])
    const url = screen.getByLabelText('URL')
    await user.clear(url)
    await user.type(url, 'https://acme.example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Add to workspace' }))
    await waitFor(() => expect(serverNamed(client, 'notion-pro')).toBeTruthy())
  })

  it('still work when the registry does not answer', async () => {
    const down = new MockMcpRegistry([], 'The MCP Registry did not answer.')
    const user = mount(newClient(), path, { mcpRegistry: down })
    await ready()
    await user.type(screen.getByLabelText('Search MCP servers'), 'stripe')
    expect(await screen.findByText('The MCP Registry did not answer.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Set up Stripe' })).toBeTruthy()
  })
})
