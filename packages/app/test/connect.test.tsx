import { demoSeed, MockClient } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

const mount = (client: MockClient, opts: { platform?: 'mac' | 'ios'; path?: string } = {}) =>
  render(
    <AstraApp
      client={client}
      platform={opts.platform ?? 'mac'}
      history={{ memory: opts.path ?? '/setup/agents' }}
    />,
  )

const newClient = () => new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })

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
  })
})
