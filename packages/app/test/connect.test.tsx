import {
  demoSeed,
  designSkills,
  MockAgentSecrets,
  MockClient,
  mcpSecretName,
  type Op,
  saveSkill,
} from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

/** Records every op the UI submits, to prove a secret never enters one. */
class RecordingClient extends MockClient {
  sent: Op[] = []
  protected override async send(ops: Op[]): Promise<void> {
    this.sent.push(...ops)
    return super.send(ops)
  }
}

const mount = (
  client: MockClient,
  opts: { platform?: 'mac' | 'ios'; path?: string; agentSecrets?: MockAgentSecrets } = {},
) =>
  render(
    <AstraApp
      client={client}
      platform={opts.platform ?? 'mac'}
      history={{ memory: opts.path ?? '/setup/agents' }}
      host={opts.agentSecrets ? { agentSecrets: opts.agentSecrets } : {}}
    />,
  )

const newClient = () => new RecordingClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })

describe('disconnecting an agent', () => {
  it('asks first, says what stops, and leaves the agent ready to connect again', async () => {
    const client = newClient()
    mount(client)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Codex' }))
    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(screen.getByText(/Codex is working in 1 mission\. Its sessions stop/)).toBeTruthy()
    // Keeping it changes nothing.
    await user.click(screen.getByRole('button', { name: 'Keep' }))
    expect(client.getState().agents['a-codex']?.status).toBe('connected')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    await user.click(screen.getByRole('button', { name: 'Disconnect Codex' }))
    expect(await within(screen.getByRole('status')).findByText('Disconnected')).toBeTruthy()
    expect(client.getState().agents['a-codex']).toMatchObject({
      status: 'notConnected',
      nodeId: 'n-mark-desktop',
    })
    expect(client.getState().missionAgents['ma-014-builder']?.statusDetail).toBe(
      'stopped: agent disconnected',
    )
    // Nothing left to disconnect; its setup is still in the form.
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
    expect(screen.getByLabelText('Command')).toHaveProperty('value', 'codex-acp')
  })

  it('says so when no mission is using the agent, and is not offered for one that is not connected', async () => {
    const client = newClient()
    mount(client)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Cursor CLI' }))
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()

    // Claude Code planned m-014 and is idle there; its finished race does not count.
    await user.click(screen.getByRole('button', { name: 'Claude Code' }))
    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(screen.getByText(/Claude Code is working in 1 mission\./)).toBeTruthy()
  })

  it('works from the phone Agents tab', async () => {
    const client = newClient()
    mount(client, { platform: 'ios', path: '/agents' })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Disconnect LangGraph' }))
    expect(screen.getByText(/Working in 1 mission\./)).toBeTruthy()
    const row = screen.getByText('LangGraph').closest('li') as HTMLElement
    await user.click(within(row).getByRole('button', { name: 'Disconnect LangGraph' }))
    expect(await within(row).findByText('Not connected')).toBeTruthy()
    expect(client.getState().approvals['ap-0042']?.state).toBe('denied')
    // The phone shows the workspace's skills and MCP servers too.
    expect(within(screen.getByRole('region', { name: 'Skills' })).getByText('Commit style')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'MCP servers' })).getByText('github')).toBeTruthy()
  })
})

describe('skills', () => {
  it('are listed, added, turned off and deleted', async () => {
    const client = newClient()
    mount(client, { path: '/setup/agents?tab=skills' })
    const user = userEvent.setup()
    const section = await screen.findByRole('region', { name: 'Skills' })
    expect(within(section).getByText('Commit style')).toBeTruthy()
    expect(within(section).getByText('0.2 OF 24 KB IN EVERY BRIEF')).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: '+ New skill' }))
    const form = within(section).getByRole('form', { name: 'New skill' })
    expect(within(form).getByRole('button', { name: 'Save skill' })).toHaveProperty('disabled', true)
    await user.type(within(form).getByLabelText('Name'), 'Release notes')
    await user.type(within(form).getByLabelText('When to use it'), 'Use when you cut a release.')
    await user.type(within(form).getByLabelText('Instructions'), 'List what changed for users.')
    await user.click(within(form).getByRole('button', { name: 'Save skill' }))
    const made = Object.values(client.getState().skills).find((k) => k.name === 'Release notes')
    expect(made).toMatchObject({
      description: 'Use when you cut a release.',
      instructions: 'List what changed for users.',
      enabled: true,
    })

    await user.click(within(section).getByRole('checkbox', { name: 'Commit style' }))
    expect(client.getState().skills['sk-commit-style']?.enabled).toBe(false)

    await user.click(within(section).getByRole('button', { name: 'Delete Release notes' }))
    await user.click(within(section).getByRole('button', { name: 'Delete Release notes' }))
    expect(Object.values(client.getState().skills).map((k) => k.name)).toEqual(['Commit style'])
  })
})

