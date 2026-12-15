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

/** A run as the hosted agent reports it: one JSON event a line. */
const runStream = [
  { kind: 'memory.loaded', ts: 1, docs: [{ id: 'd1', name: 'rsi-state', layer: 'seed' }], count: 1 },
  { kind: 'run.started', ts: 2, agent_id: 'a-1' },
  { kind: 'task.tool_call', ts: 3, task_index: 0, tool_name: 'huggingface-co__hf_whoami', arg_shape: '{}' },
  { kind: 'task.tool_result', ts: 4, task_index: 0, tool_name: 'huggingface-co__hf_whoami', ok: true },
  { kind: 'task.tool_call', ts: 5, task_index: 0, tool_name: 'huggingface-co__hf_fs', arg_shape: '{}' },
  {
    kind: 'task.tool_result',
    ts: 6,
    task_index: 0,
    tool_name: 'huggingface-co__hf_fs',
    ok: false,
    reason: 'ToolError',
  },
  {
    kind: 'run.completed',
    ts: 7,
    final_output: '### Execution plan\n\n1. Add `llms.txt` at the root\n2. Update `robots.txt`',
    total_duration_ms: 36455,
  },
]
  .map((e) => JSON.stringify(e))
  .join('\n')

describe('Astra Agent on Astra Cloud', () => {
  it('shows a run that reached the thread as events as its answer and its tool calls', async () => {
    const seed = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) =>
        e.kind === 'message' && e.id === 'msg-014-2' ? { ...e, body: runStream, plan: [], log: [] } : e,
      ),
    }
    const client = new MockClient({ seed, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/missions/m-014' }} />)
    expect(await screen.findByRole('heading', { name: 'Execution plan' })).toBeTruthy()
    expect(screen.getByText('llms.txt')).toBeTruthy()
    expect(screen.queryByText(/run\.started|final_output|arg_shape/)).toBeNull()
    const main = document.body.textContent ?? ''
    expect(main).toContain('call    hf_whoami (huggingface-co)')
    expect(main).toContain('failed  hf_fs (huggingface-co): ToolError')
    expect(main).toContain('memory  rsi-state')
  })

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
    expect(screen.getByText('BUILT IN · MINDIFY AI')).toBeTruthy()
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

  it("shows an earlier Viorant row at Astra's own agent as Astra Agent, and saves it that way", async () => {
    const earlier = {
      kind: 'agent' as const,
      id: 'a-astra-viorant',
      name: 'Astra',
      vendor: 'VIORANT',
      category: 'harness' as const,
      transport: 'Endpoint',
      adapter: {
        type: 'viorant' as const,
        endpoint: 'https://agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io',
      },
      runsOn: 'local' as const,
      nodeId: 'n-mark-desktop',
      commandPolicy: 'askMe' as const,
      status: 'connected' as const,
      requiresNetwork: true,
    }
    // A workspace from before the change: it has the earlier row and not the new one.
    const before = demoSeed.entities.filter((e) => e.id !== 'a-astra-agent')
    const seed = { ...demoSeed, entities: [...before, earlier] }
    const client = new RecordingClient({ seed, latency: 0, nodeId: 'n-mark-desktop' })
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
    // One Astra Agent row: the earlier one stands in for the catalog's.
    const rows = await screen.findAllByRole('button', { name: 'Astra Agent' })
    expect(rows).toHaveLength(1)
    await user.click(rows[0] as HTMLElement)
    expect(screen.getByText('BUILT IN · MINDIFY AI')).toBeTruthy()
    expect(screen.getByText(/Astra Agent runs on Astra Cloud/)).toBeTruthy()
    expect(screen.queryByLabelText('Endpoint')).toBeNull()
    expect(screen.queryByLabelText('Run key')).toBeNull()

    // It was connected: saving it again writes it as Astra Agent.
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await within(screen.getByRole('status')).findByText('Connected')).toBeTruthy()
    expect(client.getState().agents['a-astra-viorant']).toMatchObject({
      name: 'Astra Agent',
      vendor: 'MINDIFY AI',
      transport: 'Built in · on Astra Cloud',
      adapter: { type: 'astraAgent' },
      status: 'connected',
    })
    expect(client.getState().agents['a-astra-agent']).toBeUndefined()
    expect(agentSecrets.saved).toEqual([])
  })
})
