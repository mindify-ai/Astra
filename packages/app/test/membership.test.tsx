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

describe('Astra Member no longer turns the Astra agent on', () => {
  it('leaves the Astra agent alone for a member', async () => {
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

  it('offers membership for $10 a month on the free plan', async () => {
    const b = billing()
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText('Free')).toBeTruthy()
    expect(within(section).getByText('$10 a month (USD)')).toBeTruthy()
    expect(within(section).getByText(/^Remote access:/)).toBeTruthy()
    expect(within(section).getByText(/^Monitoring:/)).toBeTruthy()
    expect(within(section).queryByText(/Astra agent/)).toBeNull()
    expect(within(section).queryByRole('button', { name: 'Manage billing' })).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Become a member' }))
    expect(b.upgrade).toHaveBeenCalledOnce()
  })

  it('shows a member their plan and renewal, and manages billing', async () => {
    const b = billing()
    const { user } = mount(withPlan('pro'), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getAllByText('Astra Member').length).toBeGreaterThan(0)
    expect(within(section).getByText('Renews')).toBeTruthy()
    expect(within(section).getByText(/Sync, remote access and monitoring are on/)).toBeTruthy()
    expect(within(section).queryByRole('button', { name: 'Become a member' })).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Manage billing' }))
    expect(b.manage).toHaveBeenCalledOnce()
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
    await user.click(within(section).getByRole('button', { name: 'Become a member' }))
    expect(
      await within(section).findByText('Astra Member is not available on this sync server.'),
    ).toBeTruthy()
  })

  it('says Stripe is open in the browser when the app stays on screen', async () => {
    const b = billing({ elsewhere: true })
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    await user.click(within(section).getByRole('button', { name: 'Become a member' }))
    expect(await within(section).findByText(/payment page is open in your browser/)).toBeTruthy()
  })

  it('thanks you on the way back from Stripe', async () => {
    mount(withPlan(null), '/settings', { ...billing(), returned: 'success' })
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).getByText(/Your membership turns on as soon as Stripe confirms/)).toBeTruthy()
  })

  it('has no billing buttons without a sync server', async () => {
    mount(withPlan(null), '/settings')
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(within(section).queryByRole('button', { name: 'Become a member' })).toBeNull()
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
    expect(within(section).queryByRole('button', { name: 'Become a member' })).toBeNull()
    const link = within(section).getByRole('link', { name: 'Sign in to become a member' })
    expect(link.getAttribute('href')).toMatch(/\/signin\?next=member$/)
  })

  it('continues to Stripe when the desktop app comes back signed in from becoming a member', async () => {
    const b = { ...billing(), returned: 'upgrade' as const, elsewhere: true }
    mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    await vi.waitFor(() => expect(b.upgrade).toHaveBeenCalledOnce())
    expect(await within(section).findByText(/Stripe’s payment page is open in your browser/)).toBeTruthy()
  })
})
