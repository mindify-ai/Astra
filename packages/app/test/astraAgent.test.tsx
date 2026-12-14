import { demoSeed, MockAgentSecrets, MockClient, type Op } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

class RecordingClient extends MockClient {
  sent: Op[] = []
  protected override async send(ops: Op[]): Promise<void> {
    this.sent.push(...ops)
    return super.send(ops)
  }
}

describe('Astra Agent on Astra Cloud', () => {
  it('has nothing to set up: no address, no run key, and none in any op', async () => {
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
    await user.click(await screen.findByRole('button', { name: 'Astra Agent' }))
    expect(screen.getByText('MINDIFY AI · BUILT IN')).toBeTruthy()
    expect(screen.getByText(/Astra Agent runs on Astra Cloud/)).toBeTruthy()
    expect(screen.getByText(/comes with Astra Member and its free trial/)).toBeTruthy()
    expect(screen.queryByLabelText('Endpoint')).toBeNull()
    expect(screen.queryByLabelText('Run key')).toBeNull()
    // Mark is an Astra Member in the demo: nothing to start.
    expect(screen.queryByRole('link', { name: 'Start the free trial in Settings →' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Connect agent' }))
    expect(await within(screen.getByRole('status')).findByText('Connected')).toBeTruthy()
    expect(client.getState().agents['a-astra-agent']).toMatchObject({
      status: 'connected',
      nodeId: 'n-mark-desktop',
      adapter: { type: 'astraAgent' },
    })
    expect(agentSecrets.saved).toEqual([])
    expect(JSON.stringify(client.sent)).not.toContain('viorant.io')
  })

  it('points someone who is not a member to the free trial', async () => {
    const seed = { ...demoSeed, entities: demoSeed.entities.filter((e) => e.kind !== 'plan') }
    const client = new MockClient({ seed, latency: 0, nodeId: 'n-mark-desktop' })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/setup/agents' }} />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Astra Agent' }))
    expect(screen.getByRole('link', { name: 'Start the free trial in Settings →' })).toBeTruthy()
  })
})
