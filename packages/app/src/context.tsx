import {
  type AgentSecretsHost,
  type AstraClient,
  type Auth,
  type BillingReturn,
  type Connectivity,
  type CreditBalance,
  type CreditOffer,
  type FilesHost,
  type FoldersHost,
  type GitHost,
  type GithubHost,
  type GpuHost,
  type IssuesHost,
  instrumentClient,
  type KernelHost,
  type LatexHost,
  type McpRegistry,
  type MemberOffer,
  noTelemetry,
  type Person,
  type PlanLevel,
  type RemoteAccessHost,
  type Sandbox,
  type Session,
  type SshHost,
  type State,
  type Telemetry,
  type TerminalHost,
  type UpdatesHost,
  type Usage,
  type WorkspaceList,
} from '@astra/client'
import type { DesktopPlatform, MobilePlatform, WindowActions } from '@astra/ui'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import { CreditProvider } from './credit'
import {
  type Preferences,
  readClaudeCodeOnly,
  readLayout,
  readSidebar,
  readStored,
  readTheme,
  readThemeVariants,
  readTools,
  resolveTheme,
  type Theme,
  type ThemeVariants,
  type WorkbenchLayout,
  writeStored,
} from './preferences'
import { GpuProviderContext } from './shared/gpu'
import { SandboxProvider } from './shared/runsOn'
import { SshProvider } from './shared/ssh'
import type { SidebarLayout } from './sidebar'
import type { ToolId, ToolSet } from './tools'
import { UpdatesProvider } from './updates'
import { useAppZoom, type Zoom } from './zoom'

// ── Client ─────────────────────────────────────────────────────────────────

const ClientContext = createContext<AstraClient | null>(null)

export function useClient(): AstraClient {
  const c = useContext(ClientContext)
  if (!c) throw new Error('useClient outside <AstraProvider>')
  return c
}

/** The current state; re-renders when it changes (the reducer keeps unchanged collections by reference). */
export function useAstraState(): State {
  const client = useClient()
  return useSyncExternalStore(client.subscribe, client.getState)
}

/** Derives a value from state. Selectors run on each render, so keep them cheap. */
export function useAstra<T>(selector: (s: State) => T): T {
  return selector(useAstraState())
}

export function useConnectivity(): Connectivity {
  const client = useClient()
  return useSyncExternalStore(client.subscribe, client.getConnectivity)
}

// ── Platform ───────────────────────────────────────────────────────────────

export type Platform = DesktopPlatform | MobilePlatform | 'web'

export interface PlatformInfo {
  platform: Platform
  /** Which set of screens to render. */
  layout: 'desktop' | 'mobile'
  /** Window controls to draw in the title bar, or null (web, phones). */
  windowControls: DesktopPlatform | null
  mobileVariant: MobilePlatform
  windowActions: WindowActions
}

const PlatformContext = createContext<PlatformInfo>({
  platform: 'web',
  layout: 'desktop',
  windowControls: null,
  mobileVariant: 'android',
  windowActions: {},
})

export const usePlatform = () => useContext(PlatformContext)

