import { demoSeed, MemoryTelemetry, MockClient, MockGithub, type Telemetry } from '@astra/client'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'
import { exportPreferences, importPreferences } from '../src/preferences'

const mount = (
  path: string,
  host: HostCapabilities = {},
  platform: 'mac' | 'windows' | 'ios' = 'mac',
  telemetry?: Telemetry,
) =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={host}
      telemetry={telemetry}
    />,
  )

beforeEach(() => localStorage.clear())
afterEach(() => {
  localStorage.clear()
  delete document.documentElement.dataset.theme
})

describe('settings', () => {
  it('shows the account, workspace and this device', async () => {
    mount('/settings', { syncServer: 'https://sync.example.com', appVersion: '9.9.9' })
    expect(await screen.findByRole('heading', { name: 'Your account and this device' })).toBeTruthy()
    const account = screen.getByRole('region', { name: 'Account' })
    expect(within(account).getByText('https://sync.example.com')).toBeTruthy()
    expect(within(account).getByText('SIGNED IN TO SYNC')).toBeTruthy()
    expect(within(account).getByText(demoSeed.workspaceId)).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'About' })).getByText('9.9.9')).toBeTruthy()
  })

  it('is local-only without a sync server, and offers sign-in in the desktop app', async () => {
    mount('/settings', {
      account: { server: '', person: null, auth: vi.fn(), signIn: vi.fn() } as HostCapabilities['account'],
    })
    const account = await screen.findByRole('region', { name: 'Account' })
    expect(within(account).getByText('LOCAL ONLY')).toBeTruthy()
    expect(within(account).getByRole('link', { name: 'Sign in to sync' })).toBeTruthy()
  })

  it('SIGN OUT signs out and forgets the telemetry identity', async () => {
    const signOut = vi.fn()
    const t = new MemoryTelemetry()
    t.identity = 'p-mark'
    mount('/settings', { signOut }, 'mac', t)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Sign out' }))
    expect(signOut).toHaveBeenCalledOnce()
    expect(t.identity).toBeNull()
    expect(t.events.map((e) => e.event)).toContain('signed_out')
  })

  it('signs out of GitHub on this machine', async () => {
    const github = new MockGithub()
    mount('/settings', { github })
    const account = await screen.findByRole('region', { name: 'Account' })
    expect(within(account).getByText(`@${github.login}`)).toBeTruthy()
    await userEvent.setup().click(within(account).getByRole('button', { name: 'Sign out of GitHub' }))
    expect(await within(account).findByText('Not signed in')).toBeTruthy()
  })

  it('switches the theme and keeps it on this device', async () => {
    mount('/settings')
    const user = userEvent.setup()
    expect(document.documentElement.dataset.theme).toBe('dark')
    await user.click(await screen.findByRole('radio', { name: 'Light' }))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(localStorage.getItem('astra.theme')).toBe('light')
  })

  it('moves the workbench panes and turns on the browser sandbox', async () => {
    mount('/settings', { terminal: {} as HostCapabilities['terminal'] })
    const user = userEvent.setup()
    const chat = await screen.findByRole('group', { name: 'Chat' })
    await user.click(within(chat).getByRole('radio', { name: 'Right' }))
    await user.click(
      within(screen.getByRole('group', { name: 'Terminal' })).getByRole('radio', { name: 'Right' }),
    )
    await user.click(screen.getByRole('checkbox', { name: 'Open pages in the isolated sandbox' }))
    const layout = JSON.parse(localStorage.getItem('astra.layout') ?? '{}')
    expect(layout.chat.side).toBe('right')
    expect(layout.terminal).toBe('right')
    expect(localStorage.getItem('astra.browser.isolated')).toBe('on')
  })

  it('imports pasted preferences, refuses anything else, and resets', async () => {
    mount('/settings')
    const user = userEvent.setup()
    const box = await screen.findByLabelText('Or paste exported preferences')
    fireEvent.change(box, { target: { value: '{"hello": 1}' } })
    await user.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByText('This is not an Astra preferences file.')).toBeTruthy()

    const file = exportPreferences({
      theme: 'light',
      layout: {
        chat: { open: true, side: 'right' },
        browser: { open: false, side: 'left' },
        terminal: 'right',
      },
      browserIsolated: true,
    })
    fireEvent.change(box, { target: { value: file } })
    await user.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByText('Preferences imported.')).toBeTruthy()
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(
      (screen.getByRole('checkbox', { name: 'Open pages in the isolated sandbox' }) as HTMLInputElement)
        .checked,
    ).toBe(true)

    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(
      (screen.getByRole('checkbox', { name: 'Open pages in the isolated sandbox' }) as HTMLInputElement)
        .checked,
    ).toBe(false)
  })

  it('copies the preferences when the host can', async () => {
    const copy = vi.fn(async (_text: string) => {})
    mount('/settings', { copy })
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Copy preferences' }))
    expect(importPreferences(copy.mock.calls[0]?.[0] ?? '').theme).toBe('dark')
    expect(await screen.findByText('Preferences copied.')).toBeTruthy()
  })
})

describe('usage data', () => {
  it('says so when the build sends none', async () => {
    mount('/settings')
    expect(await screen.findByText('This build of Astra does not send usage data.')).toBeTruthy()
  })

  it('turns usage data off and on', async () => {
    const t = new MemoryTelemetry()
    mount('/settings', {}, 'mac', t)
    const box = await screen.findByRole('checkbox', { name: 'Share usage data to help improve Astra' })
    expect(screen.getByText('Sharing')).toBeTruthy()
    await userEvent.setup().click(box)
    expect(t.enabled()).toBe(false)
    expect(await screen.findByText('Off')).toBeTruthy()
  })

  it('reports screens by route template, never by id', async () => {
    const t = new MemoryTelemetry()
    const missionId = Object.keys(new MockClient({ seed: demoSeed }).getState().missions)[0] as string
    mount(`/missions/${missionId}`, {}, 'mac', t)
    await waitFor(() => expect(t.events.some((e) => e.event === '$screen')).toBe(true))
    const screens = t.events.filter((e) => e.event === '$screen').map((e) => e.props.route)
    expect(screens).toContain('/missions/$missionId')
    expect(JSON.stringify(t.events)).not.toContain(missionId)
  })

  it('reports a new mission with its mode only', async () => {
    const t = new MemoryTelemetry()
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/missions/new' }} telemetry={t} />)
    const user = userEvent.setup()
    const goal = await screen.findByRole('textbox', { name: /goal/i })
    await user.type(goal, 'Add a secret billing page')
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await waitFor(() => expect(t.events.some((e) => e.event === 'mission_created')).toBe(true))
    expect(JSON.stringify(t.events)).not.toContain('secret')
  })
})

describe('getting to settings', () => {
  it('opens from the app menu on Windows', async () => {
    mount('/', {}, 'windows')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /astra/i }))
    await user.click(screen.getByRole('menuitem', { name: 'Settings' }))
    expect(await screen.findByRole('heading', { name: 'Your account and this device' })).toBeTruthy()
  })

  it('opens with ⌘, on macOS', async () => {
    mount('/board')
    await screen.findByRole('navigation', { name: 'Views' })
    fireEvent.keyDown(window, { key: ',', metaKey: true })
    expect(await screen.findByRole('heading', { name: 'Your account and this device' })).toBeTruthy()
  })

  it('has a phone form, opened from your avatar', async () => {
    mount('/', { signOut: vi.fn() }, 'ios')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('link', { name: 'Settings' }))
    expect(await screen.findByText('Settings', { selector: 'span' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Account' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Configuration' })).toBeNull()
  })
})
