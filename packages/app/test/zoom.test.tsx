// Zooming the desktop app from the keyboard and the command palette.
import { demoSeed, MockClient } from '@astra/client'
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import { nextZoom, ZOOM_LEVELS, zoomKey } from '../src/zoom'

beforeEach(() => localStorage.clear())

async function mount(platform: 'mac' | 'windows' | 'web', withZoom = true) {
  const levels: number[] = []
  const setZoom = (level: number) => void levels.push(level)
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: '/board' }}
      host={withZoom ? { setZoom } : {}}
    />,
  )
  await screen.findByRole('complementary', { name: 'Sidebar' })
  return levels
}

/** Presses a key and says whether the app took it. */
function press(key: string, mods: { metaKey?: boolean; ctrlKey?: boolean }, on: Element = document.body) {
  const e = createEvent.keyDown(on, { key, ...mods })
  fireEvent(on, e)
  return e.defaultPrevented
}

describe('app zoom', () => {
  it('steps in and out with ⌘ on macOS, resets with ⌘0, and remembers', async () => {
    const levels = await mount('mac')
    expect(levels).toEqual([1])
    expect(press('=', { metaKey: true })).toBe(true)
    expect(press('+', { metaKey: true })).toBe(true)
    expect(press('-', { metaKey: true })).toBe(true)
    expect(levels).toEqual([1, 1.1, 1.25, 1.1])
    // Ctrl is not the zoom key here.
    expect(press('=', { ctrlKey: true })).toBe(false)

    cleanup()
    const again = await mount('mac')
    expect(again).toEqual([1.1])
    press('0', { metaKey: true })
    expect(again).toEqual([1.1, 1])
  })

  it('uses Ctrl on Windows and Linux, and takes the key before a text box sees it', async () => {
    const levels = await mount('windows')
    const box = document.createElement('textarea')
    const seen: string[] = []
    box.addEventListener('keydown', (e) => seen.push(e.key))
    document.body.append(box)
    expect(press('-', { ctrlKey: true }, box)).toBe(true)
    expect(press('-', {}, box)).toBe(false)
    expect(levels).toEqual([1, 0.9])
    expect(seen).toEqual(['-'])
    box.remove()
  })

  it('is in the command palette', async () => {
    const user = userEvent.setup()
    const levels = await mount('mac')
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    await user.keyboard('zoom in{Enter}')
    expect(levels).toEqual([1, 1.1])
  })

  it('leaves the keys to the browser on the web', async () => {
    await mount('web', false)
    expect(press('=', { ctrlKey: true })).toBe(false)
    expect(localStorage.getItem('astra.zoom')).toBeNull()
  })

  it('stops at the ends, and ignores other combinations', () => {
    expect(nextZoom(2, 'in')).toBe(2)
    expect(nextZoom(0.5, 'out')).toBe(0.5)
    expect(ZOOM_LEVELS.every((z) => nextZoom(z, 'reset') === 1)).toBe(true)
    const key = { key: '-', metaKey: false, ctrlKey: true, altKey: false }
    expect(zoomKey({ ...key, altKey: true }, false)).toBeNull()
    expect(zoomKey({ ...key, key: '9' }, false)).toBeNull()
  })
})
