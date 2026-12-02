import { BillingError, demoSeed, type Entity, MockClient } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostBilling } from '../src'

type Seed = typeof demoSeed

/** The demo workspace with Mark's plan replaced (`null` = no plan at all, as for someone who never subscribed). */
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

function mount(seed: Seed, path = '/', billing?: HostBilling) {
  const client = new MockClient({ seed, latency: 0 })
  render(<AstraApp client={client} platform="mac" history={{ memory: path }} host={{ billing }} />)
  return { client, user: userEvent.setup() }
}

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('Astra Pro turns the Astra agent on by default', () => {
  it('connects the Astra agent for a Pro member, once per device', async () => {
    expect(demoSeed.entities.find((e) => e.id === 'a-astra')).toMatchObject({ status: 'notConnected' })
    const { client } = mount(withPlan('pro'))
    await waitFor(() => expect(client.getState().agents['a-astra']?.status).toBe('connected'))
    expect(client.getState().agents['a-astra']?.nodeId).toBeTruthy()
    expect(localStorage.getItem(`astra.proAgent:${demoSeed.workspaceId}:p-mark`)).toBe('on')
  })

  it('leaves it alone on the free plan, or with no plan', async () => {
    for (const seed of [withPlan('free'), withPlan(null)]) {
      const { client } = mount(seed)
      await screen.findAllByRole('heading')
      await new Promise((r) => setTimeout(r, 20))
      expect(client.getState().agents['a-astra']?.status).toBe('notConnected')
    }
  })

  it('does not turn it on again on a device where it was already turned on once', async () => {
    localStorage.setItem(`astra.proAgent:${demoSeed.workspaceId}:p-mark`, 'on')
    const { client } = mount(withPlan('pro'))
    await screen.findAllByRole('heading')
    await new Promise((r) => setTimeout(r, 20))
    expect(client.getState().agents['a-astra']?.status).toBe('notConnected')
  })

  it('preselects the Astra agent in a new mission', async () => {
    mount(withPlan('pro'), '/missions/new')
    await screen.findAllByRole('combobox', { name: /^Agent for / })
    await waitFor(() =>
      expect(
        screen
          .getAllByRole('combobox', { name: /^Agent for / })
          .some((c) => (c as HTMLSelectElement).value === 'a-astra'),
      ).toBe(true),
    )
  })
})

describe('Astra Pro in Settings', () => {
  const billing = (over: Partial<HostBilling> = {}): HostBilling => ({
    upgrade: vi.fn(async () => {}),
    manage: vi.fn(async () => {}),
    ...over,
  })

  it('offers the upgrade on the free plan', async () => {
    const b = billing()
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Pro' })
    expect(within(section).getByText('Free')).toBeTruthy()
    expect(within(section).getByText('$30 a month')).toBeTruthy()
    expect(within(section).queryByRole('button', { name: 'Manage billing' })).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Upgrade to Pro' }))
    expect(b.upgrade).toHaveBeenCalledOnce()
  })

  it('shows a Pro member their plan, renewal and Astra agent, and manages billing', async () => {
    const b = billing()
    const { user } = mount(withPlan('pro'), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Pro' })
    expect(within(section).getAllByText('Astra Pro').length).toBeGreaterThan(0)
    expect(within(section).getByText('Renews')).toBeTruthy()
    await waitFor(() => expect(within(section).getByText('Connected')).toBeTruthy())
    expect(within(section).queryByRole('button', { name: 'Upgrade to Pro' })).toBeNull()
    await user.click(within(section).getByRole('button', { name: 'Manage billing' }))
    expect(b.manage).toHaveBeenCalledOnce()
  })

  it('says when a cancelled subscription ends', async () => {
    mount(withPlan('pro', { cancelAtPeriodEnd: true }), '/settings', billing())
    const section = await screen.findByRole('region', { name: 'Astra Pro' })
    expect(within(section).getByText('Ends')).toBeTruthy()
  })

  it('explains a failed upgrade', async () => {
    const b = billing({ upgrade: vi.fn(async () => Promise.reject(new BillingError('notConfigured'))) })
    const { user } = mount(withPlan(null), '/settings', b)
    const section = await screen.findByRole('region', { name: 'Astra Pro' })
    await user.click(within(section).getByRole('button', { name: 'Upgrade to Pro' }))
    expect(await within(section).findByText('Astra Pro is not available on this sync server.')).toBeTruthy()
  })

  it('thanks you on the way back from Stripe', async () => {
    mount(withPlan(null), '/settings', { ...billing(), returned: 'success' })
    const section = await screen.findByRole('region', { name: 'Astra Pro' })
    expect(within(section).getByText(/Astra Pro turns on as soon as Stripe confirms/)).toBeTruthy()
  })

  it('has no billing buttons without a sync server', async () => {
    mount(withPlan(null), '/settings')
    const section = await screen.findByRole('region', { name: 'Astra Pro' })
    expect(within(section).queryByRole('button', { name: 'Upgrade to Pro' })).toBeNull()
  })
})
