import { demoSeed, emptyState, MockClient } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import { activityOf, ago, radarOf, ticketsOf } from '../src/control/model'
import { parseSidebar } from '../src/sidebar'

beforeEach(() => localStorage.clear())

const mount = (platform: 'mac' | 'ios' | 'android' = 'mac', path = '/control') => {
  const client = new MockClient({ seed: demoSeed, latency: 0 })
  render(<AstraApp client={client} platform={platform} history={{ memory: path }} />)
  return client
}
const view = (name: string) => screen.findByRole('region', { name })
const marks = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-mark]')]

describe('what the views draw', () => {
  const s = new MockClient({ seed: demoSeed, latency: 0 }).getState()

  it('puts a mission on the ring of how much it wants from you', () => {
    const { rings } = radarOf(s)
    // 014 is working, but its tester waits for an answer.
    expect(rings.needsYou.blips.map((b) => b.no).sort()).toEqual(['014', '015'])
    expect(rings.quiet.blips.map((b) => b.no)).toEqual(['013'])
    expect(rings.working.total).toBe(0)
  })

  it('counts every ticket once, where it stands', () => {
    const columns = ticketsOf(s)
    expect(columns.reduce((n, c) => n + c.total, 0)).toBe(Object.keys(s.tasks).length)
    for (const c of columns)
      expect(c.total).toBe(Object.values(s.tasks).filter((t) => t.column === c.column).length)
  })

  it('lists the latest events in order, with the request nobody answered', () => {
    const { events, lanes } = activityOf(s)
    expect(events.map((e) => e.at)).toEqual([...events.map((e) => e.at)].sort())
    expect(events.filter((e) => e.open)).toHaveLength(1)
    expect(new Set(events.map((e) => e.missionId)).size).toBeLessThanOrEqual(lanes.length)
  })

  it('keeps a crowded workspace readable, and counts what it leaves out', () => {
    const missions = { ...s.missions }
    const m = missions['m-013']
    if (!m) throw new Error('no m-013')
    for (let n = 20; n < 60; n++) missions[`m-${n}`] = { ...m, id: `m-${n}`, number: n }
    const crowded = { ...s, missions }
    for (const touch of [false, true]) {
      const { quiet } = radarOf(crowded, touch).rings
      expect(quiet.total).toBe(41)
      expect(quiet.blips.length).toBeLessThanOrEqual(12)
    }
    const { lanes, events } = activityOf(crowded)
    for (const l of lanes) expect(events.some((e) => e.missionId === l.missionId)).toBe(true)
  })

  it('draws an empty workspace', () => {
    expect(activityOf(emptyState())).toEqual({ lanes: [], events: [] })
    expect(ticketsOf(emptyState()).every((c) => c.total === 0)).toBe(true)
  })

  it('says how long ago in one unit', () => {
    const now = Date.parse('2026-12-23T12:00:00Z')
    expect(ago('2026-12-23T11:59:40Z', now)).toBe('now')
    expect(ago('2026-12-23T11:30:00Z', now)).toBe('30m')
    expect(ago('2026-12-23T07:00:00Z', now)).toBe('5h')
    expect(ago('2026-12-20T07:00:00Z', now)).toBe('3d')
  })
})

