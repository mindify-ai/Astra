import { BillingError, demoSeed, type Entity, MockClient } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostBilling, type HostCapabilities } from '../src'

type Seed = typeof demoSeed

/** The demo workspace with Mark's plan replaced (`pro` is Astra Member on the wire) (`null` = no plan at all, as for someone who never subscribed). */
function withPlan(tier: 'free' | 'pro' | null, extra: Partial<Extract<Entity, { kind: 'plan' }>> = {}): Seed {
  const entities: Entity[] = demoSeed.entities.filter((e) => e.kind !== 'plan')
  if (tier)
    entities.push({
      kind: 'plan',
      id: 'p-mark',
      personId: 'p-mark',
      tier,
      renewsAt: tier === 'pro' ? '2026-12-21T08:30:00Z' : null,
      cancelAtPeriodEnd: false,
      level: tier === 'pro' ? 'sync' : null,
      trialEndsAt: null,
      ...extra,
    })
  return { ...demoSeed, entities }
}

function mount(seed: Seed, path = '/', billing?: HostBilling, host: HostCapabilities = {}) {
  const client = new MockClient({ seed, latency: 0 })
  render(<AstraApp client={client} platform="mac" history={{ memory: path }} host={{ ...host, billing }} />)
  return { client, user: userEvent.setup() }
}

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('Astra Member no longer turns the local Astra agent on', () => {
  it('leaves the local Astra agent alone for a member', async () => {
    const { client } = mount(withPlan('pro'))
    await screen.findAllByRole('heading')
    await new Promise((r) => setTimeout(r, 20))
    expect(client.getState().agents['a-astra']?.status).toBe('notConnected')
  })
})

