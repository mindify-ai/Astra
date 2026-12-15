import { demoSeed, MockClient, type SeedFile, simulationAgentType } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import type { Platform } from '../src/context'

const CSV = 'models/sir.sim.csv'
const ROWS = [
  'time,S,I,R',
  '0,990,10,0',
  '15,227.5,479.98,292.5',
  '30,20.1,180.3,799.6',
  '60,7.27,10.07,982.65',
]

/** The demo workspace, where result A of the pricing race also carries a simulation run. */
function seedWithRun(): SeedFile {
  const seed = structuredClone(demoSeed)
  const result = seed.entities.find((e) => e.kind === 'result' && e.id === 'res-015-a')
  if (result?.kind !== 'result') throw new Error('the demo seed has no result A')
  result.diff.push({ path: CSV, lines: ROWS.map((text) => ({ kind: 'add', text })) })
  return seed
}

function mount(path: string, platform: Platform = 'mac', seed = seedWithRun()) {
  const client = new MockClient({ seed, latency: 0 })
  render(<AstraApp client={client} platform={platform} history={{ memory: path }} />)
  return { client, user: userEvent.setup() }
}

describe('simulation runs in a result', () => {
  it('charts the run on the review screen and keeps its rows out of the diff', async () => {
    mount('/missions/m-015/review')
    const card = (await screen.findByRole('heading', { name: 'Result A' })).closest('article') as HTMLElement
    const run = within(card).getByRole('figure', { name: `Simulation ${CSV}` })
    expect(within(run).getByText('4 points · 3 series')).toBeTruthy()
    expect(within(run).getByRole('img').getAttribute('aria-label')).toContain('S, I, R over time 0 to 60')
    // The readout starts on the last row.
    expect(within(run).getByText('982.65')).toBeTruthy()
    // The code is still a diff; the CSV rows are not repeated under the chart.
    expect(within(card).getByText('src/pricing/handler.ts')).toBeTruthy()
    expect(within(card).queryByText(/15,227\.5/)).toBeNull()
    // Result B has no run.
    const other = screen.getByRole('heading', { name: 'Result B' }).closest('article') as HTMLElement
    expect(within(other).queryByRole('figure')).toBeNull()
  })

  it('charts the run on the phone', async () => {
    mount('/missions/m-015/review', 'ios')
    expect(await screen.findByRole('figure', { name: `Simulation ${CSV}` })).toBeTruthy()
    expect(screen.getByText('src/pricing/handler.ts')).toBeTruthy()
  })

  it('shows the chart above the file’s rows in the code review', async () => {
    mount('/missions/m-015/review/res-015-a')
    const file = await screen.findByRole('region', { name: CSV })
    expect(within(file).getByRole('figure', { name: `Simulation ${CSV}` })).toBeTruthy()
    // Every row is still there to read and comment on.
    const rows = within(file).getByRole('table', { name: `Diff of ${CSV}` })
    expect(within(rows).getByText('15,227.5,479.98,292.5')).toBeTruthy()
  })

  it('leaves results without a run as they were', async () => {
    mount('/missions/m-015/review', 'mac', demoSeed)
    await screen.findByRole('heading', { name: 'Result A' })
    expect(screen.queryByRole('figure')).toBeNull()
  })
})

describe('the simulation scientist agent type', () => {
  it('is offered ready-made on the agents screen, once', async () => {
    const { client, user } = mount('/agents?tab=types', 'mac', demoSeed)
    await user.click(await screen.findByRole('button', { name: `+ ${simulationAgentType.name}` }))
    const form = screen.getByRole('form', { name: 'New agent type' })
    expect((within(form).getByLabelText('Name') as HTMLInputElement).value).toBe('Simulation scientist')
    expect((within(form).getByLabelText('Role') as HTMLSelectElement).value).toBe('builder')
    expect((within(form).getByLabelText('Instructions') as HTMLTextAreaElement).value).toContain('.sim.json')
    await user.click(within(form).getByRole('button', { name: 'Save agent type' }))

    const created = Object.values(client.getState().agentTypes).find((t) => t.name === 'Simulation scientist')
    expect(created).toMatchObject({ role: 'builder', instructions: simulationAgentType.instructions })
    expect(client.getState().agents[created?.agentId ?? '']?.status).toBe('connected')
    expect(screen.queryByRole('button', { name: `+ ${simulationAgentType.name}` })).toBeNull()
    expect(screen.getByRole('button', { name: '+ New agent type' })).toBeTruthy()
  })
})
