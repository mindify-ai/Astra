import { demoSeed, MockClient } from '@astra/client'
import { exampleCase, type SimCase } from '@astra/thermal'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import type { Platform } from '../src/context'
import { limitState } from '../src/shared/thermal'

// The real solver, read from disk where the app would fetch it.
vi.mock('@astra/thermal', async (original) => {
  const { solverFromDisk } = await import('@astra/thermal/testing')
  return { ...(await original<typeof import('@astra/thermal')>()), loadSolver: solverFromDisk }
})

/** A part small enough to lighten within a test: a heated base with a block of removable material on it. */
const small: SimCase = {
  version: 1,
  name: 'Small block',
  grid: { nx: 32, ny: 12, cellSize: 0.001 },
  fluid: 'air',
  solid: 'aluminium',
  inlet: { velocity: 0.2, temperature: 20 },
  heat: { power: 5 },
  shapes: [
    { kind: 'solid', x: 10, y: 6, w: 8, h: 4 },
    { kind: 'fixed', x: 10, y: 10, w: 8, h: 2 },
    { kind: 'heater', x: 12, y: 11, w: 4, h: 1 },
  ],
  lighten: { maxTemperature: 200 },
}

// jsdom has no canvas: the screen then shows its numbers without the picture.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => {
  window.localStorage.removeItem('astra.thermal.case')
  vi.restoreAllMocks()
})

function mount(platform: Platform = 'mac') {
  const client = new MockClient({ seed: demoSeed, latency: 0 })
  return render(<AstraApp client={client} platform={platform} history={{ memory: '/thermal' }} />)
}

const results = async () =>
  within((await screen.findByText('Hottest point', {}, { timeout: 10_000 })).closest('dl')!)

describe('the thermal design screen', () => {
  it('runs the starter case and shows its results against the limit', async () => {
    mount()
    expect(await screen.findByRole('heading', { name: exampleCase.name })).toBeTruthy()
    const list = await results()
    // The first readings come before the flow has developed, and say so.
    expect(await list.findByText(/°C · under the limit/, {}, { timeout: 20_000 })).toBeTruthy()
    expect(list.getByText(/Pa$/)).toBeTruthy()
    expect(list.getByText(/^Re \d+/)).toBeTruthy()
  }, 30_000)

  it('refuses a case file that is not valid, and says why', async () => {
    const user = userEvent.setup()
    mount()
    await results()
    await user.click(screen.getByRole('button', { name: /show case file/i }))
    const box = screen.getByRole('textbox', { name: /case file/i })
    await user.clear(box)
    await user.click(box)
    await user.paste(JSON.stringify({ ...small, grid: { nx: 4, ny: 4, cellSize: 0.001 } }))
    await user.click(screen.getByRole('button', { name: 'Load' }))
    expect(await screen.findByText(/the grid must be at least 8 cells on each side/)).toBeTruthy()
    // The running case is untouched.
    expect(screen.getByRole('heading', { name: exampleCase.name })).toBeTruthy()
  }, 30_000)

  it('lightens a part and keeps the lighter shape', async () => {
    window.localStorage.setItem('astra.thermal.case', JSON.stringify(small))
    const user = userEvent.setup()
    mount()
    expect(await screen.findByRole('heading', { name: 'Small block' })).toBeTruthy()
    await results()
    await user.click(screen.getByRole('button', { name: /^lighten/i }))
    expect(await screen.findByText(/% lighter$/, {}, { timeout: 60_000 })).toBeTruthy()
    expect(screen.getByText(/^Stopped because /)).toBeTruthy()
    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem('astra.thermal.case') ?? '{}') as SimCase
      expect(saved.cells?.join('')).not.toContain('#')
    })
  }, 90_000)

  it.each(['ios', 'android'] as const)(
    'has a phone form on %s',
    async (platform) => {
      mount(platform)
      expect(await screen.findByRole('heading', { name: exampleCase.name })).toBeTruthy()
      expect(await (await results()).findByText(/°C · (flow still developing|\w+ the limit)/)).toBeTruthy()
    },
    30_000,
  )
})

describe('the limit reading', () => {
  it('allows for the live reading wandering around the limit', () => {
    expect(limitState(56, 70, 25)).toBe('under')
    expect(limitState(70.7, 70, 25)).toBe('at')
    expect(limitState(69.5, 70, 25)).toBe('at')
    expect(limitState(72, 70, 25)).toBe('over')
  })
})
