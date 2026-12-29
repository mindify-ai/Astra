import {
  BillingError,
  demoComputers,
  demoSeed,
  formatPairingKey,
  MockClient,
  MockRemoteAccess,
  RemoteAccessError,
  type RemoteComputer,
} from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const mount = (path: string, host: HostCapabilities, platform: 'mac' | 'ios' | 'android' | 'web' = 'mac') =>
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
  it('turns on, shows a pairing key and lists paired devices', async () => {
    const ra = new MockRemoteAccess()
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: ra, copy: vi.fn(async () => {}) })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    expect(within(section).getByText('Off')).toBeTruthy()
    expect(within(section).getByText('n-iphone')).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: 'Turn on remote access' }))
    expect(await within(section).findByText('On · 0 devices connected')).toBeTruthy()
    expect(ra.calls).toContain('enable MacBook Pro')

    await user.click(within(section).getByRole('button', { name: 'Pair a device' }))
    expect(await within(section).findByText('K7QM-2XRD · 9F3A 81C2 77E0 4B1D 9F3A')).toBeTruthy()
    expect(within(section).getByText(/It works once, for 10:00 more/)).toBeTruthy()

    await user.click(within(section).getByRole('button', { name: 'Forget' }))
    await waitFor(() => expect(within(section).queryByText('n-iphone')).toBeNull())

    await user.click(within(section).getByRole('button', { name: 'Turn off' }))
    expect(await within(section).findByText('Off')).toBeTruthy()
  })

  it('asks for Astra Member when the account is free', async () => {
    const openUrl = vi.fn()
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: new MockRemoteAccess({ pro: false }), openUrl })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    await user.click(within(section).getByRole('button', { name: 'Turn on remote access' }))
    expect(await within(section).findByText('Needs Astra Member')).toBeTruthy()
    await user.click(within(section).getByRole('button', { name: 'Become a member · $10 a month' }))
    expect(openUrl).toHaveBeenCalledWith('https://sync.astra.dev/v1/billing/begin?action=upgrade')
  })

  it('goes straight to Stripe’s payment page with the app’s own billing, and says where it opened', async () => {
    const upgrade = vi.fn(async () => {})
    const openUrl = vi.fn()
    const user = userEvent.setup()
    mount('/settings', {
      remoteAccess: new MockRemoteAccess({ pro: false }),
      openUrl,
      billing: { upgrade, manage: vi.fn(async () => {}), elsewhere: true },
    })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    await user.click(within(section).getByRole('button', { name: 'Turn on remote access' }))
    await user.click(await within(section).findByRole('button', { name: 'Become a member · $10 a month' }))
    expect(upgrade).toHaveBeenCalledOnce()
    // Not the detour through the web app.
    expect(openUrl).not.toHaveBeenCalled()
    expect(await within(section).findByText(/checkout page is open in your browser/)).toBeTruthy()
  })

  it('says why when Stripe’s page could not be opened', async () => {
    const upgrade = vi.fn(async () => {
      throw new BillingError('notOpened')
    })
    const user = userEvent.setup()
    mount('/settings', {
      remoteAccess: new MockRemoteAccess({ pro: false }),
      billing: { upgrade, manage: vi.fn(async () => {}), elsewhere: true },
    })
    const section = await screen.findByRole('region', { name: 'Remote access' })
    await user.click(within(section).getByRole('button', { name: 'Turn on remote access' }))
    const button = await within(section).findByRole('button', { name: 'Become a member · $10 a month' })
    await user.click(button)
    expect(await within(section).findByText(/could not open your browser/i)).toBeTruthy()
    // It can be tried again.
    expect(within(section).getByRole('button', { name: 'Become a member · $10 a month' })).toHaveProperty(
      'disabled',
      false,
    )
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
    mount('/settings#computers', { remoteAccess: ra }, 'ios')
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

  it('asks for Astra Member, and shows which computer the phone is on', async () => {
    const { unmount } = mount(
      '/settings#computers',
      { remoteAccess: new MockRemoteAccess({ pro: false }) },
      'android',
    )
    const section = await screen.findByRole('region', { name: 'Your computers' })
    expect(await within(section).findByText(/Remote access is part of Astra Member/)).toBeTruthy()
    unmount()

    const ra = new MockRemoteAccess({ viewing: { nodeId: 'n-macbook', name: 'MacBook Pro' } })
    const user = userEvent.setup()
    mount('/', { remoteAccess: ra }, 'ios')
    expect(await screen.findByText('ON MacBook Pro')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Open sidebar' }))
    await user.click(screen.getByRole('link', { name: /Settings/ }))
    await user.click(await screen.findByRole('link', { name: /Your computers/ }))
    const viewing = await screen.findByRole('region', { name: 'Your computers' })
    await user.click(within(viewing).getByRole('button', { name: 'Back to this phone' }))
    expect(ra.calls).toContain('disconnect')
  })
})

describe('remote access in the web app', () => {
  it('opens your computers from Settings, and offers none itself', async () => {
    const ra = new MockRemoteAccess({ viewerOnly: true })
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: ra }, 'web')
    const section = await screen.findByRole('region', { name: 'Your computers' })
    expect(screen.queryByRole('region', { name: 'Remote access' })).toBeNull()
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getByRole('link', { name: 'Your computers' })).toBeTruthy()
    expect(within(nav).queryByRole('link', { name: 'Remote access' })).toBeNull()
    expect(within(section).getByText(/encrypted between this browser and the computer/)).toBeTruthy()

    expect(await within(section).findByText('MacBook Pro')).toBeTruthy()
    await user.click(within(section).getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(ra.calls).toContain('connect n-macbook'))

    await user.click(within(section).getByRole('button', { name: 'Pair' }))
    await user.type(
      within(section).getByLabelText(
        /Pairing key from Studio desktop \(Settings, Remote access, Pair a device\)/,
      ),
      formatPairingKey('K7QM2XRD', '4c1e09ab'.repeat(8)),
    )
    await user.click(within(section).getByRole('button', { name: 'Pair and open' }))
    await waitFor(() => expect(ra.calls).toContain('connect n-studio with key'))
  })

  it('says which computer the browser is showing, and goes back', async () => {
    const ra = new MockRemoteAccess({
      viewerOnly: true,
      viewing: { nodeId: 'n-macbook', name: 'MacBook Pro' },
    })
    const user = userEvent.setup()
    mount('/board', { remoteAccess: ra }, 'web')
    await user.click(await screen.findByRole('link', { name: 'ON MacBook Pro' }))
    const section = await screen.findByRole('region', { name: 'Your computers' })
    expect(within(section).getByText('Remote access, encrypted end to end')).toBeTruthy()
    await user.click(within(section).getByRole('button', { name: 'Back to this browser' }))
    expect(ra.calls).toContain('disconnect')
  })

  it('asks for a new key when the computer forgot this browser', async () => {
    /** The laptop no longer accepts this browser; the host stops calling it paired. */
    class Forgotten extends MockRemoteAccess {
      private refused = false
      override async computers(): Promise<RemoteComputer[]> {
        const list = await super.computers()
        return list.map((c) => (c.nodeId === 'n-macbook' && this.refused ? { ...c, paired: false } : c))
      }
      override async connect(): Promise<void> {
        this.refused = true
        throw new RemoteAccessError('keyRefused')
      }
    }
    const signOut = vi.fn()
    const user = userEvent.setup()
    mount(
      '/settings',
      { remoteAccess: new Forgotten({ viewerOnly: true, computers: demoComputers.slice(0, 1) }), signOut },
      'web',
    )
    const section = await screen.findByRole('region', { name: 'Your computers' })
    await user.click(await within(section).findByRole('button', { name: 'Open' }))
    expect(await within(section).findByText(/did not accept that key/)).toBeTruthy()
    expect(await within(section).findByText('Not paired')).toBeTruthy()
    expect(within(section).getByLabelText(/Pairing key from MacBook Pro/)).toBeTruthy()
  })

  it('goes back to sign-in when the session has ended', async () => {
    class Ended extends MockRemoteAccess {
      override async computers(): Promise<RemoteComputer[]> {
        throw new RemoteAccessError('unauthorized')
      }
    }
    const signOut = vi.fn()
    const user = userEvent.setup()
    mount('/settings', { remoteAccess: new Ended({ viewerOnly: true }), signOut }, 'web')
    const section = await screen.findByRole('region', { name: 'Your computers' })
    await user.click(await within(section).findByRole('button', { name: 'Sign in again' }))
    expect(signOut).toHaveBeenCalled()
  })
})
