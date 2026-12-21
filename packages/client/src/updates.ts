// Updating the app from inside it: the desktop app downloads, verifies and installs a signed release and
// restarts into it; the web app notices a new deploy and reloads into it. Either way the whole app moves to
// the new version at once: its screens and features with the core under them.

/** A newer version than the one running. */
export interface AppUpdate {
  /** The version it brings, e.g. `0.6.0`. */
  version: string
  /** The version running now. */
  currentVersion: string
  /** What changed, as the release wrote it (Markdown); null when it said nothing. */
  notes: string | null
  /** When it was published (ISO 8601), if the release said. */
  date: string | null
}

/** How far installing has got, reported while `install` runs. */
export type UpdateProgress =
  | { type: 'downloading'; downloaded: number; total: number | null }
  | { type: 'installing' }
  | { type: 'restarting' }

/** Why checking or installing failed (`UpdateError.code`). */
export type UpdateErrorCode =
  /** This build was made without an update key, so it cannot verify (and won't install) a release. */
  | 'notConfigured'
  /** The release server could not be reached. */
  | 'network'
  /** The download did not carry this app's signature: nothing was installed. */
  | 'signature'
  /** The release has no download for this platform or installer. */
  | 'noDownload'
  /** There is nothing to install (check again first). */
  | 'noUpdate'
  /** An update is already being installed. */
  | 'busy'
  /** The installer could not write the app (no permission to its folder). */
  | 'permission'
  | 'failed'

export class UpdateError extends Error {
  constructor(
    readonly code: UpdateErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'UpdateError'
  }
}

const CODES: readonly UpdateErrorCode[] = [
  'notConfigured',
  'network',
  'signature',
  'noDownload',
  'noUpdate',
  'busy',
  'permission',
  'failed',
]

/** Turns what the shell rejected with (`code` or `code: detail`) into an `UpdateError`. */
export function toUpdateError(e: unknown): UpdateError {
  if (e instanceof UpdateError) return e
  const text = e instanceof Error ? e.message : String(e)
  const [head, ...rest] = text.split(': ')
  const code = CODES.find((c) => c === head)
  return code ? new UpdateError(code, rest.join(': ') || undefined) : new UpdateError('failed', text)
}

/** One sentence for the person, in the app's voice. */
export function explainUpdateError(e: unknown): string {
  switch (toUpdateError(e).code) {
    case 'notConfigured':
      return 'This build of Astra can’t update itself. Install a release build to get updates in the app.'
    case 'network':
      return 'Couldn’t reach the release server. Check your connection and try again.'
    case 'signature':
      return 'The download wasn’t signed by Astra, so it wasn’t installed.'
    case 'noDownload':
      return 'This release has no download for your platform yet. Try again later.'
    case 'noUpdate':
      return 'There is nothing to install. Check for updates again.'
    case 'busy':
      return 'An update is already installing.'
    case 'permission':
      return 'Astra couldn’t replace itself in its folder. Move it somewhere you can write to, or ask an admin.'
    default:
      return 'The update didn’t install. Try again in a moment.'
  }
}

/** Updating this app (the desktop and web apps; phones update through their stores). */
export interface UpdatesHost {
  /**
   * `install`: downloads the release, checks its signature, installs it and restarts the app (the desktop app).
   * `reload`: the new version is already on the server, so updating reloads the page (the web app).
   */
  kind: 'install' | 'reload'
  /** A newer version than this one, or null when this is the newest. Rejects with an `UpdateError`. */
  check: () => Promise<AppUpdate | null>
  /**
   * Moves the app to the version `check` found last. The app restarts (or reloads) when it is done, so this only
   * settles when it fails, with an `UpdateError`.
   */
  install: (onProgress?: (p: UpdateProgress) => void) => Promise<void>
}

// ── The desktop app: Tauri's updater, behind the shell's `update_*` commands ──

interface ShellProgress {
  type: 'downloading' | 'installing'
  downloaded?: number
  total?: number | null
}