function useNarrow(): boolean {
  const query = '(max-width: 639px)'
  const get = useCallback(
    () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(query).matches : false),
    [],
  )
  const [narrow, setNarrow] = useState(get)
  useEffect(() => {
    if (!window.matchMedia) return
    const m = window.matchMedia(query)
    const on = () => setNarrow(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return narrow
}

// ── Host capabilities (provided by the desktop/mobile shell; absent on the web) ──

/** Signing this app in to a sync server (the desktop app; the web app signs in before it opens). */
export interface HostAccount {
  /** The server signed in to, or the one to offer; empty when none is known. */
  server: string
  /** Who is signed in; null in a local-only workspace. */
  person: Person | null
  /** The OAuth device flow, run through `server`. */
  auth: (server: string) => Auth
  /**
   * Saves the session and reopens the app on that server's workspace. Only for sync: signing in with GitHub on
   * this machine is `HostCapabilities.github`, and neither one signs in to the other.
   */
  signIn: (server: string, session: Session) => Promise<void>
}

export interface HostCapabilities {
  /** Native folder picker; returns an absolute path. */
  pickFolder?: () => Promise<string | null>
  /** Copies text to the clipboard. */
  copy?: (text: string) => Promise<void>
  /** Opens a web page in the default browser (the desktop webview cannot open one itself). */
  openUrl?: (url: string) => void
  /** Scales everything in the window, 1 being actual size (desktop app; a browser zooms by itself). */
  setZoom?: (level: number) => void
  /** Brings the app's window to the front (after signing in in the browser). */
  focusWindow?: () => void
  /** Ends the session (signed in to a relay). */
  signOut?: () => void
  /** Signs in to a sync server from inside the app (desktop app). */
  account?: HostAccount
  /** GitHub on this machine: list and clone your repositories; separate from sync (desktop app). */
  github?: GithubHost
  /** Runs shells on this machine for the terminal dock (desktop app). */
  terminal?: TerminalHost
  /** Reads and writes the repository's files for the code editor (desktop app). */
  files?: FilesHost
  /** Opens folders on this computer for the code editor, where the app has no `files` of its own (the web app). */
  folders?: FoldersHost
  /** Compiles LaTeX with a TeX engine on this machine; the editor's live preview needs none (desktop app). */
  latex?: LatexHost
  /** Runs notebooks on the Jupyter kernels of this machine and the project (desktop app). */
  kernel?: KernelHost
  git?: GitHost
  /** Agent keys saved in this machine's keychain for its runner node, write-only (desktop app). */
  agentSecrets?: AgentSecretsHost
  /** Where Skills & MCP searches for MCP servers; the official registry when absent. */
  mcpRegistry?: McpRegistry
  /** Remote SSH hosts as runner nodes: connect to a machine over SSH and run astrad there (desktop app). */
  ssh?: SshHost
  /** Cloud GPUs to rent and attach as runner nodes: Lambda and Glows.AI (desktop app). */
  gpu?: GpuHost
  /** Issues from GitHub, Linear, Jira and Asana in Mission Control; their keys stay in the keychain (desktop app). */
  issues?: IssuesHost
  /** The sync server this app is signed in to, for Settings (the hosted web app; the desktop app uses `account`). */
  syncServer?: string
  /** Where the web app that opens shared notes is (`https://app.example`); the sync server's address when unset. */
  noteShareOrigin?: string
  /** A guest reading a shared note signs in, to comment or edit as themselves (the web app's shared-note page). */
  noteSignIn?: () => void
  /** The app's version, for Settings. */
  appVersion?: string
  /** The Astra account (Clerk) this app is signed in with, when it is one (the hosted web app). */
  membership?: {
    /** The account's primary email, shown in Settings only. */
    email: string | null
    /** Opens the account's own page: profile, email, password, connected accounts, sessions. */
    manage: () => void
  }
  /** Astra Member through the sync server's Stripe billing (signed in to a sync server). */
  billing?: HostBilling
  /** Astra credit, kept by the sync server. */
  credit?: HostCredit
  /** The cloud sandbox (Astra Member): a runner node the sync server starts for you, to run missions off your computer. */
  sandbox?: Sandbox
  /**
   * Remote access and monitoring (Astra Member): offer this computer's workspace to your phone, or open one of
   * your computers from a phone, through the sync server (the desktop and mobile apps).
   */
  remoteAccess?: RemoteAccessHost
  /** Shared workspaces on the sync server: invite teammates, join theirs, switch (signed in to a sync server). */
  workspaces?: WorkspacesHost
  /**
   * How this sync server's people use Astra, for its admins only: null while it is not known whether this account is
   * one, absent where it is not.
   */
  usage?: Usage | null
  /**
   * Updating this app from inside it: the desktop app installs a signed release and restarts, the web app reloads
   * onto a new deploy. Absent on phones, which update through their stores.
   */
  updates?: UpdatesHost
}

/** Workspaces on the sync server you are signed in to: each person has their own, and can join others' by invite. */
export interface WorkspacesHost {
  list: () => Promise<WorkspaceList>
  /** Reopens the app on another workspace you belong to. */
  switchTo: (workspaceId: string) => Promise<void>
  /**
   * A single-use link created by the workspace owner; with a mission, they also get that access to it.
   * Rejects with a `WorkspaceError`.
   */
  invite: (missionId: string | null, access: 'steer' | 'watch' | null) => Promise<string>
  revokeInvites: () => Promise<void>
  /** Joins with a pasted invite link or code, then reopens the app on that workspace. */
  join: (linkOrCode: string) => Promise<void>
}

/** Astra credit: Claude usage Astra pays for, kept by the sync server. */
export interface HostCredit {
  /** The signed-in person's balance; absent until signed in. Rejects with a `CreditError`. */
  balance?: () => Promise<CreditBalance>
  /** What the sync server gives a new account, to say so before signing in. Never rejects. */
  offer?: () => Promise<CreditOffer>
  /** The memberships the sync server sells and its free trial, to say so before signing in. Never rejects. */
  members?: () => Promise<MemberOffer>
}

/** Becoming an Astra Member and managing it, in Stripe's pages (the web app here, the browser on the desktop). */
export interface HostBilling {
  /** Goes to Stripe Checkout for an Astra Member plan (Sync when absent); rejects with a `BillingError`. */
  upgrade: (level?: PlanLevel) => Promise<void>
  /**
   * Goes to Stripe's billing portal (card, invoices, cancel), or with `level` to its page to switch a paid plan to
   * that one; rejects with a `BillingError` when it can't.
   */
  manage: (level?: PlanLevel) => Promise<void>
  /** What this page load came back from (Stripe's checkout, or the desktop app's link), if anything. */
  returned?: BillingReturn | null
  /** The plan the desktop app's upgrade link asked for, with `returned: 'upgrade'`. */
  returnedLevel?: PlanLevel | null
  /** Stripe's pages open outside this window (the system browser), so the app stays on screen meanwhile. */
  elsewhere?: boolean
}

const noHost: HostCapabilities = {}
const HostContext = createContext<HostCapabilities>(noHost)
export const useHost = () => useContext(HostContext)

// ── UI preferences shared across screens (current repo, last mission, share panel) ──

export type { Side, Theme, ThemeVariants, WorkbenchLayout } from './preferences'
export { defaultLayout } from './preferences'

interface UiState {
  repoId: string
  setRepoId: (id: string) => void
  lastMissionId: string | null
  setLastMissionId: (id: string) => void
  shareMissionId: string | null
  openShare: (missionId: string | null) => void
  terminalOpen: boolean
  setTerminalOpen: (open: boolean) => void
  /** The last command sent to the terminal dock, which runs each one once in a new shell. */
  terminalRun: { id: number; command: string } | null
  /** Opens the terminal dock and runs `command` in a new shell (the Robotics screen's simulator viewer). */
  runInTerminal: (command: string) => void
  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void
  /** Opens the palette with `query` already typed (the SSH indicator opens it on "ssh "). */
  openPalette: (query?: string) => void
  /** The text the palette opens with; empty unless `openPalette` was given one. */
  paletteSeed: string
  layout: WorkbenchLayout
  setLayout: (update: (l: WorkbenchLayout) => WorkbenchLayout) => void
  /** The floating mini browser (desktop layouts, every screen). */
  miniBrowserOpen: boolean
  setMiniBrowserOpen: (open: boolean) => void
  /** Runs the in-app browser's pages in the isolated sandbox; kept per device. */
  browserIsolated: boolean
  setBrowserIsolated: (isolated: boolean) => void
  /** The side-chat panel on the thread screen. */
  sideOpen: boolean
  setSideOpen: (open: boolean) => void
  /** The side thread shown per mission; null starts a new one. */
  sideThreads: Readonly<Record<string, string | null>>
  setSideThread: (missionId: string, side: string | null) => void
  /** Dark, light, or following the OS; kept per device. */
  theme: Theme
  setTheme: (theme: Theme) => void
  /** The variant each theme draws in (Settings, "Appearance"); kept per device. */
  themeVariants: ThemeVariants
  setThemeVariants: (variants: ThemeVariants) => void
  /** Seat every role of a new mission on Claude Code; null follows the default. Kept per device. */
  claudeCodeOnly: boolean | null
  setClaudeCodeOnly: (on: boolean | null) => void
  /** Which optional tools are on (Settings, "Features"); kept per device. */
  tools: ToolSet
  setTool: (id: ToolId, on: boolean) => void
  /** How the sidebar is arranged; kept per device. */
  sidebar: SidebarLayout
  setSidebar: (layout: SidebarLayout) => void
  /** The app's own zoom (⌘ or Ctrl with + - 0); null where the shell cannot scale the window. */
  zoom: Zoom | null
  /** Everything Settings exports, and replaces on import or reset. */
  preferences: Preferences
  setPreferences: (p: Preferences) => void
}

const UiContext = createContext<UiState | null>(null)

export function useUi(): UiState {
  const u = useContext(UiContext)
  if (!u) throw new Error('useUi outside <AstraProvider>')
  return u
}

const read = readStored
const write = writeStored

// ── Telemetry ──────────────────────────────────────────────────────────────

const TelemetryContext = createContext<Telemetry>(noTelemetry)

/** Product telemetry (PostHog in builds with a key, otherwise a no-op). */
export const useTelemetry = () => useContext(TelemetryContext)

/** Whether this device sends telemetry; re-renders when Settings changes it. */
export function useTelemetryEnabled(): boolean {
  const t = useTelemetry()
  return useSyncExternalStore(t.subscribe, t.enabled)
}

/**
 * Sets `data-theme` (dark or light) and `data-variant` on the document; `system` follows the OS while it is
 * chosen, switching between the dark and the light variant.
 */
function useDocumentTheme(theme: Theme, variants: ThemeVariants) {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const apply = () => {
      const resolved = resolveTheme(theme)
      const root = document.documentElement
      root.dataset.theme = resolved
      root.dataset.variant = variants[resolved]
    }
    apply()
    if (theme !== 'system' || !window.matchMedia) return
    const m = window.matchMedia('(prefers-color-scheme: light)')
    m.addEventListener('change', apply)
    return () => m.removeEventListener('change', apply)
  }, [theme, variants])
}

