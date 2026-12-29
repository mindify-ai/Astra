import { demoSeed, MockClient, MockSandbox, type SeedFile, sandboxAgent } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src/App'

type Props = Partial<Parameters<typeof AstraApp>[0]>

function mount(sandbox: MockSandbox | undefined, props: Props = {}, seed: SeedFile = demoSeed, path = '/') {
  const client = new MockClient({ seed, latency: 0 })
  render(
    <AstraApp
      client={client}
      platform="mac"
      history={{ memory: path }}
      host={sandbox ? { sandbox } : {}}
      {...props}
    />,
  )
  return { client, user: userEvent.setup() }
}
const goalBox = async () => (await screen.findByRole('textbox', { name: 'Goal' })) as HTMLTextAreaElement
const missionWith = (client: MockClient, goal: string) =>
  Object.values(client.getState().missions).find((m) => m.goal === goal)
const picker = () => screen.findByRole('group', { name: 'Where the mission runs' })

afterEach(() => localStorage.clear())

describe('where a mission runs', () => {
  it('offers no choice where the sync server has no cloud sandbox', async () => {
    mount(undefined)
    await goalBox()
    expect(screen.queryByRole('group', { name: 'Where the mission runs' })).toBeNull()
  })

  it('runs on your computer unless you choose the sandbox', async () => {
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    const { client, user } = mount(sandbox)
    const group = await picker()
    expect(within(group).getByRole('button', { name: 'Cloud sandbox' }).getAttribute('aria-pressed')).toBe(
      'false',
    )
    await user.type(await goalBox(), 'Cache the prices')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await waitFor(() => expect(missionWith(client, 'Cache the prices')).toBeDefined())
    expect(missionWith(client, 'Cache the prices')?.nodeId).not.toBe('n-sandbox-p-mark')
    expect((await sandbox.status()).state).toBe('off')
  })

  it('starts the sandbox with the mission, on its own clone and its own agent', async () => {
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark', usedMinutes: 42 })
    const { client, user } = mount(sandbox)
    const group = await picker()
    await user.click(within(group).getByRole('button', { name: 'Cloud sandbox' }))
    expect(within(group).getByText('Starts with the mission')).toBeTruthy()
    expect(within(group).getByText('2 h 18 min left today')).toBeTruthy()
    await user.type(await goalBox(), 'Cache the prices')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await waitFor(() => expect(missionWith(client, 'Cache the prices')).toBeDefined(), { timeout: 8000 })
    const s = client.getState()
    const mission = missionWith(client, 'Cache the prices')
    expect(mission?.nodeId).toBe('n-sandbox-p-mark')
    const repo = s.repositories[mission?.repoId ?? '']
    expect(repo?.path?.startsWith('/workspace/')).toBe(true)
    expect(repo?.remoteUrl).toBe('https://github.com/mindify-ai/gateway')
    const seats = Object.values(s.missionAgents).filter((ma) => ma.missionId === mission?.id)
    expect(seats.length).toBeGreaterThan(0)
    expect(new Set(seats.map((ma) => ma.agentId))).toEqual(new Set([sandboxAgent('n-sandbox-p-mark').id]))
    expect((await sandbox.status()).state).toBe('running')
    // The choice is kept on this device.
    expect(localStorage.getItem('astra.runsOn')).toBe('sandbox')
  }, 15_000)

  it('says what the plan needs instead of choosing it, when the plan has no sandbox', async () => {
    const sandbox = new MockSandbox({ allowed: false, minLevel: 'pro' })
    const { user } = mount(sandbox)
    const group = await picker()
    await user.click(within(group).getByRole('button', { name: 'Cloud sandbox' }))
    expect(within(group).getByRole('button', { name: 'Cloud sandbox' }).getAttribute('aria-pressed')).toBe(
      'false',
    )
    expect(within(group).getByText(/Comes with Astra Member Pro and up/)).toBeTruthy()
    expect(within(group).getByRole('link', { name: 'See plans' })).toBeTruthy()
  })

  it('says why the sandbox could not take the mission, and starts nothing', async () => {
    const sandbox = new MockSandbox({ dailyMinutes: 60, usedMinutes: 58 })
    const { client, user } = mount(sandbox)
    const group = await picker()
    await user.click(within(group).getByRole('button', { name: 'Cloud sandbox' }))
    await user.type(await goalBox(), 'Cache the prices')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    expect((await within(group).findByRole('alert')).textContent).toMatch(/used up/)
    expect(missionWith(client, 'Cache the prices')).toBeUndefined()
  })

  it('lets a phone with no agent of its own start a mission in the sandbox', async () => {
    const seed: SeedFile = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) =>
        e.kind === 'agent' ? { ...e, status: 'notConnected' as const } : e,
      ),
    }
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    const { client, user } = mount(sandbox, { platform: 'ios' }, seed)
    await user.click(await screen.findByRole('link', { name: 'New mission' }))
    const group = await picker()
    const start = screen.getByRole('button', { name: 'Start →' })
    expect((start as HTMLButtonElement).disabled).toBe(true)
    await user.click(within(group).getByRole('button', { name: 'Cloud sandbox' }))
    expect((start as HTMLButtonElement).disabled).toBe(false)
    await user.type(await goalBox(), 'Cache the prices')
    await user.click(start)
    await waitFor(() => expect(missionWith(client, 'Cache the prices')?.nodeId).toBe('n-sandbox-p-mark'), {
      timeout: 8000,
    })
  }, 15_000)

  it('stops a running sandbox from the picker', async () => {
    const sandbox = new MockSandbox()
    await sandbox.start('ws-1')
    await sandbox.status()
    localStorage.setItem('astra.runsOn', 'sandbox')
    const { user } = mount(sandbox)
    const group = await picker()
    expect(await within(group).findByText('Running')).toBeTruthy()
    await user.click(within(group).getByRole('button', { name: 'Stop sandbox' }))
    expect(await within(group).findByText('Starts with the mission')).toBeTruthy()
    expect((await sandbox.status()).state).toBe('off')
  })
})
