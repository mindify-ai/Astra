import { demoSeed, formatPairingKey, MockClient, MockRemoteAccess } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const mount = (path: string, host: HostCapabilities, platform: 'mac' | 'ios' | 'android' = 'mac') =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={host}
    />,
  )

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('remote access on a computer', () => {
  it('turns on, shows a pairing key and lists paired phones', async () => {
    const ra = new MockRemoteAccess()
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: ra, copy: vi.fn(async () => {}) })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    expect(within(section).getByText('Off')).toBeTruthy()
    expect(within(section).getByText('n-iphone')).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: 'Turn on remote access' }))
    expect(await within(section).findByText('On · 0 phones connected')).toBeTruthy()
    expect(ra.calls).toContain('enable MacBook Pro')

    await user.click(within(section).getByRole('button', { name: 'Pair a phone' }))
    expect(await within(section).findByText('K7QM-2XRD · 9F3A 81C2 77E0 4B1D 9F3A')).toBeTruthy()
    expect(within(section).getByText(/It works once, for 10:00 more/)).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: 'Forget' }))
    await waitFor(() => expect(within(section).queryByText('n-iphone')).toBeNull())

    await user.click(within(section).getByRole('button', { name: 'Turn off' }))
    expect(await within(section).findByText('Off')).toBeTruthy()
  })

  it('asks for Astra Pro when the account is free', async () => {
    const openUrl = vi.fn()
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: new MockRemoteAccess({ pro: false }), openUrl })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    await user.click(within(section).getByRole('button', { name: 'Turn on remote access' }))
    expect(await within(section).findByText('Needs Astra Pro')).toBeTruthy()
    await user.click(within(section).getByRole('button', { name: 'Upgrade to Pro' }))
    expect(openUrl).toHaveBeenCalledWith('https://sync.astra.dev/v1/billing/begin?action=upgrade')
  })

  it('offers sign-in without an account, and hides itself without the capability', async () => {
    const { unmount } = mount('/settings', { remoteAccess: new MockRemoteAccess({ signedIn: false }) })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    expect(within(section).getByRole('link', { name: 'Sign in to turn on' })).toBeTruthy()
    unmount()
    mount('/settings', {})
    await screen.findByRole('region', { name: 'Account' })
    expect(screen.queryByRole('region', { name: 'Remote access' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Remote access' })).toBeNull()
  })
})

describe('remote access on a phone', () => {
  it('opens a paired computer, and pairs another with its key', async () => {
    const ra = new MockRemoteAccess()
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: ra }, 'ios')
    const section = await screen.findByRole('region', { name: 'Your computers' })
    expect(await within(section).findByText('MacBook Pro')).toBeTruthy()
    expect(within(section).getByText('Paired')).toBeTruthy()
    expect(within(section).getByText('Not paired')).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(ra.calls).toContain('connect n-macbook'))

    await user.click(within(section).getByRole('button', { name: 'Pair' }))
    const input = within(section).getByLabelText(/Pairing key from Studio desktop/)
    // A key for another computer is caught before the app reopens.
    await user.type(input, formatPairingKey('K7QM2XRD', 'ab'.repeat(32)))
    await user.click(within(section).getByRole('button', { name: 'Pair and open' }))
    expect(await within(section).findByText(/belongs to another computer/)).toBeTruthy()

    await user.clear(input)
    await user.type(input, formatPairingKey('K7QM2XRD', '4c1e09ab'.repeat(8)))
    await user.click(within(section).getByRole('button', { name: 'Pair and open' }))
    await waitFor(() => expect(ra.calls).toContain('connect n-studio with key'))
  })

  it('asks for Astra Pro, and shows which computer the phone is on', async () => {
    const { unmount } = mount('/settings', { remoteAccess: new MockRemoteAccess({ pro: false }) }, 'android')
    const section = await screen.findByRole('region', { name: 'Your computers' })
    expect(await within(section).findByText(/Remote access is part of Astra Pro/)).toBeTruthy()
    unmount()

    const ra = new MockRemoteAccess({ viewing: { nodeId: 'n-macbook', name: 'MacBook Pro' } })
    const user = userEvent.setup()
    mount('/', { remoteAccess: ra }, 'ios')
    expect(await screen.findByText('ON MacBook Pro')).toBeTruthy()
    await user.click(screen.getByRole('link', { name: /Settings/ }))
    const viewing = await screen.findByRole('region', { name: 'Your computers' })
    await user.click(within(viewing).getByRole('button', { name: 'Back to this phone' }))
    expect(ra.calls).toContain('disconnect')
  })
})
