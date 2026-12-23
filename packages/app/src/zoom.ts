// Zooming the whole app with ⌘ (macOS) or Ctrl and +, - or 0, where the shell can scale its window (the desktop
// app). A browser already does this for the web app, so there the keys are left alone.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { readStored, writeStored } from './preferences'

/** The steps a browser zooms by, from half size to double. */
export const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const
const ZOOM_KEY = 'astra.zoom'

export type ZoomStep = 'in' | 'out' | 'reset'

export interface Zoom {
  /** 1 is actual size. */
  level: number
  step: (step: ZoomStep) => void
}

/** The level one step from `level`; the ends stay where they are. */
export function nextZoom(level: number, step: ZoomStep): number {
  if (step === 'reset') return 1
  const next =
    step === 'in' ? ZOOM_LEVELS.find((z) => z > level) : [...ZOOM_LEVELS].reverse().find((z) => z < level)
  return next ?? level
}

/** What a key press asks for. `=` is the + key without Shift. */
export function zoomKey(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'>,
  mac: boolean,
): ZoomStep | null {
  if (e.altKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return null
  if (e.key === '+' || e.key === '=') return 'in'
  if (e.key === '-') return 'out'
  return e.key === '0' ? 'reset' : null
}

function readZoom(): number {
  const stored = Number(readStored(ZOOM_KEY))
  return ZOOM_LEVELS.find((z) => z === stored) ?? 1
}

/** The app's zoom, kept per device; null where the shell cannot scale the window (`apply` is missing). */
export function useAppZoom(apply: ((level: number) => void) | undefined, mac: boolean): Zoom | null {
  const [level, setLevel] = useState(readZoom)
  useEffect(() => apply?.(level), [apply, level])
  const step = useCallback(
    (by: ZoomStep) =>
      setLevel((from) => {
        const next = nextZoom(from, by)
        writeStored(ZOOM_KEY, String(next))
        return next
      }),
    [],
  )
  const on = !!apply
  useEffect(() => {
    if (!on) return
    // Heard before anything on the page: the terminal and the editors would otherwise take the key as typing.
    const onKey = (e: KeyboardEvent) => {
      const by = zoomKey(e, mac)
      if (!by) return
      e.preventDefault()
      e.stopPropagation()
      step(by)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [on, mac, step])
  return useMemo(() => (on ? { level, step } : null), [on, level, step])
}
