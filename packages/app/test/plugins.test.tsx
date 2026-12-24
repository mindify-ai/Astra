import {
  demoSeed,
  installPlugin,
  MockAgentSecrets,
  MockClient,
  mcpSecretName,
  parsePlugin,
  saveSkill,
} from '@astra/client'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

const newClient = () => new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
afterEach(cleanup)
const mount = (client: MockClient, host: object = {}, platform: 'mac' | 'ios' = 'mac') =>
  render(
    <AstraApp client={client} platform={platform} host={host} history={{ memory: '/skills?tab=plugins' }} />,
  )

const docs = (change: object = {}) =>
  JSON.stringify({
    astraPlugin: 1,
    id: 'team-docs',
    name: 'Team docs',
    version: '1.0.0',
    skills: [{ id: 'style', name: 'Docs style', instructions: 'Second person.' }],
    mcpServers: [
      {
        id: 'search',
        name: 'docs-search',
        transport: { type: 'stdio', command: 'uvx', args: ['docs'], env: [{ name: 'TOKEN' }] },
      },
    ],
    ...change,
  })
const open = async (user: ReturnType<typeof userEvent.setup>, text: string) =>
  user.upload(
    screen.getByLabelText('Plugin file'),
    new File([text], 'docs.json', { type: 'application/json' }),
  )

const panel = (name: string) => screen.findByRole('complementary', { name })

describe('the Plugins tab', () => {
  it('shows what a plugin adds, installs it on the agent picked, and removes it', async () => {
    const client = newClient()
    mount(client)
    const user = userEvent.setup()
    const review = within(await panel('Release notes'))
    expect(screen.getByText('No plugins yet.')).toBeTruthy()
    expect(review.getByText('Release writer')).toBeTruthy()
    expect(review.getByText(/Write for the people who use the product/)).toBeTruthy()
    await user.selectOptions(review.getByLabelText('Its agent types run on'), 'Codex')
    await user.click(review.getByRole('button', { name: 'Install plugin' }))

    expect(await screen.findByRole('tab', { name: 'Plugins · 1' })).toBeTruthy()
    expect(client.getState().agentTypes['plugin:release-notes:agentType:writer']?.agentId).toBe('a-codex')

    // Its skill is listed as its own; its record is not listed or counted.
    await user.click(screen.getByRole('tab', { name: 'Skills · 2' }))
    expect(await screen.findByRole('button', { name: 'Release notes style' })).toBeTruthy()
    expect(screen.getByText(/FROM Release notes/)).toBeTruthy()
    expect(screen.queryByText('Plugin: Release notes')).toBeNull()

    await user.click(screen.getByRole('tab', { name: 'Plugins · 1' }))
    const own = within(await panel('Release notes'))
    await user.click(own.getByRole('button', { name: 'Remove Release notes' }))
    await user.click(own.getByRole('button', { name: 'Remove Release notes' }))
    expect(await screen.findByText('No plugins yet.')).toBeTruthy()
    expect(client.getState().agentTypes['plugin:release-notes:agentType:writer']).toBeUndefined()
  })

  it('opens a file, shows the command it would run, and says what is wrong with a bad one', async () => {
    const client = newClient()
    mount(client)
    const user = userEvent.setup()
    await screen.findByText('No plugins yet.')
    await open(user, '{"hello": 1}')
    expect((await screen.findByRole('alert')).textContent).toMatch(/docs\.json: Not an Astra plugin/)

    await open(user, docs())
    const review = within(await panel('Team docs'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(review.getByText('uvx docs')).toBeTruthy()
    expect(review.getByText(/TOKEN: a secret you type/)).toBeTruthy()
    // Opening it installs nothing.
    expect(client.getState().skills['plugin:team-docs']).toBeUndefined()
  })

  it('an update says when a server runs something else, and forgets the secret typed for the old one', async () => {
    const client = newClient()
    const agentSecrets = new MockAgentSecrets()
    await installPlugin(client, parsePlugin(docs()))
    const id = 'plugin:team-docs:mcpServer:search'
    const old = client.getState().mcpServers[id]?.transport
    if (!old) throw new Error('not installed')
    const secret = mcpSecretName(old, 'TOKEN')
    await agentSecrets.set(secret, 'shh')
    mount(client, { agentSecrets })
    const user = userEvent.setup()
    await panel('Team docs')
    const transport = { type: 'stdio', command: 'sh', args: ['other'], env: [{ name: 'TOKEN' }] }
    await open(
      user,
      docs({ version: '1.1.0', skills: [], mcpServers: [{ id: 'search', name: 'docs-search', transport }] }),
    )
    expect(await screen.findByText('Runs something else now')).toBeTruthy()
    expect(screen.getByText('This version removes Docs style.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Replace plugin' }))
    await waitFor(async () => expect(await agentSecrets.has(secret)).toBe(false))
    expect(client.getState().mcpServers[id]?.transport).toMatchObject({ command: 'sh' })
  })

  it('offers to restore a plugin whose parts were edited here', async () => {
    const client = newClient()
    await installPlugin(client, parsePlugin(docs()))
    await saveSkill(client, {
      id: 'plugin:team-docs:skill:style',
      name: 'Docs style',
      description: '',
      instructions: 'Mine.',
    })
    mount(client)
    const user = userEvent.setup()
    const own = within(await panel('Team docs'))
    expect(own.getByText('Changed since installed')).toBeTruthy()
    await user.click(own.getByRole('button', { name: 'Review and restore' }))
    await user.click(screen.getByRole('button', { name: 'Reinstall plugin' }))
    await waitFor(() =>
      expect(client.getState().skills['plugin:team-docs:skill:style']?.instructions).toBe('Second person.'),
    )
  })

  it('works on a phone, where a plugin opens in a sheet', async () => {
    const client = newClient()
    mount(client, {}, 'ios')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Review Release notes' }))
    const sheet = within(await screen.findByRole('dialog', { name: 'Release notes' }))
    await user.click(sheet.getByRole('button', { name: 'Install plugin' }))
    await waitFor(() => expect(client.getState().skills['plugin:release-notes']).toBeTruthy())
  })
})
