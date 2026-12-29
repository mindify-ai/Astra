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

describe('continuing a running mission in the cloud', () => {
  const activeMissionId = () =>
    Object.values(new MockClient({ seed: demoSeed, latency: 0 }).getState().missions).find(
      (m) => m.archivedAt === null && m.status !== 'merged' && m.status !== 'done',
    )!.id

  it('hides the button when the sync server offers no cloud sandbox', async () => {
    const missionId = activeMissionId()
    mount(undefined, {}, demoSeed, `/missions/${missionId}`)
    await screen.findByRole('list', { name: 'Thread' })
    expect(screen.queryByRole('button', { name: 'Continue in cloud' })).toBeNull()
  })

  it('shows the member message instead of moving when the plan has no sandbox', async () => {
    const missionId = activeMissionId()
    const sandbox = new MockSandbox({ allowed: false, minLevel: 'pro', nodeId: 'n-sandbox-p-mark' })
    const { client, user } = mount(sandbox, {}, demoSeed, `/missions/${missionId}`)
    const btn = await screen.findByRole('button', { name: 'Continue in cloud' })
    await user.click(btn)
    expect(await screen.findByText(/Comes with Astra Member Pro and up/)).toBeTruthy()
    expect(client.getState().missions[missionId]?.nodeId).not.toBe('n-sandbox-p-mark')
  })

  it('hands the mission to the sandbox, shows the safe-to-close banner, and stops cleanly', async () => {
    const missionId = activeMissionId()
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark', usedMinutes: 30, dailyMinutes: 180 })
    const { client, user } = mount(sandbox, {}, demoSeed, `/missions/${missionId}`)
    const btn = await screen.findByRole('button', { name: 'Continue in cloud' })
    await user.click(btn)

    const banner = await screen.findByRole('status', {}, { timeout: 8000 })
    expect(banner.textContent).toMatch(/Running in the cloud/)
    expect(banner.textContent).toMatch(/Safe to close your laptop/)
    expect(banner.textContent).toMatch(/2 h 30 min left/)
    expect(client.getState().missions[missionId]?.nodeId).toBe('n-sandbox-p-mark')
    expect(screen.queryByRole('button', { name: 'Continue in cloud' })).toBeNull()

    await user.click(within(banner).getByRole('button', { name: 'Stop sandbox' }))
    expect(await screen.findByText(/Cloud sandbox stopped/)).toBeTruthy()
    expect((await sandbox.status()).state).toBe('off')
  }, 15_000)

  it('does not offer Continue in cloud for a merged or archived mission', async () => {
    const mergedId = activeMissionId()
    const seed: SeedFile = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) =>
        e.kind === 'mission' && e.id === mergedId ? { ...e, status: 'merged' as const } : e,
      ),
    }
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    mount(sandbox, {}, seed, `/missions/${mergedId}`)
    await screen.findByRole('list', { name: 'Thread' })
    expect(screen.queryByRole('button', { name: 'Continue in cloud' })).toBeNull()
  })
})
