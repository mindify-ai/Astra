import { type AppUpdate, demoSeed, MemoryTelemetry, MockClient, MockUpdates } from '@astra/client'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const RELEASE: AppUpdate = {
  version: '0.7.0',
  currentVersion: '0.6.0',
  notes: '- A brand-new screen',
  date: '2026-12-21T00:00:00Z',
}

function mount(host: HostCapabilities, path = '/', platform: 'mac' | 'ios' = 'mac') {
  const telemetry = new MemoryTelemetry()
  const view = render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={{ appVersion: '0.6.0', ...host }}
      telemetry={telemetry}
    />,
  )
  return { ...view, telemetry, user: userEvent.setup({ advanceTimers: vi.advanceTimersByTime }) }
}

/** Lets the first automatic check run (5 s after the app opens) and its answer arrive. */
async function firstCheck() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
}

const banner = async () => (await screen.findByText('Update ready')).closest('[role="status"]') as HTMLElement
const named = (t: MemoryTelemetry, event: string) => t.events.filter((e) => e.event === event)

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
})

describe('a newer Astra: update from inside the app', () => {
  it('says nothing while this is the newest version', async () => {
    const updates = new MockUpdates(null)
    mount({ updates })
    await screen.findByRole('textbox', { name: 'Goal' })
    await firstCheck()
    expect(updates.checks).toBe(1)
    expect(screen.queryByText('Update ready')).toBeNull()
  })

  it('offers the new version under the header, with its notes, and installs it in place', async () => {
    const updates = new MockUpdates(RELEASE)
    const install = vi.spyOn(updates, 'install')
    const { telemetry, user } = mount({ updates })
    await firstCheck()
    const strip = await banner()
    expect(
      within(strip).getByText(/Astra 0\.7\.0 is ready, with the newest screens and features/),
    ).toBeTruthy()
    expect(named(telemetry, 'update_available')[0]?.props).toMatchObject({
      kind: 'install',
      version: '0.7.0',
      from_version: '0.6.0',
    })

    await user.click(within(strip).getByRole('button', { name: 'What’s new' }))
    expect(within(strip).getByText('A brand-new screen')).toBeTruthy()

    await user.click(within(strip).getByRole('button', { name: 'Update now →' }))
    expect(install).toHaveBeenCalledOnce()
    expect(await within(strip).findByText('Restarting…')).toBeTruthy()
    // Nothing to press while it installs.
    expect(within(strip).queryByRole('button', { name: 'Later' })).toBeNull()
    expect(named(telemetry, 'update_started')[0]?.props).toMatchObject({ version: '0.7.0', from: 'banner' })
  })

  it('LATER puts it away until the next version', async () => {
    const updates = new MockUpdates(RELEASE)
    const { user, unmount, telemetry } = mount({ updates })
    await firstCheck()
    await user.click(within(await banner()).getByRole('button', { name: 'Later' }))
    expect(screen.queryByText('Update ready')).toBeNull()
    expect(named(telemetry, 'update_dismissed')).toHaveLength(1)
    unmount()

    // The same version stays away when the app opens again…
    mount({ updates: new MockUpdates(RELEASE) }).unmount()
    await firstCheck()
    expect(screen.queryByText('Update ready')).toBeNull()

    // …a newer one is offered again.
    mount({ updates: new MockUpdates({ ...RELEASE, version: '0.7.1' }) })
    await firstCheck()
    expect(within(await banner()).getByText(/Astra 0\.7\.1 is ready/)).toBeTruthy()
  })

  it('says why an install failed, and tries again', async () => {
    const updates = new MockUpdates(RELEASE, { failInstall: 'signature' })
    const { user, telemetry } = mount({ updates })
    await firstCheck()
    await user.click(within(await banner()).getByRole('button', { name: 'Update now →' }))
    const strip = (await screen.findByText('Update failed')).closest('[role="status"]') as HTMLElement
    expect(within(strip).getByText(/wasn’t signed by Astra/)).toBeTruthy()
    expect(named(telemetry, 'update_failed')[0]?.props).toMatchObject({ code: 'signature' })
    updates.failInstall = null
    await user.click(within(strip).getByRole('button', { name: 'Try again →' }))
    expect(await screen.findByText('Restarting…')).toBeTruthy()
  })

  it('reloads the web app onto a new deploy', async () => {
    const updates = new MockUpdates({ ...RELEASE, version: '0.6.0' }, { kind: 'reload' })
    mount({ updates })
    await firstCheck()
    const strip = await banner()
    expect(within(strip).getByText(/A new version of Astra is ready/)).toBeTruthy()
    expect(within(strip).getByRole('button', { name: 'Reload →' })).toBeTruthy()
  })

  it('shows on the phone layout too', async () => {
    mount({ updates: new MockUpdates(RELEASE) }, '/', 'ios')
    await firstCheck()
    expect(await banner()).toBeTruthy()
  })
})

describe('Settings › About › Updates', () => {
  it('checks when asked, and says when this is the newest version', async () => {
    const updates = new MockUpdates(null)
    const { user } = mount({ updates }, '/settings')
    const check = await screen.findByRole('button', { name: 'Check for updates' })
    await user.click(check)
    expect(await screen.findByText(/Up to date, checked just now/)).toBeTruthy()
  })

  it('offers the version a check finds, even after LATER', async () => {
    const updates = new MockUpdates(null)
    const install = vi.spyOn(updates, 'install')
    const { user } = mount({ updates }, '/settings')
    updates.next = RELEASE
    await user.click(await screen.findByRole('button', { name: 'Check for updates' }))
    await user.click(within(await banner()).getByRole('button', { name: 'Later' }))
    expect(await screen.findByText('Astra 0.7.0 is ready')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Update now →' }))
    expect(install).toHaveBeenCalledOnce()
  })

  it('says why a check failed when it was asked for', async () => {
    const updates = new MockUpdates(null, { failCheck: 'network' })
    const { user } = mount({ updates }, '/settings')
    await user.click(await screen.findByRole('button', { name: 'Check for updates' }))
    expect(await screen.findByText(/Couldn’t reach the release server/)).toBeTruthy()
  })

  it('says a build without the update key can’t update itself', async () => {
    mount({ updates: new MockUpdates(null, { failCheck: 'notConfigured' }) }, '/settings')
    await firstCheck()
    expect(await screen.findByText('This build can’t update itself')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
  })

  it('has no Updates row where the app can’t update itself (phones)', async () => {
    mount({}, '/settings')
    await screen.findByText('Version')
    expect(screen.queryByText('Updates')).toBeNull()
  })
})
