// The way around the app: the sidebar and its rail on the desktop, the mission's views, and the phone's lists.
import { demoSeed, MockClient } from '@astra/client'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

function mount(path: string, platform: 'mac' | 'web' | 'ios' | 'android' = 'mac') {
  const client = new MockClient({ seed: demoSeed, latency: 0 })
  render(<AstraApp client={client} platform={platform} history={{ memory: path }} />)
  return { client, user: userEvent.setup() }
}

beforeEach(() => localStorage.clear())

describe('the sidebar', () => {
  it('lists every mission with its state, what waits on you first, and marks the open one', async () => {
    mount('/missions/m-015/review')
    const bar = await screen.findByRole('complementary', { name: 'Sidebar' })
    const missions = within(bar)
      .getAllByRole('link')
      .filter((l) => l.getAttribute('href')?.startsWith('/missions/m-'))
    expect(missions.length).toBeGreaterThan(2)
    expect(missions[0]?.textContent).toMatch(/needs you|pick a result/i)
    expect(missions.at(-1)?.textContent).not.toMatch(/needs you/i)
    const open = missions.filter((l) => l.getAttribute('aria-current'))
    expect(open.map((l) => l.getAttribute('href'))).toEqual(['/missions/m-015'])
  })

  it('folds to a rail from the keyboard, keeps every name, and remembers', async () => {
    mount('/board', 'web')
    const bar = await screen.findByRole('complementary', { name: 'Sidebar' })
    expect(within(bar).getByLabelText('Repository')).toBeTruthy()

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    await waitFor(() => expect(within(bar).queryByLabelText('Repository')).toBeNull())
    expect(within(bar).getByRole('link', { name: 'Board', current: 'page' })).toBeTruthy()
    expect(within(bar).getByRole('link', { name: 'Home, 2 waiting on you' })).toBeTruthy()
    expect(within(bar).getByRole('link', { name: 'New mission' })).toBeTruthy()
    expect(localStorage.getItem('astra.sidebar')).toBeTruthy()

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(await within(bar).findByLabelText('Repository')).toBeTruthy()
  })

  it('changes width from its edge, remembers it, and has no edge to drag as a rail', async () => {
    const { user } = mount('/board', 'web')
    const bar = await screen.findByRole('complementary', { name: 'Sidebar' })
    const edge = within(bar).getByRole('separator', { name: 'Resize sidebar' })
    expect(bar.style.width).toBe('256px')

    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 256 })
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 340 })
    fireEvent.pointerUp(edge, { pointerId: 1, clientX: 340 })
    expect(bar.style.width).toBe('340px')
    expect(localStorage.getItem('astra.size.sidebar')).toBe('340')

    await user.click(within(bar).getByRole('button', { name: 'Fold the sidebar' }))
    expect(within(bar).queryByRole('separator', { name: 'Resize sidebar' })).toBeNull()
    expect(bar.style.width).toBe('')
    await user.click(within(bar).getByRole('button', { name: 'Open the sidebar' }))
    expect(bar.style.width).toBe('340px')

    await user.dblClick(within(bar).getByRole('separator', { name: 'Resize sidebar' }))
    expect(bar.style.width).toBe('256px')
  })

  it('gives way when the window shrinks, and takes its width back', async () => {
    const before = window.innerWidth
    const resizeTo = (width: number) => {
      window.innerWidth = width
      fireEvent(window, new Event('resize'))
    }
    try {
      resizeTo(1440)
      localStorage.setItem('astra.size.sidebar', '480')
      mount('/board', 'web')
      const bar = await screen.findByRole('complementary', { name: 'Sidebar' })
      expect(bar.style.width).toBe('480px')
      resizeTo(800)
      expect(bar.style.width).toBe('320px')
      resizeTo(1440)
      expect(bar.style.width).toBe('480px')
    } finally {
      resizeTo(before)
    }
  })

  it('keeps the occasional tools folded away until asked, and stays as you left it', async () => {
    const { user } = mount('/board')
    const main = await screen.findByRole('navigation', { name: 'Main' })
    expect(within(main).queryByRole('link', { name: 'Robotics' })).toBeNull()
    await user.click(within(main).getByRole('button', { name: 'More tools' }))
    await user.click(within(main).getByRole('link', { name: 'Robotics' }))
    expect(await within(main).findByRole('link', { name: 'Robotics', current: 'page' })).toBeTruthy()
    await user.click(within(main).getByRole('button', { name: 'Fewer tools' }))
    // The screen you are on keeps its place in the list.
    expect(within(main).getByRole('link', { name: 'Robotics' })).toBeTruthy()
    expect(within(main).queryByRole('link', { name: 'GPU compute' })).toBeNull()
  })

  it('stands aside while a new person chooses their first project', async () => {
    const empty = { ...demoSeed, entities: demoSeed.entities.filter((e) => e.kind === 'person') }
    render(
      <AstraApp
        client={new MockClient({ seed: empty, latency: 0 })}
        platform="mac"
        history={{ memory: '/' }}
      />,
    )
    await screen.findByRole('heading', { name: 'Choose a project.' })
    expect(screen.queryByRole('complementary', { name: 'Sidebar' })).toBeNull()
  })
})