describe('Mission Control', () => {
  it('opens from the sidebar with three views and how things stand', async () => {
    const user = userEvent.setup()
    mount('mac', '/')
    await user.click(await screen.findByRole('link', { name: 'Mission Control' }))
    for (const name of ['Radar', 'Activity', 'Tickets']) expect(await view(name)).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: '2 missions need you.' })).toBeTruthy()
  })

  it('describes what you point at, and lights that mission in every view', async () => {
    const user = userEvent.setup()
    mount()
    const radar = await view('Radar')
    const blip = within(radar).getByRole('button', { name: /^014 / })
    await user.hover(blip)
    expect(within(radar).getAllByText(/Tester needs you/).length).toBeGreaterThan(0)
    const tickets = marks(await view('Tickets'))
    for (const t of tickets) expect(t.className.includes('opacity-35')).toBe(t.dataset.mark !== 'm-014')
    await user.unhover(blip)
    expect(tickets.every((t) => !t.className.includes('opacity-35'))).toBe(true)
  })

  it('is one tab stop per view, and the arrow keys move inside it', async () => {
    const user = userEvent.setup()
    mount()
    const all = marks(await view('Tickets'))
    expect(all.filter((m) => m.tabIndex === 0)).toHaveLength(1)
    all[0]?.focus()
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(all[1])
    await user.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(document.activeElement).toBe(all[all.length - 1])
  })

  it('answers what waits in the chosen mission, and Escape lets go of it', async () => {
    const user = userEvent.setup()
    const client = mount()
    await user.click(within(await view('Radar')).getByRole('button', { name: /^014 / }))
    const strip = screen.getByRole('region', { name: 'Mission 014' })
    await user.click(within(strip).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(client.getState().approvals['ap-0042']?.state).toBe('approved'))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'Mission 014' })).toBeNull()
  })

  it('asks the commander, whose answer leads to the missions it names', async () => {
    const user = userEvent.setup()
    mount()
    await user.type(await screen.findByLabelText('Question'), 'What needs me?{Enter}')
    const talk = screen.getByRole('list', { name: 'Conversation with the commander' })
    expect(await within(talk).findByText('Commander')).toBeTruthy()
    expect(within(talk).getByText('What needs me?')).toBeTruthy()
    const named = within(talk).getByRole('list', { name: 'Missions in this answer' })
    await user.click(within(named).getByRole('button', { name: /^015/ }))
    expect(screen.getByRole('region', { name: 'Mission 015' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Compare results' })).toBeTruthy()
    // The next question is about it.
    await user.click(screen.getByRole('button', { name: 'Where does #015 stand?' }))
    expect(await within(talk).findByText(/About 015/)).toBeTruthy()
  })

  it('starts a new conversation', async () => {
    const user = userEvent.setup()
    mount()
    await user.click(await screen.findByRole('button', { name: 'What needs me?' }))
    await screen.findByText('Commander')
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(screen.queryByText('Commander')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: '2 missions need you.' })).toBeTruthy()
  })

  it('says why a question was refused, and asks it again', async () => {
    const user = userEvent.setup()
    const client = mount()
    // An older node takes the reserved id for a mission it does not know.
    const real = client.commandResult.bind(client)
    client.commandResult = async () => ({ ok: false, error: 'unknown or archived mission mission-control' })
    const submit = client.submit.bind(client)
    client.submit = (bodies) =>
      submit(bodies.filter((b) => b.type !== 'command')).then((ops) => [
        ...ops,
        { ...ops[0], id: 'op-x', body: bodies.find((b) => b.type === 'command') } as (typeof ops)[number],
      ])
    await user.click(await screen.findByRole('button', { name: 'What needs me?' }))
    expect(await screen.findByText(/^Update Astra on .* to use Mission Control\.$/)).toBeTruthy()
    client.commandResult = real
    client.submit = submit
    await user.click(screen.getByRole('button', { name: 'Ask again' }))
    expect(await screen.findByText('Commander')).toBeTruthy()
  })

  it('says at once when the commander is not connected, instead of waiting', async () => {
    const user = userEvent.setup()
    const client = mount()
    // This app runs nowhere itself (a web client: n-browser is not a runner node here), and the relay is down,
    // so no runner node can be reached and no answer is ever picked up.
    client.setOnline(false)
    const submit = client.submit.bind(client)
    client.submit = (bodies) => submit(bodies.filter((b) => b.type !== 'command'))
    await user.type(await screen.findByLabelText('Question'), 'What needs me?{Enter}')
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('The commander is not connected right now.'),
    )
    // The waiting status is gone at once instead of spinning for minutes.
    expect(screen.queryByText('Reading your missions')).toBeNull()
  })

  it('joins a sidebar someone arranged before it existed, after Home', () => {
    const { order, folded } = parseSidebar({ order: ['git', 'home', 'board'], folded: ['board'] })
    expect(order.indexOf('control')).toBe(order.indexOf('home') + 1)
    expect(folded).not.toContain('control')
  })

  it('leaves the sidebar when its feature is off', async () => {
    localStorage.setItem('astra.tools', JSON.stringify({ missionControl: false }))
    mount('mac', '/')
    await screen.findByRole('link', { name: 'Board' })
    expect(screen.queryByRole('link', { name: 'Mission Control' })).toBeNull()
  })

  it.each(['ios', 'android'] as const)(
    'opens in chat on %s and switches tools from the sidebar',
    async (os) => {
      const user = userEvent.setup()
      mount(os, '/')
      const question = await screen.findByLabelText('Question')
      expect(screen.queryByRole('region', { name: 'Radar' })).toBeNull()
      await user.type(question, 'What needs me?{Enter}')
      expect(await screen.findByText('Commander')).toBeTruthy()
      await user.click(screen.getByRole('button', { name: 'Open sidebar' }))
      const sidebar = screen.getByRole('dialog', { name: 'Astra sidebar' })
      await user.click(within(sidebar).getByRole('link', { name: 'Missions' }))
      expect(await screen.findByRole('link', { name: /Add rate limiting to the gateway/ })).toBeTruthy()
      expect(screen.queryByRole('dialog', { name: 'Astra sidebar' })).toBeNull()
    },
  )

  it.each(['ios', 'android'] as const)(
    'shows one view at a time on %s, and a mission in a sheet',
    async (os) => {
      const user = userEvent.setup()
      mount(os, '/')
      await user.click(await screen.findByRole('link', { name: /^Mission Control/ }))
      const radar = await view('Radar')
      expect(screen.queryByRole('region', { name: 'Tickets' })).toBeNull()
      await user.click(within(radar).getByRole('button', { name: /^014 / }))
      const sheet = screen.getByRole('dialog', { name: /^014/ })
      expect(within(sheet).getByRole('button', { name: 'Approve' })).toBeTruthy()
      await user.click(within(sheet).getByRole('button', { name: 'Ask about this mission' }))
      await user.click(screen.getByText('Tickets'))
      expect(await view('Tickets')).toBeTruthy()
      await user.type(screen.getByLabelText('Question'), 'Where is it?{Enter}')
      expect(await screen.findByText('Commander')).toBeTruthy()
      expect(screen.getByText(/About 014/)).toBeTruthy()
    },
  )
})
