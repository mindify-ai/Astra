import { type Connectivity, demoSeed, MockClient } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

/** A client whose sync server answers as the test says. */
class RelayClient extends MockClient {
  constructor(relay: Connectivity['relay']) {
    super({ seed: demoSeed, latency: 0 })
    this.setConnectivity({ online: true, relay })
  }
}

const mount = (relay: Connectivity['relay'], path: string, platform: 'mac' | 'ios' = 'mac') =>
  render(<AstraApp client={new RelayClient(relay)} platform={platform} history={{ memory: path }} />)

describe('sync is part of Astra Member', () => {
  it('says sync is paused and points at the membership, on every screen', async () => {
    mount('proRequired', '/')
    const strip = (await screen.findByText('SYNC PAUSED', { exact: false })).closest('[role="status"]')
    expect(strip).toBeTruthy()
    expect(within(strip as HTMLElement).getByText(/part of Astra Member \(\$10 a month\)/)).toBeTruthy()
    const link = within(strip as HTMLElement).getByRole('link', { name: 'Become a member →' })
    expect(link.getAttribute('href')).toMatch(/\/settings#membership$/)
    // Not mistaken for being offline.
    expect(screen.queryByText('OFFLINE')).toBeNull()
  })

  it('shows it on phones too, and in Settings beside the sync status', async () => {
    mount('proRequired', '/settings', 'ios')
    expect((await screen.findAllByText('SYNC PAUSED', { exact: false })).length).toBeGreaterThan(0)
    expect(screen.getByText('Paused: Astra Member needed', { exact: false })).toBeTruthy()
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
})
