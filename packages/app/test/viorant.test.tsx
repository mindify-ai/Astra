import { demoSeed, MockAgentSecrets, MockClient, type Op } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

const KEY = 'vio-secret-run-key-0000'
const ENDPOINT = 'https://agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io'

/** Records every op the UI submits, to prove the run key never enters one. */
class RecordingClient extends MockClient {
  sent: Op[] = []
  protected override async send(ops: Op[]): Promise<void> {
    this.sent.push(...ops)
    return super.send(ops)
  }
}

describe('the Astra agent on Viorant', () => {
  it('prefills the endpoint, saves the run key on this machine only, and connects', async () => {
    const client = new RecordingClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
    const agentSecrets = new MockAgentSecrets()
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/setup/agents' }}
        host={{ agentSecrets }}
      />,
    )
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Astra' }))
    expect(screen.getByText('VIORANT · HARNESS')).toBeTruthy()
    expect(screen.getByLabelText('Endpoint')).toHaveProperty('value', ENDPOINT)
    const key = screen.getByLabelText('Run key')
    expect(key).toHaveProperty('type', 'password')
    await user.type(key, KEY)
    await user.click(screen.getByRole('button', { name: 'Connect agent' }))

    expect(await within(screen.getByRole('status')).findByText('Connected')).toBeTruthy()
    expect(agentSecrets.saved).toEqual(['viorant_run_key'])
    expect(await agentSecrets.has('viorant_run_key')).toBe(true)
    expect(screen.getByText('Key saved on this machine')).toBeTruthy()
    expect(screen.getByLabelText('Run key')).toHaveProperty('value', '')
    expect(client.getState().agents['a-astra-viorant']).toMatchObject({
      status: 'connected',
      nodeId: 'n-mark-desktop',
      adapter: { type: 'viorant', endpoint: ENDPOINT },
    })
    expect(client.sent.length).toBeGreaterThan(0)
    expect(JSON.stringify(client.sent)).not.toContain(KEY)
    expect(JSON.stringify(client.getState())).not.toContain(KEY)
  })

  it('without a keychain (the web app) or on another node, says where to set the key instead', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/setup/agents' }} />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Astra' }))
    expect(screen.queryByLabelText('Run key')).toBeNull()
    expect(screen.getByText(/Set ASTRA_SECRET_VIORANT_RUN_KEY on the runner node/)).toBeTruthy()

    await user.click(
      within(screen.getByRole('group', { name: 'Runs on' })).getByRole('radio', { name: /build-01/ }),
    )
    expect(screen.getByText(/Set ASTRA_SECRET_VIORANT_RUN_KEY on build-01/)).toBeTruthy()
  })

  it('hides the key field when the agent runs on another node, even on the desktop', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/setup/agents' }}
        host={{ agentSecrets: new MockAgentSecrets() }}
      />,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Astra' }))
    expect(screen.getByLabelText('Run key')).toBeTruthy()
    await user.click(
      within(screen.getByRole('group', { name: 'Runs on' })).getByRole('radio', { name: /build-01/ }),
    )
    expect(screen.queryByLabelText('Run key')).toBeNull()
    expect(screen.getByText(/Set ASTRA_SECRET_VIORANT_RUN_KEY on build-01/)).toBeTruthy()
  })
})