describe('suggested design skills', () => {
  it('adds one, then the rest, and drops each from the suggestions once added', async () => {
    const client = newClient()
    mount(client, { path: '/setup/agents?tab=skills' })
    const user = userEvent.setup()
    const suggested = await screen.findByRole('region', { name: 'Suggested design skills' })
    await user.click(within(suggested).getByRole('button', { name: 'Add Accessibility pass' }))
    expect(
      Object.values(client.getState().skills).find((k) => k.name === 'Accessibility pass'),
    ).toMatchObject({
      enabled: true,
    })
    expect(within(suggested).queryByRole('button', { name: 'Add Accessibility pass' })).toBeNull()

    await user.click(within(suggested).getByRole('button', { name: 'Add all design skills' }))
    const names = Object.values(client.getState().skills).map((k) => k.name)
    expect(names).toHaveLength(designSkills.length + 1)
    expect(names.filter((n) => n === 'Accessibility pass')).toHaveLength(1)
    expect(screen.queryByRole('region', { name: 'Suggested design skills' })).toBeNull()
  })

  it('are offered on a phone too, one at a time or all at once', async () => {
    const client = newClient()
    mount(client, { platform: 'ios', path: '/agents' })
    const user = userEvent.setup()
    const suggested = await screen.findByRole('region', { name: 'Suggested design skills' })
    await user.click(within(suggested).getByRole('button', { name: 'Add Frontend design' }))
    expect(Object.values(client.getState().skills).some((k) => k.name === 'Frontend design')).toBe(true)
    expect(within(suggested).queryByRole('button', { name: 'Add Frontend design' })).toBeNull()

    await user.click(within(suggested).getByRole('button', { name: 'Add all design skills' }))
    const names = Object.values(client.getState().skills).map((k) => k.name)
    for (const p of designSkills) expect(names.filter((n) => n === p.name)).toHaveLength(1)
    expect(screen.queryByRole('region', { name: 'Suggested design skills' })).toBeNull()
  })

  for (const platform of ['mac', 'ios'] as const) {
    it(`leave a skill written by hand with the same name as it is (${platform})`, async () => {
      const client = newClient()
      const mine = await saveSkill(client, {
        name: 'accessibility pass',
        description: 'Our own checklist.',
        instructions: 'Follow the team accessibility checklist.',
      })
      mount(client, { platform, path: platform === 'ios' ? '/agents' : '/setup/agents?tab=skills' })
      const user = userEvent.setup()
      const suggested = await screen.findByRole('region', { name: 'Suggested design skills' })
      expect(within(suggested).queryByRole('button', { name: 'Add Accessibility pass' })).toBeNull()
      expect(within(suggested).getAllByRole('button', { name: /^Add (?!all)/ })).toHaveLength(
        designSkills.length - 1,
      )

      await user.click(within(suggested).getByRole('button', { name: 'Add all design skills' }))
      const skills = Object.values(client.getState().skills)
      expect(skills.filter((k) => k.name.toLowerCase() === 'accessibility pass')).toEqual([
        expect.objectContaining({ id: mine, instructions: 'Follow the team accessibility checklist.' }),
      ])
      for (const p of designSkills)
        expect(skills.some((k) => k.name.toLowerCase() === p.name.toLowerCase())).toBe(true)
      expect(screen.queryByRole('region', { name: 'Suggested design skills' })).toBeNull()
    })
  }
})

