import { approve, demoSeed, MockClient, starterSeed } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import type { Platform } from '../src/context'
import { features } from '../src/features'
import { guideProgress, stepTarget } from '../src/onboarding'

afterEach(() => window.localStorage.removeItem('astra.guide.hidden'))

function mount(path: string, platform: Platform = 'mac', seed = demoSeed) {
  const client = new MockClient({ seed, latency: 0 })
  const utils = render(<AstraApp client={client} platform={platform} history={{ memory: path }} />)
  return { client, ...utils }
}

describe('getting started progress', () => {
  it('starts a clean workspace at the first step', () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    const p = guideProgress(client.getState())
    expect(p.done).toBe(0)
    expect(p.total).toBe(6)
    expect(p.next?.id).toBe('repo')
  })

  it('reads what you have done from the workspace, and points at the waiting request', () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const s = client.getState()
    const p = guideProgress(s)
    const done = Object.fromEntries(p.steps.map((x) => [x.step.id, x.done]))
    expect(done).toEqual({ repo: true, agent: true, mission: true, steer: true, approve: false, merge: true })
    expect(p.next?.id).toBe('approve')
    const pending = Object.values(s.approvals).find((a) => a.state === 'pending')
    expect(stepTarget(s, 'approve')).toEqual({ to: '/missions/$missionId', missionId: pending?.missionId })
  })

  it('ticks a step off as soon as you do it', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const pending = Object.values(client.getState().approvals).find((a) => a.state === 'pending')
    if (!pending) throw new Error('the demo seed has a pending approval')
    await approve(client, pending.id, true)
    await waitFor(() => expect(guideProgress(client.getState()).next).toBeNull())
  })

  it('adds the teammate step when sharing is on', () => {
    features.share = true
    try {
      const p = guideProgress(new MockClient({ seed: demoSeed, latency: 0 }).getState())
      expect(p.total).toBe(7)
      expect(p.steps.find((x) => x.step.id === 'team')?.done).toBe(true)
    } finally {
      features.share = false
    }
  })
})

describe('getting started screens', () => {
  it('walks through every step on the guide, with the next one marked', async () => {
    mount('/guide')
    expect(await screen.findByRole('heading', { name: 'Learn Astra in 6 steps.' })).toBeTruthy()
    const bar = screen.getByRole('progressbar', { name: 'Getting started progress' })
    expect(bar.getAttribute('aria-valuenow')).toBe('5')
    expect(screen.getByText('5 of 6 done')).toBeTruthy()
    const current = screen.getAllByRole('listitem').find((li) => li.getAttribute('aria-current') === 'step')
    if (!current) throw new Error('no current step')
    expect(within(current).getByRole('heading', { name: /Step 5:\s*Approve or deny a command/ })).toBeTruthy()
    const cta = within(current).getByRole('link', { name: 'Review the request →' })
    expect(cta.getAttribute('href')).toMatch(/^\/missions\/m-\d+$/)
    const shortcuts = screen.getByRole('heading', { name: 'Shortcuts' }).parentElement as HTMLElement
    expect(within(shortcuts).getByText('⌘K')).toBeTruthy()
  })

  it('shows the next step on Home, and hides it for good when asked', async () => {
    const user = userEvent.setup()
    const { unmount } = mount('/')
    const card = await screen.findByRole('region', { name: 'Getting started · 5 of 6' })
    expect(within(card).getByText('Approve or deny a command')).toBeTruthy()
    await user.click(within(card).getByRole('button', { name: 'Hide getting started' }))
    expect(screen.queryByRole('region', { name: /Getting started/ })).toBeNull()
    expect(window.localStorage.getItem('astra.guide.hidden')).toBe('1')
    unmount()

    // The guide brings it back.
    mount('/guide')
    await user.click(await screen.findByRole('button', { name: 'Show on Home' }))
    expect(window.localStorage.getItem('astra.guide.hidden')).toBe('0')
  })

  it('is one command away from anywhere', async () => {
    const user = userEvent.setup()
    mount('/')
    await screen.findByRole('heading', { name: 'Start a mission.' })
    await user.keyboard('{Meta>}k{/Meta}')
    await user.keyboard('getting started')
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('heading', { name: 'Learn Astra in 6 steps.' })).toBeTruthy()
  })

  it('has a phone form', async () => {
    mount('/guide', 'ios')
    expect(await screen.findByRole('heading', { name: 'Learn Astra in 6 steps.' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Review the request →' })).toBeTruthy()
  })

  it('shows the card on the phone mission composer', async () => {
    mount('/?compose=1', 'android')
    expect(await screen.findByRole('region', { name: 'Getting started · 5 of 6' })).toBeTruthy()
  })
})