describe('a mission', () => {
  it('has one set of views, with the current one marked', async () => {
    const { user } = mount('/missions/m-015')
    const views = await screen.findByRole('navigation', { name: 'Mission views' })
    expect(within(views).getByRole('link', { name: 'Thread', current: 'page' })).toBeTruthy()
    await user.click(within(views).getByRole('link', { name: /^Results/ }))
    const after = await screen.findByRole('navigation', { name: 'Mission views' })
    await waitFor(() =>
      expect(
        within(after)
          .getAllByRole('link')
          .filter((l) => l.getAttribute('aria-current')),
      ).toHaveLength(1),
    )
    expect(within(after).getByRole('link', { name: /^Results/, current: 'page' })).toBeTruthy()
  })

  it('holds the waiting question above the message box, once', async () => {
    const { client, user } = mount('/missions/m-014')
    const ask = await screen.findByRole('region', { name: 'Waiting for your answer' })
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1)
    await user.click(within(ask).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Waiting for your answer' })).toBeNull())
    expect(Object.values(client.getState().approvals).some((a) => a.state === 'approved')).toBe(true)
  })
})

describe('settings', () => {
  it('finds a setting by its words', async () => {
    const { user } = mount('/settings')
    await user.type(await screen.findByRole('searchbox', { name: 'Find a setting' }), 'theme')
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Account' })).toBeNull()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('region', { name: 'Account' })).toBeTruthy()
  })
})

describe('phones', () => {
  it.each(['ios', 'android'] as const)(
    '%s: lists the missions, opens one, and goes back',
    async (platform) => {
      const { user } = mount('/', platform)
      await user.click(await screen.findByRole('link', { name: /^Missions/ }))
      await user.click(await screen.findByRole('link', { name: /Add rate limiting to the gateway/ }))
      await screen.findByRole('list', { name: 'Thread' })
      await user.click(screen.getByRole('link', { name: 'Back' }))
      expect(await screen.findByRole('link', { name: /Add rate limiting to the gateway/ })).toBeTruthy()
    },
  )

  it('opens each group of settings on its own screen', async () => {
    const { user } = mount('/settings', 'ios')
    expect(await screen.findByRole('link', { name: /^Features/ })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Features' })).toBeNull()
    await user.click(screen.getByRole('link', { name: /^Features/ }))
    expect(await screen.findByRole('region', { name: 'Features' })).toBeTruthy()
  })
})

describe('an address that is no screen', () => {
  it.each(['mac', 'ios'] as const)('says so and leads home (%s)', async (platform) => {
    const { user } = mount('/no/such/place', platform)
    expect(await screen.findByRole('heading', { name: 'Nothing here.' })).toBeTruthy()
    await user.click(screen.getByRole('link', { name: 'Back home' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Nothing here.' })).toBeNull())
  })
})
