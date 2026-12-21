// Updating the app from inside it: one shared view of "is there a newer Astra?" for the banner under the header,
// Settings and the command palette. The desktop app installs the release and restarts; the web app reloads into
// the new deploy. Either way every screen and feature moves to the new version at once.

import {
  type AppUpdate,
  type Telemetry,
  toUpdateError,
  type UpdateError,
  type UpdateProgress,
  type UpdatesHost,
} from '@astra/client'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { readStored, writeStored } from './preferences'

export interface UpdatesState {
  /** This app can update itself (the desktop and web apps; phones update through their stores). */
  supported: boolean
  /** `install` restarts into a downloaded release; `reload` reloads the page onto a new deploy. */
  kind: UpdatesHost['kind'] | null
  /** This build can't verify releases (a local or dev build), so it never offers one. */
  unavailable: boolean
  /** The newer version, once a check has found one. */
  update: AppUpdate | null
  checking: boolean
  /** When the last check answered (ms since the epoch); null before the first. */
  checkedAt: number | null
  installing: boolean
  progress: UpdateProgress | null
  /** Why the last check the person asked for, or the last install, failed. Automatic checks fail quietly. */
  error: UpdateError | null
  /** The banner was put away for this version on this device (LATER). */
  dismissed: boolean
  /** Checks now. `manual` shows a failure, which an automatic check keeps quiet. */
  check: (manual?: boolean) => void
  /** Installs the update found (and restarts), or reloads onto the new deploy. */
  install: (from: string) => void
  /** LATER: hides the banner until the next version (the desktop app) or the next page load (the web app). */
  dismiss: () => void
}

const none: UpdatesState = {
  supported: false,
  kind: null,
  unavailable: false,
  update: null,
  checking: false,
  checkedAt: null,
  installing: false,
  progress: null,
  error: null,
  dismissed: false,
  check: () => {},
  install: () => {},
  dismiss: () => {},
}

const UpdatesContext = createContext<UpdatesState>(none)

/** Whether a newer Astra is ready, and the means to move to it. */
export const useUpdates = () => useContext(UpdatesContext)

const DISMISSED_KEY = 'astra.update.dismissed'

/** The first look comes shortly after the app opens, so it never slows the start. */
const FIRST_CHECK_MS = 5_000
/** Releases are rare; deploys of the web app are not. */
const EVERY_MS = { install: 4 * 60 * 60_000, reload: 10 * 60_000 } as const
/** Coming back to the window checks again once the last answer is this old. */
const STALE_MS = { install: 30 * 60_000, reload: 2 * 60_000 } as const

export function UpdatesProvider({
  updates,
  telemetry,
  children,
}: {
  updates: UpdatesHost | undefined
  telemetry: Telemetry
  children: ReactNode
}) {
  const [update, setUpdate] = useState<AppUpdate | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkedAt, setCheckedAt] = useState<number | null>(null)
  const [installing, setInstalling] = useState(false)
  const [progress, setProgress] = useState<UpdateProgress | null>(null)
  const [error, setError] = useState<UpdateError | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  // The desktop app remembers LATER per version; a page load of the web app is already the newest deploy.
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() =>
    updates?.kind === 'install' ? readStored(DISMISSED_KEY) : null,
  )
  const [dismissedWeb, setDismissedWeb] = useState(false)
  // Only the newest check counts; an answer that arrives after a later one started is dropped.
  const checks = useRef(0)
  const lastAnswer = useRef(0)
  const announced = useRef<string | null>(null)
  const busy = useRef(false)

  const check = useCallback(
    (manual = false) => {
      if (!updates || busy.current) return
      const id = ++checks.current
      setChecking(true)
      if (manual) setError(null)
      updates.check().then(
        (found) => {
          if (id !== checks.current) return
          lastAnswer.current = Date.now()
          setChecking(false)
          setCheckedAt(lastAnswer.current)
          setUnavailable(false)
          setUpdate(found)
          if (found && announced.current !== found.version) {
            announced.current = found.version
            telemetry.capture('update_available', {
              kind: updates.kind,
              version: found.version,
              from_version: found.currentVersion,
            })
          }
        },
        (e: unknown) => {
          if (id !== checks.current) return
          const err = toUpdateError(e)
          lastAnswer.current = Date.now()
          setChecking(false)
          if (err.code === 'notConfigured') setUnavailable(true)
          else if (manual) setError(err)
        },
      )
    },
    [updates, telemetry],
  )

  const install = useCallback(
    (from: string) => {
      if (!updates || !update || busy.current) return
      busy.current = true
      setInstalling(true)
      setError(null)
      setProgress(null)
      telemetry.capture('update_started', { kind: updates.kind, version: update.version, from })
      updates.install(setProgress).then(
        () => {
          // The app restarts or reloads now; if it is still here (the installer is taking over), stay put.
        },
        (e: unknown) => {
          const err = toUpdateError(e)
          busy.current = false
          setInstalling(false)
          setProgress(null)
          setError(err)
          telemetry.capture('update_failed', { kind: updates.kind, code: err.code })
        },
      )
    },
    [updates, update, telemetry],
  )

  const dismiss = useCallback(() => {
    if (!update || !updates) return
    telemetry.capture('update_dismissed', { kind: updates.kind, version: update.version })
    if (updates.kind === 'install') {
      writeStored(DISMISSED_KEY, update.version)
      setDismissedVersion(update.version)
    } else setDismissedWeb(true)
  }, [update, updates, telemetry])

  // Look on start, then on a schedule, and again when the window comes back after a while.
  useEffect(() => {
    if (!updates || unavailable) return
    const kind = updates.kind
    const first = setTimeout(() => check(), FIRST_CHECK_MS)
    const every = setInterval(() => check(), EVERY_MS[kind])
    const back = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (Date.now() - lastAnswer.current >= STALE_MS[kind]) check()
    }
    window.addEventListener('focus', back)
    window.addEventListener('online', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      clearTimeout(first)
      clearInterval(every)
      window.removeEventListener('focus', back)
      window.removeEventListener('online', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [updates, unavailable, check])

  const value = useMemo<UpdatesState>(
    () =>
      updates
        ? {
            supported: true,
            kind: updates.kind,
            unavailable,
            update,
            checking,
            checkedAt,
            installing,
            progress,
            error,
            dismissed: update
              ? updates.kind === 'install'
                ? dismissedVersion === update.version
                : dismissedWeb
              : false,
            check,
            install,
            dismiss,
          }
        : none,
    [
      updates,
      unavailable,
      update,
      checking,
      checkedAt,
      installing,
      progress,
      error,
      dismissedVersion,
      dismissedWeb,
      check,
      install,
      dismiss,
    ],
  )
  return <UpdatesContext.Provider value={value}>{children}</UpdatesContext.Provider>
}

/** "Downloading 42%", "Installing…", "Restarting…" (or "Reloading…"). */
export function progressWords(p: UpdateProgress | null, kind: UpdatesHost['kind'] | null): string {
  if (!p) return kind === 'reload' ? 'Reloading…' : 'Starting the download…'
  switch (p.type) {
    case 'downloading':
      return p.total
        ? `Downloading ${Math.min(100, Math.floor((p.downloaded / p.total) * 100))}%`
        : 'Downloading…'
    case 'installing':
      return 'Installing…'
    default:
      return kind === 'reload' ? 'Reloading…' : 'Restarting…'
  }
}