export const tauriUpdates: UpdatesHost = {
  kind: 'install',
  async check() {
    const { invoke } = await import('@tauri-apps/api/core')
    try {
      return await invoke<AppUpdate | null>('update_check')
    } catch (e) {
      throw toUpdateError(e)
    }
  },
  async install(onProgress) {
    const { invoke, Channel } = await import('@tauri-apps/api/core')
    const channel = new Channel<ShellProgress>()
    channel.onmessage = (p) => {
      if (p.type === 'downloading')
        onProgress?.({ type: 'downloading', downloaded: p.downloaded ?? 0, total: p.total ?? null })
      else onProgress?.({ type: 'installing' })
    }
    try {
      await invoke('update_install', { onProgress: channel })
      // The shell restarts the app once the update is in place; this only runs where the platform's installer
      // takes over (Windows), just before the app closes.
      onProgress?.({ type: 'restarting' })
    } catch (e) {
      throw toUpdateError(e)
    }
  },
}

// ── The web app: a new deploy, noticed through `version.json` ──

/** What the web build writes to `version.json` (apps/web/vite.config.ts). */
export interface WebBuild {
  version: string
  /** The entry script's hashed path: it changes whenever any of the app's code does. */
  entry: string
}

export interface WebUpdatesOptions {
  /** This page's own entry script (`new URL(import.meta.url).pathname` in the entry module). */
  entry: string
  /** This page's version. */
  version: string
  /** Where the build describes itself; `/version.json` by default. */
  url?: string
  fetch?: typeof fetch
  /** Reloads the page; `location.reload()` by default. */
  reload?: () => void
}

/** The web app: compares this page's build with the deployed one, and reloads into a new deploy. */
export function webUpdates(opts: WebUpdatesOptions): UpdatesHost {
  const get = opts.fetch ?? ((input, init) => fetch(input, init))
  const url = opts.url ?? '/version.json'
  return {
    kind: 'reload',
    async check() {
      let build: unknown
      try {
        // A fresh copy every time: past the HTTP cache, and a query the service worker never keeps.
        const res = await get(`${url}?t=${Date.now()}`, { cache: 'no-store' })
        if (!res.ok) throw new UpdateError(res.status >= 500 ? 'network' : 'noDownload', `HTTP ${res.status}`)
        build = await res.json()
      } catch (e) {
        throw e instanceof UpdateError ? e : new UpdateError('network', String(e))
      }
      const b = build as Partial<WebBuild> | null
      if (!b || typeof b.entry !== 'string' || !b.entry || b.entry === opts.entry) return null
      return {
        version: typeof b.version === 'string' && b.version ? b.version : opts.version,
        currentVersion: opts.version,
        notes: null,
        date: null,
      }
    },
    async install(onProgress) {
      onProgress?.({ type: 'restarting' })
      ;(opts.reload ?? (() => location.reload()))()
    },
  }
}

// ── Tests and previews ──

/** A scripted update host: offers `next` (or nothing) and reports progress as a real one would. */
export class MockUpdates implements UpdatesHost {
  kind: 'install' | 'reload'
  checks = 0
  installs = 0
  /** Makes `check` reject with this code. */
  failCheck: UpdateErrorCode | null
  /** Makes `install` reject with this code. */
  failInstall: UpdateErrorCode | null
  constructor(
    public next: AppUpdate | null = null,
    opts: { kind?: 'install' | 'reload'; failCheck?: UpdateErrorCode; failInstall?: UpdateErrorCode } = {},
  ) {
    this.kind = opts.kind ?? 'install'
    this.failCheck = opts.failCheck ?? null
    this.failInstall = opts.failInstall ?? null
  }
  async check() {
    this.checks++
    if (this.failCheck) throw new UpdateError(this.failCheck)
    return this.next
  }
  async install(onProgress?: (p: UpdateProgress) => void) {
    this.installs++
    if (!this.next) throw new UpdateError('noUpdate')
    if (this.failInstall) throw new UpdateError(this.failInstall)
    onProgress?.({ type: 'downloading', downloaded: 512, total: 1024 })
    onProgress?.({ type: 'downloading', downloaded: 1024, total: 1024 })
    onProgress?.({ type: 'installing' })
    onProgress?.({ type: 'restarting' })
  }
}
