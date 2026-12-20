import {
  type Connectivity,
  demoSeed,
  MemoryTelemetry,
  MockClient,
  type Plan,
  type SeedFile,
} from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const HOUR = 3_600_000

/** The demo workspace, with its person on the no-card trial that ends `ms` from now (or ended, when negative). */
function trialSeed(ms: number, over: Partial<Plan> = {}): SeedFile {
  const ends = new Date(Date.now() + ms).toISOString()
  const plan: Plan = {
    kind: 'plan',
    id: demoSeed.me,
    personId: demoSeed.me,
    tier: 'pro',
    renewsAt: ends,
    cancelAtPeriodEnd: true,
    level: 'sync',
    trialEndsAt: ends,
    ...over,
  }
  return { ...demoSeed, entities: [...demoSeed.entities.filter((e) => e.kind !== 'plan'), plan] }
}

/** A client whose sync server answers as the test says. */
class RelayClient extends MockClient {
  constructor(seed: SeedFile, relay: Connectivity['relay']) {
    super({ seed, latency: 0 })
    this.setConnectivity({ online: true, relay })
  }
}

function mount(
  seed: SeedFile,
  opts: {
    host?: HostCapabilities
    relay?: Connectivity['relay']
    path?: string
    platform?: 'mac' | 'ios'
    telemetry?: MemoryTelemetry
  } = {},
) {
  const client = new RelayClient(seed, opts.relay ?? 'connected')
  const telemetry = opts.telemetry ?? new MemoryTelemetry()
  const view = render(
    <AstraApp
      client={client}
      platform={opts.platform ?? 'mac'}
      history={{ memory: opts.path ?? '/' }}
      host={opts.host}
      telemetry={telemetry}
    />,
  )
  return { ...view, client, telemetry, user: userEvent.setup() }
}

const strip = async () => (await screen.findByText(/^Trial ends /)).closest('[role="status"]') as HTMLElement
const named = (t: MemoryTelemetry, event: string) => t.events.filter((e) => e.event === event)

afterEach(() => localStorage.clear())

