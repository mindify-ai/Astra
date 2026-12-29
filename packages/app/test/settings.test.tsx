import { demoSeed, MemoryTelemetry, MockAuth, MockClient, MockGithub, type Telemetry } from '@astra/client'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'
import { defaultPreferences, exportPreferences, importPreferences } from '../src/preferences'
import { defaultSidebar } from '../src/sidebar'
import { defaultTools } from '../src/tools'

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
  delete document.documentElement.dataset.variant
})

describe('settings', () => {
  it('shows the account, workspace and this device', async () => {
    mount('/settings', { syncServer: 'https://sync.example.com', appVersion: '9.9.9' })
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy()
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
    expect(within(account).getByRole('link', { name: 'Sign in to sync' }).getAttribute('href')).toMatch(
      /\/signin$/,
    )
  })

  it('signs in to GitHub on this machine separately from sync', async () => {
    mount('/settings', {
      account: { server: '', person: null, auth: vi.fn(), signIn: vi.fn() } as HostCapabilities['account'],
      github: new MockGithub(null),
    })
    const account = await screen.findByRole('region', { name: 'Account' })
    expect(within(account).getByRole('link', { name: 'Sign in to GitHub' }).getAttribute('href')).toMatch(
      /\/signin\/github$/,
    )
    expect(within(account).getByRole('link', { name: 'Sign in to sync' }).getAttribute('href')).toMatch(
      /\/signin$/,
    )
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

  it('offers three variants of each theme and draws the chosen one', async () => {
    mount('/settings')
    const user = userEvent.setup()
    const dark = await screen.findByRole('group', { name: 'Dark theme' })
    const light = screen.getByRole('group', { name: 'Light theme' })
    expect(within(dark).getAllByRole('radio')).toHaveLength(3)
    expect(within(light).getAllByRole('radio')).toHaveLength(3)
    expect(document.documentElement.dataset.variant).toBe('frontier')
    expect((within(dark).getByRole('radio', { name: 'Frontier' }) as HTMLInputElement).checked).toBe(true)

    await user.click(within(dark).getByRole('radio', { name: 'Graphite' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.variant).toBe('graphite')

    // The light variant applies once the light theme is drawn; the dark choice is kept for later.
    await user.click(within(light).getByRole('radio', { name: 'Paper' }))
    expect(document.documentElement.dataset.variant).toBe('graphite')
    await user.click(screen.getByRole('radio', { name: 'Light' }))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.variant).toBe('paper')
    expect(JSON.parse(localStorage.getItem('astra.themeVariants') ?? '{}')).toEqual({
      dark: 'graphite',
      light: 'paper',
    })
  })

  it('remembers the variants on this device and ignores unknown ones', async () => {
    localStorage.setItem('astra.theme', 'light')
    localStorage.setItem('astra.themeVariants', JSON.stringify({ dark: 'midnight', light: 'neon' }))
    mount('/settings')
    const dark = await screen.findByRole('group', { name: 'Dark theme' })
    expect((within(dark).getByRole('radio', { name: 'Midnight' }) as HTMLInputElement).checked).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.variant).toBe('frontier')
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
      themeVariants: { dark: 'midnight', light: 'mist' },
      layout: {
        chat: { open: true, side: 'right' },
        browser: { open: false, side: 'left' },
        terminal: 'right',
      },
      browserIsolated: true,
      tools: { ...defaultTools, robotics: false },
      claudeCodeOnly: false,
      sidebar: { ...defaultSidebar, sections: { notes: false, missions: true } },
    })
    fireEvent.change(box, { target: { value: file } })
    await user.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByText('Preferences imported.')).toBeTruthy()
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.variant).toBe('mist')
    expect(
      (screen.getByRole('checkbox', { name: 'Open pages in the isolated sandbox' }) as HTMLInputElement)
        .checked,
    ).toBe(true)
    expect((screen.getByRole('checkbox', { name: 'Robotics' }) as HTMLInputElement).checked).toBe(false)
    const claudeOnly = () =>
      (screen.getByRole('checkbox', { name: 'Run every seat on Claude Code' }) as HTMLInputElement).checked
    expect(claudeOnly()).toBe(false)

    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }))
    expect((screen.getByRole('checkbox', { name: 'Robotics' }) as HTMLInputElement).checked).toBe(true)
    // The default follows the connection: the demo workspace has Claude Code connected.
    expect(claudeOnly()).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.variant).toBe('frontier')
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

