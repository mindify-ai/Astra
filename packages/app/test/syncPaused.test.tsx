import { BillingError, type Connectivity, demoSeed, MockClient } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

/** A client whose sync server answers as the test says. */
class RelayClient extends MockClient {
  constructor(relay: Connectivity['relay']) {
    super({ seed: demoSeed, latency: 0 })
    this.setConnectivity({ online: true, relay })
  }
}

const mount = (
  relay: Connectivity['relay'],
  path: string,
  platform: 'mac' | 'ios' = 'mac',
  host: HostCapabilities = {},
) =>
  render(
    <AstraApp client={new RelayClient(relay)} platform={platform} history={{ memory: path }} host={host} />,
  )

describe('sync is part of Astra Member', () => {
  it('says sync is paused and points at the membership, on every screen', async () => {
    mount('proRequired', '/')
    const strip = (await screen.findByText('SYNC PAUSED', { exact: false })).closest('[role="status"]')
    expect(strip).toBeTruthy()
    expect(
      within(strip as HTMLElement).getByText(/part of Astra Member \(7 days free, then \$10 a month\)/),
    ).toBeTruthy()
    const link = within(strip as HTMLElement).getByRole('link', { name: 'Become a member →' })
    expect(link.getAttribute('href')).toMatch(/\/settings#membership$/)
    // Not mistaken for being offline.
    expect(screen.queryByText('OFFLINE')).toBeNull()
  })

  it('shows it on phones too, and in Settings beside the sync status', async () => {
    const { unmount } = mount('proRequired', '/settings#account', 'ios')
    expect((await screen.findAllByText('SYNC PAUSED', { exact: false })).length).toBeGreaterThan(0)
    expect(screen.getByText('Paused: Astra Member needed', { exact: false })).toBeTruthy()
    unmount()

    mount('proRequired', '/settings#membership', 'ios')
    await screen.findByRole('region', { name: 'Astra Member' })
    expect(screen.getByText(/Sync: your workspace on the sync server/)).toBeTruthy()
  })

  it('stays out of the way while syncing, reconnecting or local-only', async () => {
    for (const relay of ['connected', 'disconnected', 'disabled'] as const) {
      const { unmount } = mount(relay, '/settings')
      await screen.findByRole('region', { name: 'Account' })
      expect(screen.queryByText('SYNC PAUSED', { exact: false })).toBeNull()
      unmount()
    }
  })

  it('BECOME A MEMBER goes straight to the Stripe payment page', async () => {
    const upgrade = vi.fn(async () => {})
    mount('proRequired', '/', 'mac', { billing: { upgrade, manage: vi.fn(async () => {}) } })
    const strip = (await screen.findByText('SYNC PAUSED', { exact: false })).closest(
      '[role="status"]',
    ) as HTMLElement
    // A button that opens Stripe, not a link to Settings.
    expect(within(strip).queryByRole('link', { name: 'Become a member →' })).toBeNull()
    await userEvent.setup().click(within(strip).getByRole('button', { name: 'Become a member →' }))
    expect(upgrade).toHaveBeenCalledOnce()
  })

  it('says why when Stripe cannot be opened', async () => {
    const upgrade = vi.fn(async () => {
      throw new BillingError('network')
    })
    mount('proRequired', '/', 'mac', { billing: { upgrade, manage: vi.fn(async () => {}) } })
    const strip = (await screen.findByText('SYNC PAUSED', { exact: false })).closest(
      '[role="status"]',
    ) as HTMLElement
    await userEvent.setup().click(within(strip).getByRole('button', { name: 'Become a member →' }))
    expect(await within(strip).findByText(/could not reach|connection|try again/i)).toBeTruthy()
    expect(within(strip).getByRole('button', { name: 'Become a member →' })).toHaveProperty('disabled', false)
  })

  it('says Stripe is open in the browser when the app stays on screen (desktop and phones)', async () => {
    const upgrade = vi.fn(async () => {})
    mount('proRequired', '/', 'mac', {
      billing: { upgrade, manage: vi.fn(async () => {}), elsewhere: true },
    })
    const strip = (await screen.findByText('SYNC PAUSED', { exact: false })).closest(
      '[role="status"]',
    ) as HTMLElement
    const user = userEvent.setup()
    await user.click(within(strip).getByRole('button', { name: 'Become a member →' }))
    expect(await within(strip).findByText(/checkout page is open in your browser/)).toBeTruthy()
    // The page can be opened again, in case its tab was closed.
    await user.click(within(strip).getByRole('button', { name: 'Open it again →' }))
    expect(upgrade).toHaveBeenCalledTimes(2)
  })

  it('back from paying: says sync is turning on, and offers nothing more to pay', async () => {
    mount('proRequired', '/', 'mac', {
      billing: { upgrade: vi.fn(async () => {}), manage: vi.fn(async () => {}), returned: 'success' },
    })
    expect(await screen.findByText('TURNING SYNC ON', { exact: false })).toBeTruthy()
    expect(screen.getByText(/as soon as Stripe confirms your membership/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Become a member →' })).toBeNull()
  })
})