export function AstraProvider({
  client: rawClient,
  platform,
  windowActions = {},
  host: rawHost = noHost,
  telemetry = noTelemetry,
  children,
}: {
  client: AstraClient
  platform: Platform
  windowActions?: WindowActions
  host?: HostCapabilities
  /** Where usage events go; none by default (tests, previews). */
  telemetry?: Telemetry
  children: ReactNode
}) {
  // Submitted ops are reported as telemetry events (names and enums only) when the person allows it.
  const client = useMemo(() => instrumentClient(rawClient, telemetry), [rawClient, telemetry])
  // Signing out also forgets the telemetry identity on this device.
  const host = useMemo<HostCapabilities>(() => {
    const signOut = rawHost.signOut
    if (!signOut) return rawHost
    return {
      ...rawHost,
      signOut: () => {
        telemetry.capture('signed_out')
        telemetry.reset()
        signOut()
      },
    }
  }, [rawHost, telemetry])
  const narrow = useNarrow()
  const info = useMemo<PlatformInfo>(() => {
    const mobile = platform === 'ios' || platform === 'android'
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
    return {
      platform,
      layout: mobile || (platform === 'web' && narrow) ? 'mobile' : 'desktop',
      windowControls: platform === 'mac' || platform === 'windows' || platform === 'linux' ? platform : null,
      mobileVariant: platform === 'ios' || (platform === 'web' && /iPhone|iPad/.test(ua)) ? 'ios' : 'android',
      windowActions,
    }
  }, [platform, narrow, windowActions])

  const [savedRepoId, setRepo] = useState(() => read('astra.repo') ?? '')
  const repositories = useSyncExternalStore(client.subscribe, () => client.getState().repositories)
  // A remembered repository may not exist in this workspace (or there are none yet): use the first one.
  const repoId = repositories[savedRepoId] ? savedRepoId : (Object.keys(repositories)[0] ?? '')
  const [lastMissionId, setLast] = useState(() => read('astra.lastMission'))
  const [shareMissionId, openShare] = useState<string | null>(null)
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [terminalRun, setTerminalRun] = useState<{ id: number; command: string } | null>(null)
  const runInTerminal = useCallback((command: string) => {
    setTerminalRun((r) => ({ id: (r?.id ?? 0) + 1, command }))
    setTerminalOpen(true)
  }, [])
  const [paletteOpen, setPaletteOpenState] = useState(false)
  const [paletteSeed, setPaletteSeed] = useState('')
  const setPaletteOpen = useCallback((open: boolean) => {
    if (open) setPaletteSeed('')
    setPaletteOpenState(open)
  }, [])
  const openPalette = useCallback((query = '') => {
    setPaletteSeed(query)
    setPaletteOpenState(true)
  }, [])
  const [layout, setLayoutState] = useState(readLayout)
  const setLayout = useCallback((update: (l: WorkbenchLayout) => WorkbenchLayout) => {
    setLayoutState((l) => {
      const next = update(l)
      write('astra.layout', JSON.stringify(next))
      return next
    })
  }, [])
  const [miniBrowserOpen, setMiniBrowserOpen] = useState(false)
  const [browserIsolated, setIsolatedState] = useState(() => read('astra.browser.isolated') === 'on')
  const setBrowserIsolated = useCallback((isolated: boolean) => {
    setIsolatedState(isolated)
    write('astra.browser.isolated', isolated ? 'on' : 'off')
  }, [])
  const [sideOpen, setSideOpenState] = useState(() => read('astra.side') === 'open')
  const setSideOpen = useCallback((open: boolean) => {
    setSideOpenState(open)
    write('astra.side', open ? 'open' : 'closed')
  }, [])
  const [sideThreads, setSideThreads] = useState<Record<string, string | null>>({})
  const setSideThread = useCallback(
    (missionId: string, side: string | null) => setSideThreads((t) => ({ ...t, [missionId]: side })),
    [],
  )
  const [theme, setThemeState] = useState(readTheme)
  const setTheme = useCallback((t: Theme) => {
    setThemeState(t)
    write('astra.theme', t)
  }, [])
  const [themeVariants, setThemeVariantsState] = useState(readThemeVariants)
  const setThemeVariants = useCallback((v: ThemeVariants) => {
    setThemeVariantsState(v)
    write('astra.themeVariants', JSON.stringify(v))
  }, [])
  useDocumentTheme(theme, themeVariants)
  const [claudeCodeOnly, setClaudeCodeOnlyState] = useState(readClaudeCodeOnly)
  const setClaudeCodeOnly = useCallback((on: boolean | null) => {
    setClaudeCodeOnlyState(on)
    write('astra.claudeCodeOnly', on === null ? '' : on ? 'on' : 'off')
  }, [])
  const [tools, setToolsState] = useState(readTools)
  const setTools = useCallback((next: ToolSet) => {
    setToolsState(next)
    write('astra.tools', JSON.stringify(next))
  }, [])
  const setTool = useCallback(
    (id: ToolId, on: boolean) =>
      setToolsState((t) => {
        const next = { ...t, [id]: on }
        write('astra.tools', JSON.stringify(next))
        return next
      }),
    [],
  )
  const [sidebar, setSidebarState] = useState(readSidebar)
  const setSidebar = useCallback((next: SidebarLayout) => {
    setSidebarState(next)
    write('astra.sidebar', JSON.stringify(next))
  }, [])
  const zoom = useAppZoom(host.setZoom, platform === 'mac')
  // A panel whose tool is turned off closes.
  useEffect(() => {
    if (!tools.terminal) setTerminalOpen(false)
    if (!tools.miniBrowser) setMiniBrowserOpen(false)
  }, [tools.terminal, tools.miniBrowser])
  const preferences = useMemo<Preferences>(
    () => ({ theme, themeVariants, layout, browserIsolated, tools, claudeCodeOnly, sidebar }),
    [theme, themeVariants, layout, browserIsolated, tools, claudeCodeOnly, sidebar],
  )
  const setPreferences = useCallback(
    (p: Preferences) => {
      setTheme(p.theme)
      setThemeVariants(p.themeVariants)
      setLayout(() => p.layout)
      setBrowserIsolated(p.browserIsolated)
      setTools(p.tools)
      setClaudeCodeOnly(p.claudeCodeOnly)
      setSidebar(p.sidebar)
    },
    [setTheme, setThemeVariants, setLayout, setBrowserIsolated, setTools, setClaudeCodeOnly, setSidebar],
  )
  const ui = useMemo<UiState>(
    () => ({
      repoId,
      setRepoId: (id) => {
        setRepo(id)
        write('astra.repo', id)
      },
      lastMissionId,
      setLastMissionId: (id) => {
        setLast(id)
        write('astra.lastMission', id)
      },
      shareMissionId,
      openShare,
      terminalOpen,
      setTerminalOpen,
      terminalRun,
      runInTerminal,
      paletteOpen,
      setPaletteOpen,
      openPalette,
      paletteSeed,
      layout,
      setLayout,
      miniBrowserOpen,
      setMiniBrowserOpen,
      browserIsolated,
      setBrowserIsolated,
      sideOpen,
      setSideOpen,
      sideThreads,
      setSideThread,
      theme,
      setTheme,
      themeVariants,
      setThemeVariants,
      claudeCodeOnly,
      setClaudeCodeOnly,
      tools,
      setTool,
      sidebar,
      setSidebar,
      zoom,
      preferences,
      setPreferences,
    }),
    [
      repoId,
      lastMissionId,
      shareMissionId,
      terminalOpen,
      terminalRun,
      runInTerminal,
      paletteOpen,
      setPaletteOpen,
      openPalette,
      paletteSeed,
      layout,
      setLayout,
      miniBrowserOpen,
      browserIsolated,
      setBrowserIsolated,
      sideOpen,
      setSideOpen,
      sideThreads,
      setSideThread,
      theme,
      setTheme,
      themeVariants,
      setThemeVariants,
      claudeCodeOnly,
      setClaudeCodeOnly,
      tools,
      setTool,
      sidebar,
      setSidebar,
      zoom,
      preferences,
      setPreferences,
    ],
  )

  return (
    <ClientContext.Provider value={client}>
      <PlatformContext.Provider value={info}>
        <HostContext.Provider value={host}>
          <TelemetryContext.Provider value={telemetry}>
            <UiContext.Provider value={ui}>
              <UpdatesProvider updates={host.updates} telemetry={telemetry}>
                <CreditProvider credit={host.credit}>
                  <SandboxProvider sandbox={host.sandbox}>
                    <SshProvider ssh={host.ssh}>
                      <GpuProviderContext gpu={host.gpu}>{children}</GpuProviderContext>
                    </SshProvider>
                  </SandboxProvider>
                </CreditProvider>
              </UpdatesProvider>
            </UiContext.Provider>
          </TelemetryContext.Provider>
        </HostContext.Provider>
      </PlatformContext.Provider>
    </ClientContext.Provider>
  )
}
