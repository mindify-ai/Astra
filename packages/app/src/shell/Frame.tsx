// The desktop window: the sidebar on the left, the screen beside it, the terminal docked with the screen. Phones
// bring their own bars (mobile/MobileShell.tsx), so there the frame is only the screen.

import { useRouterState } from '@tanstack/react-router'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
import { useAstraState, usePlatform } from '../context'
import { readStored, writeStored } from '../preferences'
import { Sidebar } from './Sidebar'
import { WithTerminal } from './Terminal'

interface FrameState {
  /** The sidebar is on screen (open or as a rail): it carries the brand and, on macOS, the window's controls. */
  sidebar: boolean
  /** Only icons: the person's choice, or how a narrow window starts. */
  rail: boolean
  setRail: (rail: boolean) => void
  /** Takes the sidebar away while a screen that stands alone (the way in) is up; returns the undo. */
  standAlone: () => () => void
}

const FrameContext = createContext<FrameState>({
  sidebar: false,
  rail: false,
  setRail: () => {},
  standAlone: () => () => {},
})

export const useFrame = () => useContext(FrameContext)

/** Marks the calling screen as one that stands alone: no sidebar, only its own header. */
export function useStandAlone() {
  const { standAlone } = useFrame()
  useLayoutEffect(() => standAlone(), [standAlone])
}

/** Remembered apart for the editor, which wants the width: it starts as a rail there. */
const RAIL_KEYS = { app: 'astra.sidebar', code: 'astra.sidebar.code' } as const
const NARROW = '(max-width: 1099px)'

const isNarrow = () =>
  typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(NARROW).matches

export function Frame({ children }: { children: ReactNode }) {
  const s = useAstraState()
  const { layout, platform } = usePlatform()
  const [alone, setAlone] = useState(0)
  const standAlone = useCallback(() => {
    setAlone((n) => n + 1)
    return () => setAlone((n) => n - 1)
  }, [])
  const place = useRouterState({ select: (r) => (r.location.pathname === '/code' ? 'code' : 'app') })
  const [chosen, setChosen] = useState(() => ({
    app: readStored(RAIL_KEYS.app),
    code: readStored(RAIL_KEYS.code),
  }))
  const [narrow, setNarrow] = useState(isNarrow)
  useEffect(() => {
    if (!window.matchMedia) return
    const m = window.matchMedia(NARROW)
    const on = () => setNarrow(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  const choice = chosen[place]
  const rail = choice === 'rail' || (choice !== 'open' && (narrow || place === 'code'))
  const setRail = useCallback(
    (next: boolean) => {
      const value = next ? 'rail' : 'open'
      setChosen((c) => ({ ...c, [place]: value }))
      writeStored(RAIL_KEYS[place], value)
    },
    [place],
  )
  // Nothing to move between until there is a project.
  const sidebar = layout === 'desktop' && alone === 0 && Object.keys(s.repositories).length > 0

  // ⌘\ (macOS) or Ctrl+\ folds the sidebar to its icons and back.
  const mac = platform === 'mac'
  useEffect(() => {
    if (!sidebar) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '\\' || e.altKey || e.shiftKey || !(mac ? e.metaKey : e.ctrlKey)) return
      // Ctrl+\ is "quit" in a shell: leave it to the terminal when it has focus.
      if (!mac && (e.target as HTMLElement | null)?.closest?.('.xterm')) return
      e.preventDefault()
      setRail(!rail)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sidebar, mac, rail, setRail])

  const value = useMemo(() => ({ sidebar, rail, setRail, standAlone }), [sidebar, rail, setRail, standAlone])
  return (
    <FrameContext.Provider value={value}>
      {layout === 'mobile' ? (
        children
      ) : (
        <div className="flex h-dvh overflow-hidden bg-surface text-ink">
          {sidebar ? <Sidebar /> : null}
          <div className="h-full min-w-0 grow">
            <WithTerminal>{children}</WithTerminal>
          </div>
        </div>
      )}
    </FrameContext.Provider>
  )
}