describe('the trial is ending: set up billing', () => {
  it('says nothing early in the trial', async () => {
    mount(trialSeed(6 * 24 * HOUR))
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(screen.queryByText(/^Trial ends /)).toBeNull()
  })

  it('reminds from three days out, and goes straight to checkout for the plan the trial is of', async () => {
    const upgrade = vi.fn(async () => {})
    const { telemetry, user } = mount(trialSeed(66 * HOUR), {
      host: { billing: { upgrade, manage: vi.fn(async () => {}), elsewhere: true } },
    })
    const bar = await strip()
    expect(within(bar).getByText('Trial ends in 3 days')).toBeTruthy()
    // Subscribing now keeps the days left: the first payment waits for the trial to end.
    expect(
      within(bar).getByText(
        'Set up billing to keep Sync: $10 a month, and nothing is charged until the trial is over. Without it, syncing stops then and your work stays on this device.',
      ),
    ).toBeTruthy()
    expect(named(telemetry, 'trial_reminder_shown')).toEqual([
      { event: 'trial_reminder_shown', props: { stage: 'soon', days_left: 3 } },
    ])

    await user.click(within(bar).getByRole('button', { name: 'Set up billing →' }))
    expect(upgrade).toHaveBeenCalledWith('sync')
    expect(named(telemetry, 'billing_opened')).toEqual([
      {
        event: 'billing_opened',
        props: { action: 'upgrade', from: 'trialReminder', level: 'sync', days_left: 3 },
      },
    ])
    // Stripe's page is in the browser: the app says where to look, and offers it again.
    expect(await within(bar).findByText(/Stripe’s checkout page is open in your browser/)).toBeTruthy()
    expect(within(bar).getByRole('button', { name: 'Open it again →' })).toBeTruthy()
    expect(within(bar).queryByRole('button', { name: 'Later' })).toBeNull()
  })

  it('says the membership starts that day when the end is too near for Stripe to hold the first payment', async () => {
    mount(trialSeed(30 * HOUR))
    const bar = await strip()
    expect(within(bar).getByText('Trial ends in 2 days')).toBeTruthy()
    expect(within(bar).getByText(/\$10 a month, from the day you subscribe/)).toBeTruthy()
    expect(within(bar).queryByText(/nothing is charged/)).toBeNull()
  })

  it('without a way to open Stripe from here, points at the membership in Settings', async () => {
    mount(trialSeed(66 * HOUR))
    const link = within(await strip()).getByRole('link', { name: 'Set up billing →' })
    expect(link.getAttribute('href')).toMatch(/\/settings#membership$/)
  })

  it('LATER puts it away on this device, until the last day', async () => {
    const ends = new Date(Date.now() + 66 * HOUR).toISOString()
    const sameTrial = () => trialSeed(0, { trialEndsAt: ends, renewsAt: ends })
    const seen = new MemoryTelemetry()
    const first = mount(sameTrial(), { telemetry: seen })
    await first.user.click(within(await strip()).getByRole('button', { name: 'Later' }))
    expect(screen.queryByText(/^Trial ends /)).toBeNull()
    expect(named(seen, 'trial_reminder_dismissed')).toEqual([
      { event: 'trial_reminder_dismissed', props: { stage: 'soon' } },
    ])
    first.unmount()

    // Opened again: still put away, and not counted as shown a second time.
    const again = mount(sameTrial(), { telemetry: seen })
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(screen.queryByText(/^Trial ends /)).toBeNull()
    expect(named(seen, 'trial_reminder_shown')).toHaveLength(1)
    again.unmount()
  })

  it('comes back once on the last day, after being put away', async () => {
    // The trial in its last hours, put away when it had three days left: a new stage, so it is said again.
    const last = new Date(Date.now() + 5 * HOUR).toISOString()
    localStorage.setItem('astra.trialReminder.hidden', `${last}:soon`)
    mount(trialSeed(0, { trialEndsAt: last, renewsAt: last }))
    const bar = await strip()
    expect(within(bar).getByText(/^Trial ends (today|tomorrow)$/)).toBeTruthy()
  })

  it('shows on phones too', async () => {
    mount(trialSeed(66 * HOUR), { platform: 'ios' })
    expect(within(await strip()).getByText('Trial ends in 3 days')).toBeTruthy()
  })

  it('goes away once a plan is paid for', async () => {
    // Subscribed during the trial: the trial date stays, but the plan renews.
    mount(trialSeed(66 * HOUR, { cancelAtPeriodEnd: false, renewsAt: '2027-02-01T00:00:00Z' }))
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(screen.queryByText(/^Trial ends /)).toBeNull()
  })
})

describe('the trial has ended', () => {
  const ended = (ago: number) => {
    const at = new Date(Date.now() - ago).toISOString()
    return trialSeed(0, {
      tier: 'free',
      level: null,
      renewsAt: null,
      cancelAtPeriodEnd: false,
      trialEndsAt: at,
    })
  }

  it('says so where sync is paused, and offers a plan rather than another trial', async () => {
    const upgrade = vi.fn(async () => {})
    const { user } = mount(ended(2 * 24 * HOUR), {
      relay: 'proRequired',
      host: { billing: { upgrade, manage: vi.fn(async () => {}) } },
    })
    const bar = (await screen.findByText('Sync paused')).closest('[role="status"]') as HTMLElement
    expect(
      within(bar).getByText(
        'Your free trial has ended, and your work stays on this device. Choose a plan to sync it across your devices and teammates again, from $10 a month.',
      ),
    ).toBeTruthy()
    expect(within(bar).queryByText(/7 days free/)).toBeNull()
    await user.click(within(bar).getByRole('button', { name: 'Choose a plan →' }))
    expect(upgrade).toHaveBeenCalledOnce()
  })

  it('long after, it is a plan that ended, not the trial', async () => {
    mount(ended(90 * 24 * HOUR), { relay: 'proRequired' })
    const bar = (await screen.findByText('Sync paused')).closest('[role="status"]') as HTMLElement
    expect(within(bar).getByText(/^Your work stays on this device\. Choose a plan/)).toBeTruthy()
    expect(within(bar).queryByText(/free trial has ended/)).toBeNull()
  })
})