describe('MCP servers', () => {
  it('says which agents get them, and what this machine still needs', async () => {
    mount(newClient(), { agentSecrets: new MockAgentSecrets(), path: '/setup/agents?tab=mcp' })
    const section = await screen.findByRole('region', { name: 'MCP servers' })
    expect(
      within(section).getByText(/Agent Client Protocol: Claude Code, Codex, Gemini CLI\. LangGraph, Viorant/),
    ).toBeTruthy()
    expect(within(section).getByText('npx -y @modelcontextprotocol/server-github')).toBeTruthy()
    expect(
      await within(section).findByText('Needs GITHUB_PERSONAL_ACCESS_TOKEN on this machine'),
    ).toBeTruthy()
  })

  it('saves a secret on this machine only, under a name tied to the command', async () => {
    const client = newClient()
    const agentSecrets = new MockAgentSecrets()
    mount(client, { agentSecrets, path: '/setup/agents?tab=mcp' })
    const user = userEvent.setup()
    const section = await screen.findByRole('region', { name: 'MCP servers' })

    await user.click(within(section).getByRole('button', { name: '+ New MCP server' }))
    const form = within(section).getByRole('form', { name: 'New MCP server' })
    await user.type(within(form).getByLabelText('Name'), 'fetch')
    await user.type(within(form).getByLabelText('Command'), 'uvx mcp-server-fetch --quiet')
    await user.click(within(form).getByRole('button', { name: '+ Add variable' }))
    await user.type(within(form).getByLabelText('Name 1'), 'API_KEY')
    expect(within(form).getByLabelText('Value 1')).toHaveProperty('type', 'password')
    await user.type(within(form).getByLabelText('Value 1'), 'sk-very-secret-000')
    await user.click(within(form).getByRole('button', { name: '+ Add variable' }))
    await user.type(within(form).getByLabelText('Name 2'), 'MODE')
    await user.selectOptions(within(form).getByLabelText('Kind 2'), 'plain')
    await user.type(within(form).getByLabelText('Value 2'), 'fast')
    await user.click(within(form).getByRole('button', { name: 'Save MCP server' }))

    const server = await vi_waitFor(() =>
      Object.values(client.getState().mcpServers).find((m) => m.name === 'fetch'),
    )
    expect(server.transport).toEqual({
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch', '--quiet'],
      env: [
        { name: 'API_KEY', value: null },
        { name: 'MODE', value: 'fast' },
      ],
    })
    const name = mcpSecretName(server.transport, 'API_KEY')
    expect(agentSecrets.saved).toEqual([name])
    expect(await agentSecrets.has(name)).toBe(true)
    expect(JSON.stringify(client.sent)).not.toContain('sk-very-secret-000')
    // With its value saved here, the row is simply on.
    const row = within(section).getByText('uvx mcp-server-fetch --quiet').closest('div') as HTMLElement
    expect(row).toBeTruthy()
    expect(within(section).queryByText('Needs API_KEY on this machine')).toBeNull()

    // Editing the command gives the secret another name: the old value is forgotten, and asked for again.
    await user.click(within(section).getByRole('button', { name: 'Edit fetch' }))
    const edit = within(section).getByRole('form', { name: 'Edit MCP server' })
    await user.clear(within(edit).getByLabelText('Command'))
    await user.type(within(edit).getByLabelText('Command'), 'uvx something-else')
    await user.click(within(edit).getByRole('button', { name: 'Save MCP server' }))
    expect(await within(section).findByText('Needs API_KEY on this machine')).toBeTruthy()
    expect(await agentSecrets.has(name)).toBe(false)
  })

  it('in a browser, names the variable a runner node reads a secret from, and refuses a bad server', async () => {
    const client = newClient()
    mount(client, { path: '/setup/agents?tab=mcp' })
    const user = userEvent.setup()
    const section = await screen.findByRole('region', { name: 'MCP servers' })
    expect(within(section).getByText('NEEDS GITHUB_PERSONAL_ACCESS_TOKEN ON EACH RUNNER NODE')).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: '+ New MCP server' }))
    const form = within(section).getByRole('form', { name: 'New MCP server' })
    await user.type(within(form).getByLabelText('Name'), 'github')
    await user.selectOptions(within(form).getByLabelText('Reached by'), 'http')
    await user.type(within(form).getByLabelText('URL'), 'https://mcp.example.com/mcp')
    expect(within(form).getByText('Another server has this name')).toBeTruthy()
    expect(within(form).getByRole('button', { name: 'Save MCP server' })).toHaveProperty('disabled', true)
    await user.type(within(form).getByLabelText('Name'), '-remote')
    await user.click(within(form).getByRole('button', { name: '+ Add header' }))
    await user.type(within(form).getByLabelText('Name 1'), 'Authorization')
    expect(within(form).queryByLabelText('Value 1')).toBeNull()
    expect(
      within(form).getByText(/^SET ASTRA_SECRET_MCP_[0-9A-F]{16}_AUTHORIZATION ON THE RUNNER NODE$/),
    ).toBeTruthy()
    await user.click(within(form).getByRole('button', { name: 'Save MCP server' }))
    await vi_waitFor(() =>
      Object.values(client.getState().mcpServers).find((m) => m.name === 'github-remote'),
    )

    await user.click(within(section).getByRole('checkbox', { name: 'github-remote' }))
    expect(Object.values(client.getState().mcpServers).find((m) => m.name === 'github-remote')?.enabled).toBe(
      false,
    )
    await user.click(within(section).getByRole('button', { name: 'Delete github' }))
    await user.click(within(section).getByRole('button', { name: 'Delete github' }))
    await vi_waitFor(() => (client.getState().mcpServers['mcp-github'] ? undefined : true))
  })
})

/** Resolves with the first truthy value `read` returns. */
async function vi_waitFor<T>(read: () => T | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = read()
    if (value) return value
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timed out')
}