describe('agents', () => {
  const claudeBox = async () =>
    (await screen.findByRole('checkbox', { name: 'Run every seat on Claude Code' })) as HTMLInputElement

  for (const platform of ['mac', 'ios'] as const) {
    it(`cannot seat everything on Claude Code until it is connected (${platform})`, async () => {
      const seed = {
        ...demoSeed,
        entities: demoSeed.entities.map((e) =>
          e.kind === 'agent' && e.id === 'a-claude-code' ? { ...e, status: 'notConnected' as const } : e,
        ),
      }
      // Even a stored "on" waits for the connection.
      localStorage.setItem('astra.claudeCodeOnly', 'on')
      render(
        <AstraApp
          client={new MockClient({ seed, latency: 0 })}
          platform={platform}
          history={{ memory: '/settings#agents' }}
        />,
      )
      const box = await claudeBox()
      expect(box.checked).toBe(false)
      expect(box.disabled).toBe(true)
      const section = screen.getByRole('region', { name: 'Agents' })
      expect(within(section).getByText(/not connected/i)).toBeTruthy()
      expect(within(section).getByRole('link', { name: 'Connect Claude Code' }).getAttribute('href')).toBe(
        '/setup/agents',
      )
    })

    it(`is on with Claude Code connected, and turns off for this device (${platform})`, async () => {
      mount('/settings#agents', {}, platform)
      const user = userEvent.setup()
      const box = await claudeBox()
      expect(box.checked).toBe(true)
      expect(box.disabled).toBe(false)
      const section = screen.getByRole('region', { name: 'Agents' })
      expect(within(section).queryByRole('link', { name: 'Connect Claude Code' })).toBeNull()

      await user.click(box)
      expect(box.checked).toBe(false)
      expect(within(section).getByText(/^off$/i)).toBeTruthy()
      expect(localStorage.getItem('astra.claudeCodeOnly')).toBe('off')
      await user.click(box)
      expect(box.checked).toBe(true)
      expect(localStorage.getItem('astra.claudeCodeOnly')).toBe('on')
    })
  }
})

