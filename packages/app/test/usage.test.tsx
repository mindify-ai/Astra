import { demoSeed, MockClient, MockUsage, UsageError, type UsageReport } from '@astra/client'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'
import { actionName } from '../src/screens/Usage'

const none = { newPeople: 0, activePeople: 0, missions: 0, merges: 0, messages: 0, creditMicros: 0 }

const report = (days: number, change: Partial<UsageReport> = {}): UsageReport => ({
  generatedAt: '2026-12-31T12:00:00Z',
  days,
  people: 4,
  activeDay: 1,
  activeWeek: 2,
  activeMonth: 3,
  now: { newPeople: 3, activePeople: 3, missions: 5, merges: 2, messages: 41, creditMicros: 1_250_000 },
  before: { ...none, messages: 6 },
  daily: Array.from({ length: days }, (_, i) => ({
    ...none,
    day: new Date(Date.UTC(2026, 11, 31 - (days - 1 - i))).toISOString().slice(0, 10),
    activePeople: i % 3,
  })),
  funnel: { joined: 3, active: 2, startedMission: 1, merged: 1 },
  cohorts: [
    { week: '2026-12-14', people: 0, active: [0, 0, 0] },
    { week: '2026-12-21', people: 2, active: [2, 1] },
    { week: '2026-12-28', people: 1, active: [1] },
  ],
  plans: [
    { name: 'free', count: 3, people: 3 },
    { name: 'trial', count: 1, people: 1 },
  ],
  actions: [
    { name: 'put:message', count: 41, people: 2 },
    { name: 'command:setWorkMode', count: 1, people: 1 },
  ],
  topologies: [{ name: 'swarm', count: 5, people: 2 }],
  models: [{ model: 'model-a', requests: 9, tokens: 120_000, costMicros: 1_250_000, people: 1 }],
  list: [
    {
      id: 'p-gh-lin',
      name: 'Lin',
      joinedAt: '2026-12-22T09:00:00Z',
      plan: 'trial',
      lastActive: '2026-12-31',
      activeDays: 6,
      missions: 5,
      merges: 2,
      messages: 41,
      creditMicros: 1_250_000,
    },
    {
      id: 'p-ck-2',
      name: 'Jo',
      joinedAt: '2026-12-29T09:00:00Z',
      plan: 'free',
      lastActive: null,
      activeDays: 0,
      missions: 0,
      merges: 0,
      messages: 0,
      creditMicros: 0,
    },
  ],
  ...change,
})

const mount = (host: HostCapabilities, platform: 'mac' | 'ios' = 'mac', path = '/usage') =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={host}
    />,
  )

describe('usage', () => {
  it('shows who uses Astra, how much and for what', async () => {
    mount({ usage: new MockUsage(report) })
    const row = (await screen.findByText('p-gh-lin')).closest('tr') as HTMLElement
    expect(within(row).getByText('Trial')).toBeTruthy()
    expect(within(row).getByText('$1.25')).toBeTruthy()
    expect(within(screen.getByText('p-ck-2').closest('tr') as HTMLElement).getByText('Never')).toBeTruthy()
    expect(
      screen.getByRole('img', { name: /People a day: Active, New over day Dec 2 to Dec 31/ }),
    ).toBeTruthy()
    const funnel = screen.getByRole('region', { name: 'From joining to merging' })
    expect(within(funnel).getByText('2 · 67%')).toBeTruthy()
    // A week nobody joined in has no row, and a week still to come no share.
    const retention = screen.getByRole('region', { name: 'Coming back' })
    expect(within(retention).queryByText('Dec 14')).toBeNull()
    expect(within(retention).getByText('50%')).toBeTruthy()
    const doing = screen.getByRole('region', { name: 'What people do' })
    expect(within(doing).getByText('Wrote a message')).toBeTruthy()
    expect(within(doing).getByText('Set work mode')).toBeTruthy()
  })

  it('reads another range when asked', async () => {
    const usage = new MockUsage(report)
    mount({ usage })
    fireEvent.click(await screen.findByRole('button', { name: '7 days' }))
    expect(await screen.findByText('6 in the 7 days before')).toBeTruthy()
    expect(usage.asked).toEqual([30, 7])
  })

  it('says why when it cannot be read, and tries again', async () => {
    const usage = new MockUsage(report)
    usage.error = new UsageError('network')
    mount({ usage })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not reach the sync server/)
    usage.error = null
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('p-gh-lin')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('has honest empty states on a server nobody uses yet', async () => {
    mount({
      usage: new MockUsage((days) =>
        report(days, {
          people: 0,
          now: none,
          before: none,
          funnel: { joined: 0, active: 0, startedMission: 0, merged: 0 },
          cohorts: [],
          plans: [],
          actions: [],
          topologies: [],
          models: [],
          list: [],
        }),
      ),
    })
    expect(await screen.findByText('Nobody joined in this range.')).toBeTruthy()
    expect(screen.getByText('No missions in this range.')).toBeTruthy()
  })

  it('is offered to admins only', async () => {
    const { unmount } = mount({}, 'mac')
    expect(await screen.findByText(/Only this sync server's admins can see usage/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Account and settings/ }))
    expect(screen.queryByRole('menuitem', { name: 'Usage of Astra' })).toBeNull()
    unmount()
    mount({ usage: new MockUsage(report) }, 'mac', '/board')
    fireEvent.click(await screen.findByRole('button', { name: /Account and settings/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Usage of Astra' }))
    expect(await screen.findByText('p-gh-lin')).toBeTruthy()
  })

  it('opens on a phone from Settings', async () => {
    mount({ usage: new MockUsage(report) }, 'ios', '/settings')
    fireEvent.click(await screen.findByRole('link', { name: 'Usage of Astra' }))
    await waitFor(() => expect(screen.getByText('p-gh-lin')).toBeTruthy())
  })

  it('names an action it has no words for by its own', () => {
    expect(actionName('command:setTopology')).toBe('Set topology')
    expect(actionName('delete:noteComment')).toBe('Deleted: note comment')
  })
})