describe('Astra Member in Settings', () => {
  const billing = (over: Partial<HostBilling> = {}): HostBilling => ({
    upgrade: vi.fn(async () => {}),
    manage: vi.fn(async () => {}),
    ...over,
  })

  it('offers Sync, Pro and Max on the free plan, and checks out the one you choose', async () => {
    const b = billing()
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText('Free')).toBeTruthy()
    const plans = within(section).getByRole('list', { name: 'Astra Member plans' })
    expect(within(plans).getByLabelText('Astra Member Sync, $10 a month (USD)')).toBeTruthy()
    expect(within(plans).getByLabelText('Astra Member Pro, $20 a month (USD)')).toBeTruthy()
    expect(within(plans).getByLabelText('Astra Member Max, $100 a month (USD)')).toBeTruthy()
    expect(within(section).getByText(/Every plan syncs your workspace/)).toBeTruthy()
    expect(within(section).getByText(/Have a promotion code\? Add it on Stripe’s checkout page/)).toBeTruthy()
    // No credit on this sync server: the plans say nothing about it.
    expect(within(section).queryByText(/Astra credit/)).toBeNull()
    expect(within(section).queryByRole('button', { name: 'Manage billing' })).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Choose Max' }))
    expect(b.upgrade).toHaveBeenCalledWith('max')
  })

  it('marks plans this sync server does not sell', async () => {
    const b = billing()
    mount(withPlan(null), '/settings', b, {
      credit: { members: async () => ({ enabled: true, levels: ['sync'], trialDays: 7 }) },
    })
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    const max = await within(section).findByRole('button', { name: 'Max is not offered here' })
    expect(max).toHaveProperty('disabled', true)
    expect(within(section).getByRole('button', { name: 'Choose Sync' })).toHaveProperty('disabled', false)
  })

  it('shows the free trial, the days left, and lets you pick the plan to keep', async () => {
    const ends = new Date(Date.now() + 3 * 86_400_000 - 60_000).toISOString()
    const b = billing()
    const { user } = mount(
      withPlan('pro', { level: 'pro', trialEndsAt: ends, renewsAt: ends, cancelAtPeriodEnd: true }),
      '/settings',
      b,
    )
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText('Astra Member Pro trial')).toBeTruthy()
    expect(within(section).getByText('Trial ends')).toBeTruthy()
    expect(within(section).getByText(/free trial of Pro: 3 days left, no card on file/)).toBeTruthy()
    expect(within(section).getByText('On your trial')).toBeTruthy()
    expect(within(section).queryByText('Renews')).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Choose Pro' }))
    expect(b.upgrade).toHaveBeenCalledWith('pro')
  })

  it('says when the trial ended', async () => {
    const ended = '2026-11-01T09:00:00Z'
    mount(withPlan('free', { trialEndsAt: ended }), '/settings', billing())
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText(/Your free trial ended on/)).toBeTruthy()
  })

  it('sends a paying member to Stripe’s page to switch to the plan picked, so nobody pays twice', async () => {
    const b = billing()
    const { user } = mount(withPlan('pro', { level: 'pro' }), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText('$20 a month (USD)')).toBeTruthy()
    expect(within(section).getByText('Your plan')).toBeTruthy()
    expect(within(section).queryByRole('button', { name: 'Choose Pro' })).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Choose Max' }))
    expect(b.manage).toHaveBeenCalledExactlyOnceWith('max')
    expect(b.upgrade).not.toHaveBeenCalled()
  })

  it('shows a member their plan and renewal, and manages billing', async () => {
    const b = billing()
    const { user } = mount(withPlan('pro'), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getAllByText('Astra Member').length).toBeGreaterThan(0)
    expect(within(section).getByText('Renews')).toBeTruthy()
    expect(within(section).getByText(/Sync, remote access and monitoring are on/)).toBeTruthy()
    expect(within(section).getByText('$10 a month (USD)')).toBeTruthy()
    expect(within(section).queryByText('Trial ends')).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Manage billing' }))
    expect(b.manage).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('says when a cancelled subscription ends', async () => {
    mount(withPlan('pro', { cancelAtPeriodEnd: true }), '/settings', billing())
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText('Ends')).toBeTruthy()
  })

  it('explains a failed upgrade', async () => {
    const b = billing({ upgrade: vi.fn(async () => Promise.reject(new BillingError('notConfigured'))) })
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    await user.click(within(section).getByRole('button', { name: 'Choose Sync' }))
    expect(
      await within(section).findByText('Astra Member is not available on this sync server.'),
    ).toBeTruthy()
  })

  it('says Stripe is open in the browser when the app stays on screen', async () => {
    const b = billing({ elsewhere: true })
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    await user.click(within(section).getByRole('button', { name: 'Choose Pro' }))
    expect(await within(section).findByText(/checkout page is open in your browser/)).toBeTruthy()
  })

  it('thanks you on the way back from Stripe', async () => {
    mount(withPlan(null), '/settings', { ...billing(), returned: 'success' })
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText(/Your membership turns on as soon as Stripe confirms/)).toBeTruthy()
  })

  it('has no billing buttons without a sync server', async () => {
    mount(withPlan(null), '/settings')
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).queryByRole('button', { name: 'Choose Sync' })).toBeNull()
    expect(within(section).queryByRole('link', { name: 'Sign in to become a member' })).toBeNull()
  })

  it('asks the desktop app to sign in first: Stripe’s page is opened with your session', async () => {
    const account = {
      server: '',
      person: null,
      auth: vi.fn(),
      signIn: vi.fn(),
    } as HostCapabilities['account']
    mount(withPlan(null), '/settings', undefined, { account })
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).queryByRole('button', { name: 'Choose Sync' })).toBeNull()
    const link = within(section).getByRole('link', { name: 'Sign in to become a member' })
    expect(link.getAttribute('href')).toMatch(/\/signin$/)
  })
})

describe('Astra Member on the phone', () => {
  it('puts the account and its free trial first while signed out', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const host: HostCapabilities = {
      account: { server: 'https://sync.example.com', person: null, auth: vi.fn(), signIn: vi.fn() },
      credit: { members: async () => ({ enabled: true, levels: ['sync', 'pro', 'max'], trialDays: 7 }) },
    }
    render(<AstraApp client={client} platform="ios" history={{ memory: '/' }} host={host} />)
    const card = await screen.findByLabelText('Astra Member')
    const start = await within(card).findByRole('link', { name: 'Start 7-day free trial →' })
    expect(start.getAttribute('href')).toMatch(/\/signin$/)
    expect(within(card).getByText(/starts with 7 days of Sync, free, with no card/)).toBeTruthy()
    // One button, and no price list to read first: the plans are in Settings.
    expect(within(card).getAllByRole('link')).toHaveLength(1)
    expect(within(card).queryByRole('list', { name: 'Astra Member plans' })).toBeNull()
  })

  it('says nothing about membership once signed in', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const host: HostCapabilities = {
      account: {
        server: 'https://sync.example.com',
        person: { kind: 'person', id: 'p-mark', name: 'Mark', initials: 'MK' },
        auth: vi.fn(),
        signIn: vi.fn(),
      },
    }
    render(<AstraApp client={client} platform="android" history={{ memory: '/' }} host={host} />)
    await screen.findByText('Start a mission.')
    expect(screen.queryByRole('link', { name: /free trial/ })).toBeNull()
  })
})