describe('features', () => {
  it('lists every tool with a switch and an OPEN link, and the core screens as always on', async () => {
    mount('/settings', { terminal: {} as HostCapabilities['terminal'] })
    const section = await screen.findByRole('region', { name: 'Features' })
    for (const name of ['Board', 'Git', 'Code editor', 'Mini browser', 'Terminal', 'Robotics', 'GPU compute'])
      expect((within(section).getByRole('checkbox', { name }) as HTMLInputElement).checked).toBe(true)
    expect(within(section).getAllByText('Always on')).toHaveLength(3)
    expect(within(section).getByRole('link', { name: 'Open Connect agents' })).toBeTruthy()
    expect(within(section).getByRole('link', { name: 'Open Thermal design' })).toBeTruthy()
    // Remote hosts needs SSH, which this host lacks.
    expect(within(section).queryByRole('checkbox', { name: 'Remote hosts' })).toBeNull()
  })

  it('turning a tool off hides it from the sidebar and the palette, and keeps the choice', async () => {
    mount('/settings', {}, 'windows')
    const user = userEvent.setup()
    const section = await screen.findByRole('region', { name: 'Features' })
    await user.click(within(section).getByRole('checkbox', { name: 'Thermal design' }))
    await user.click(within(section).getByRole('checkbox', { name: 'Board' }))
    expect(within(section).queryByRole('link', { name: 'Open Thermal design' })).toBeNull()
    expect(JSON.parse(localStorage.getItem('astra.tools') ?? '{}')).toMatchObject({
      thermal: false,
      board: false,
      git: true,
    })

    const main = screen.getByRole('navigation', { name: 'Main' })
    await user.click(within(main).getByRole('button', { name: 'More tools' }))
    expect(within(main).getByRole('link', { name: 'Robotics' })).toBeTruthy()
    expect(within(main).queryByRole('link', { name: 'Thermal design' })).toBeNull()
    expect(within(main).queryByRole('link', { name: 'Board' })).toBeNull()
    expect(within(main).getByRole('link', { name: 'Git' })).toBeTruthy()

    // The way back is in the account menu.
    await user.click(screen.getByRole('button', { name: /^Account and settings/ }))
    expect(screen.getByRole('menuitem', { name: 'Turn features on or off' })).toBeTruthy()

    await user.keyboard('{Escape}')
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const search = await screen.findByRole('combobox', { name: 'Search missions, screens and actions' })
    await user.type(search, 'thermal')
    expect(screen.queryByRole('option', { name: /Thermal design/ })).toBeNull()
  })

  it('drops Board and Git from the sidebar when they are off', async () => {
    localStorage.setItem('astra.tools', JSON.stringify({ board: false, git: false }))
    mount('/settings')
    const main = await screen.findByRole('navigation', { name: 'Main' })
    expect(within(main).getByRole('link', { name: /^Home/ })).toBeTruthy()
    expect(within(main).queryByRole('link', { name: 'Board' })).toBeNull()
    expect(within(main).queryByRole('link', { name: 'Git' })).toBeNull()
  })

  it('exports the tools with the preferences, and old files keep every tool on', () => {
    const file = exportPreferences({ ...defaultPreferences, tools: { ...defaultTools, gpu: false } })
    expect(importPreferences(file).tools.gpu).toBe(false)
    const old = JSON.stringify({ format: 'astra.preferences', version: 1, theme: 'dark' })
    expect(importPreferences(old).tools).toEqual(defaultTools)
    expect(importPreferences(old).themeVariants).toEqual(defaultPreferences.themeVariants)
  })

  it('has a phone form with the tools phones show', async () => {
    mount('/settings#features', {}, 'ios')
    const section = await screen.findByRole('region', { name: 'Features' })
    expect(within(section).getByRole('checkbox', { name: 'Git' })).toBeTruthy()
    expect(within(section).queryByRole('checkbox', { name: 'Code editor' })).toBeNull()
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

  it('counts a device as active once a day, however often the app is opened', async () => {
    const t = new MemoryTelemetry()
    const first = mount('/', {}, 'mac', t)
    await waitFor(() => expect(t.events.some((e) => e.event === 'app_active')).toBe(true))
    first.unmount()
    const second = mount('/', {}, 'mac', t)
    await waitFor(() => expect(t.events.filter((e) => e.event === 'app_opened')).toHaveLength(2))
    // Looked at again the same day: still one.
    window.dispatchEvent(new Event('focus'))
    expect(t.events.filter((e) => e.event === 'app_active')).toEqual([
      { event: 'app_active', props: { client: 'mock', layout: 'desktop' } },
    ])
    second.unmount()

    // The next day it counts again: the event retention is read from.
    localStorage.setItem('astra.telemetry.activeDay', '2020-01-01')
    mount('/', {}, 'mac', t)
    await waitFor(() => expect(t.events.filter((e) => e.event === 'app_active')).toHaveLength(2))
  })

  it('says which plan a signed-in person is on, and when it changes, for cohorts', async () => {
    const t = new MemoryTelemetry()
    const account = {
      server: 'sync.example.com',
      person: { kind: 'person' as const, id: demoSeed.me, name: 'Mark', initials: 'MC' },
      auth: () => new MockAuth(),
      signIn: async () => {},
    }
    // This device last saw them on the trial; the demo workspace's plan is a paid Pro.
    localStorage.setItem('astra.telemetry.plan', JSON.stringify({ person: demoSeed.me, status: 'trial' }))
    mount('/', { account }, 'mac', t)
    await waitFor(() => expect(t.events.some((e) => e.event === 'plan_changed')).toBe(true), {
      timeout: 6000,
    })
    expect(t.events.filter((e) => e.event === 'plan_changed')).toEqual([
      { event: 'plan_changed', props: { from: 'trial', to: 'pro' } },
    ])
    expect(t.identity).toBe(demoSeed.me)
    expect(t.profile.set).toEqual({ plan: 'pro' })
    expect(t.profile.once).toMatchObject({ first_plan: 'pro' })
    expect(t.profile.once.first_seen_on).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    // Nothing that says who they are.
    expect(JSON.stringify([t.events, t.profile])).not.toContain('Mark')
  }, 10_000)

  it('says nothing about a plan while nobody is signed in', async () => {
    const t = new MemoryTelemetry()
    mount('/', {}, 'mac', t)
    await waitFor(() => expect(t.events.some((e) => e.event === 'app_active')).toBe(true))
    await new Promise((r) => setTimeout(r, 3300))
    expect(t.profile).toEqual({ set: {}, once: {} })
    expect(t.events.some((e) => e.event === 'plan_changed' || e.event === 'trial_started')).toBe(false)
  }, 10_000)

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
  it('opens from the account menu on Windows', async () => {
    mount('/', {}, 'windows')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Account and settings/ }))
    await user.click(screen.getByRole('menuitem', { name: 'Settings' }))
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy()
  })

  it('opens with ⌘, on macOS', async () => {
    mount('/board')
    await screen.findByRole('navigation', { name: 'Main' })
    fireEvent.keyDown(window, { key: ',', metaKey: true })
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy()
  })

  it('has a phone form: a tab that lists the sections, each on its own screen', async () => {
    mount('/', { signOut: vi.fn() }, 'ios')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Open sidebar' }))
    await user.click(await screen.findByRole('link', { name: 'Settings' }))
    await user.click(await screen.findByRole('link', { name: /^Account/ }))
    expect(await screen.findByRole('region', { name: 'Account' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Configuration' })).toBeNull()
  })
})
