import { GPU_PROVIDERS, type GpuProvider, guestOf, type WorkMode } from '@astra/client'
import {
  createHashHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
  type RouterHistory,
  redirect,
  useNavigate,
} from '@tanstack/react-router'
import { lazy, Suspense, useEffect } from 'react'
import { useAstraState, useClient, usePlatform, useUi } from './context'
import { MobileGpu, MobileRobotics } from './mobile/MobileRobotics'
import {
  MobileAgents,
  MobileGit,
  MobileHome,
  MobileMissions,
  MobileNotFound,
  MobilePeople,
  MobileRemotes,
  MobileReview,
  MobileThread,
} from './mobile/MobileScreens'
import { AccountSignIn, GithubSignIn } from './screens/AccountSignIn'
import { Board } from './screens/Board'
import { CodeReview } from './screens/CodeReview'
import { type AgentsTab, agentsTab, Connect } from './screens/Connect'
import { PageNotFound } from './screens/common'
import { Editor } from './screens/Editor'
import { Git } from './screens/Git'
import { Gpu } from './screens/Gpu'
import { GpuDesktop } from './screens/GpuDesktop'
import { Guide, MobileGuide } from './screens/Guide'
import { Home } from './screens/Home'
import { Launch } from './screens/Launch'
import { MapView } from './screens/Map'
import { Merged } from './screens/Merged'
import { MissionControl, MobileMissionControl } from './screens/MissionControl'
import { PeopleDialog } from './screens/People'
import { RemoteSignIn } from './screens/RemoteAccess'
import { Remotes } from './screens/Remotes'
import { Repo } from './screens/Repo'
import { Review } from './screens/Review'
import { Robotics } from './screens/Robotics'
import { MobileSettings, Settings } from './screens/Settings'
import { Thread } from './screens/Thread'
import { Welcome } from './screens/Welcome'
import { type Shape, shapes } from './shared/topology'
import { workModes } from './shared/workMode'
import { CommandPalette } from './shell/CommandPalette'
import { Frame } from './shell/Frame'
import { MiniBrowser } from './shell/MiniBrowser'
import { TelemetryBridge } from './shell/TelemetryBridge'

const rootRoute = createRootRoute({
  component: Root,
})

function Root() {
  // Someone who opened a shared note's link has that note and nothing else: no workspace to move around in.
  if (guestOf(useClient()))
    return (
      <Suspense fallback={null}>
        <SharedNote />
      </Suspense>
    )
  return (
    <>
      <Frame>
        <Outlet />
      </Frame>
      <MiniBrowser />
      <PeopleDialog />
      <CommandPalette />
      <TelemetryBridge />
      <SettingsShortcut />
    </>
  )
}

/** ⌘, (macOS) or Ctrl+, (elsewhere) opens Settings from any screen, as in other desktop apps. */
function SettingsShortcut() {
  const { platform } = usePlatform()
  const navigate = useNavigate()
  useEffect(() => {
    const mac = platform === 'mac' || platform === 'ios'
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== ',' || e.altKey || e.shiftKey || !(mac ? e.metaKey : e.ctrlKey)) return
      e.preventDefault()
      void navigate({ to: '/settings' })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [platform, navigate])
  return null
}

/** Renders the phone screen on phones (and narrow web), the desktop screen otherwise. */
function Adaptive({ desktop, mobile }: { desktop: React.ReactNode; mobile: React.ReactNode }) {
  const { layout } = usePlatform()
  return <>{layout === 'mobile' ? mobile : desktop}</>
}

/**
 * A workspace with no project yet (a first launch) starts on the way in rather than on an empty Home. It has its
 * own address, so the step that adds the first project stays on screen until it has carried you to the goal box.
 */
function DesktopHome() {
  const s = useAstraState()
  return Object.keys(s.repositories).length === 0 ? <Navigate to="/welcome" replace /> : <Home />
}

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  // A goal to start the phone's composer with (the Robotics screen's missions link here).
  validateSearch: (search: Record<string, unknown>): { goal?: string; compose?: number } => ({
    goal: typeof search.goal === 'string' && search.goal ? search.goal : undefined,
    compose: search.compose === 1 ? 1 : undefined,
  }),
  component: function HomeRoute() {
    const { goal, compose } = homeRoute.useSearch()
    const { tools } = useUi()
    const s = useAstraState()
    const chat = tools.missionControl && !goal && !compose && Object.keys(s.repositories).length > 0
    return (
      <Adaptive
        desktop={<DesktopHome />}
        mobile={chat ? <MobileMissionControl home /> : <MobileHome key={goal} initialGoal={goal} />}
      />
    )
  },
})
const welcomeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/welcome', component: Welcome })
const guideRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/guide',
  component: () => <Adaptive desktop={<Guide />} mobile={<MobileGuide />} />,
})
const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/signin',
  validateSearch: (search: Record<string, unknown>): { provider?: 'github' } =>
    search.provider === 'github' ? { provider: search.provider } : {},
  component: function SignInRoute() {
    const { provider } = signInRoute.useSearch()
    return <AccountSignIn provider={provider} />
  },
})
/** GitHub on this machine, to list and clone repositories: separate from signing in to sync (`/signin`). */
const githubSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/signin/github',
  component: GithubSignIn,
})
const repoRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup/repo',
  validateSearch: (search: Record<string, unknown>): { source?: 'github' | 'gitlab' | 'local' } =>
    search.source === 'github' || search.source === 'gitlab' || search.source === 'local'
      ? { source: search.source }
      : {},
  component: Repo,
})
/** The tabs of Skills & MCP; `?tab=` opens one. */
type ToolkitTab = 'skills' | 'mcp' | 'plugins'
const toolkitTab = (v: unknown): ToolkitTab | undefined =>
  v === 'skills' || v === 'mcp' || v === 'plugins' ? v : undefined

const tabSearch = (search: Record<string, unknown>): { tab?: AgentsTab | ToolkitTab } => {
  const tab = agentsTab(search.tab) ?? toolkitTab(search.tab)
  return tab ? { tab } : {}
}
/** Skills and MCP servers were tabs of the Agents screen: their addresses lead to the screen they have now. */
const movedTabs = ({ search }: { search: { tab?: AgentsTab | ToolkitTab } }) => {
  const tab = toolkitTab(search.tab)
  if (tab) throw redirect({ to: '/skills', search: { tab }, replace: true })
}
const connectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup/agents',
  validateSearch: tabSearch,
  beforeLoad: movedTabs,
  component: function ConnectRoute() {
    const tab = agentsTab(connectRoute.useSearch().tab)
    return <Connect key={tab ?? 'agents'} tab={tab} />
  },
})
const launchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/missions/new',
  validateSearch: (
    search: Record<string, unknown>,
  ): { goal?: string; shape?: Shape; mode?: WorkMode; base?: string } => ({
    goal: typeof search.goal === 'string' ? search.goal : undefined,
    shape: shapes.find((x) => x === search.shape),
    mode: workModes.find((x) => x === search.mode),
    base: typeof search.base === 'string' ? search.base : undefined,
  }),
  component: function LaunchRoute() {
    const { goal, shape, mode, base } = launchRoute.useSearch()
    return <Launch seed={{ goal, shape, workMode: mode, base }} />
  },
})
const threadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/missions/$missionId',
  component: function ThreadRoute() {
    const { missionId } = threadRoute.useParams()
    return (
      <Adaptive desktop={<Thread missionId={missionId} />} mobile={<MobileThread missionId={missionId} />} />
    )
  },
})
const mapRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/missions/$missionId/map',
  component: function MapRoute() {
    const { missionId } = mapRoute.useParams()
    return <MapView missionId={missionId} />
  },
})
const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/missions/$missionId/review',
  component: function ReviewRoute() {
    const { missionId } = reviewRoute.useParams()
    return (
      <Adaptive desktop={<Review missionId={missionId} />} mobile={<MobileReview missionId={missionId} />} />
    )
  },
})
const codeReviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/missions/$missionId/review/$resultId',
  component: function CodeReviewRoute() {
    const { missionId, resultId } = codeReviewRoute.useParams()
    return <CodeReview key={resultId} missionId={missionId} resultId={resultId} />
  },
})
const mergedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/missions/$missionId/merged',
  component: function MergedRoute() {
    const { missionId } = mergedRoute.useParams()
    return <Merged missionId={missionId} />
  },
})
const controlRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/control',
  component: () => <Adaptive desktop={<MissionControl />} mobile={<MobileMissionControl />} />,
})
const boardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/board',
  component: () => <Adaptive desktop={<Board />} mobile={<MobileMissions />} />,
})
const gitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/git',
  component: () => <Adaptive desktop={<Git />} mobile={<MobileGit />} />,
})
const codeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/code', component: Editor })
const agentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/agents',
  validateSearch: tabSearch,
  beforeLoad: movedTabs,
  component: function AgentsRoute() {
    const tab = agentsTab(agentsRoute.useSearch().tab)
    return <Adaptive desktop={<Connect key={tab ?? 'agents'} tab={tab} />} mobile={<MobileAgents />} />
  },
})
// Loaded on demand: the text of the skill kits comes with the screen that shows it.
const Toolkit = lazy(() => import('./screens/Toolkit').then((m) => ({ default: m.Toolkit })))
const skillsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/skills',
  validateSearch: (search: Record<string, unknown>): { tab?: ToolkitTab } => {
    const tab = toolkitTab(search.tab)
    return tab ? { tab } : {}
  },
  // One element for both tabs, so what is half written on one is still there after a look at the other.
  component: function SkillsRoute() {
    const { tab = 'skills' } = skillsRoute.useSearch()
    return (
      <Suspense fallback={<div className="h-dvh bg-surface" />}>
        <Toolkit tab={tab} />
      </Suspense>
    )
  },
})
const peopleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/people',
  component: () => <Adaptive desktop={<Board />} mobile={<MobilePeople />} />,
})
const remotesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/remotes',
  validateSearch: (search: Record<string, unknown>): { host?: string } =>
    typeof search.host === 'string' && search.host ? { host: search.host } : {},
  component: function RemotesRoute() {
    const { host } = remotesRoute.useSearch()
    return <Adaptive desktop={<Remotes focus={host} />} mobile={<MobileRemotes />} />
  },
})
const roboticsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/robotics',
  component: () => <Adaptive desktop={<Robotics />} mobile={<MobileRobotics />} />,
})
const gpuRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/gpu',
  component: () => <Adaptive desktop={<Gpu />} mobile={<MobileGpu />} />,
})
const gpuDesktopRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/gpu/desktop',
  validateSearch: (search: Record<string, unknown>): { provider: GpuProvider; id: string } => ({
    provider: GPU_PROVIDERS.find((p) => p === search.provider) ?? 'lambda',
    id: typeof search.id === 'string' ? search.id : '',
  }),
  // GPU machines are rented from the desktop app only, so the phone form is the GPU screen's.
  component: function GpuDesktopRoute() {
    const { provider, id } = gpuDesktopRoute.useSearch()
    return <Adaptive desktop={<GpuDesktop provider={provider} id={id} />} mobile={<MobileGpu />} />
  },
})

// Loaded on demand: the solver and its screen stay out of the first download.
const Thermal = lazy(() => import('./screens/Thermal').then((m) => ({ default: m.Thermal })))
const MobileThermal = lazy(() => import('./screens/Thermal').then((m) => ({ default: m.MobileThermal })))
const thermalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/thermal',
  component: () => (
    <Suspense fallback={<div className="h-dvh bg-surface" />}>
      <Adaptive desktop={<Thermal />} mobile={<MobileThermal />} />
    </Suspense>
  ),
})

// Loaded on demand, with the editor's libraries behind a second step inside it.
const Notes = lazy(() => import('./screens/Notes').then((m) => ({ default: m.Notes })))
const SharedNote = lazy(() => import('./screens/Notes').then((m) => ({ default: m.SharedNote })))
const NotePage = lazy(() => import('./screens/Notes').then((m) => ({ default: m.NotePage })))
const notesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/notes',
  component: () => (
    <Suspense fallback={<div className="h-dvh bg-surface" />}>
      <Notes />
    </Suspense>
  ),
})
const noteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/notes/$noteId',
  component: function NoteRoute() {
    const { noteId } = noteRoute.useParams()
    return (
      <Suspense fallback={<div className="h-dvh bg-surface" />}>
        <NotePage key={noteId} noteId={noteId} />
      </Suspense>
    )
  },
})

const remoteSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/remote/signin',
  component: RemoteSignIn,
})
// Loaded on demand: only the sync server's admins open it.
const Usage = lazy(() => import('./screens/Usage').then((m) => ({ default: m.Usage })))
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/usage',
  component: () => (
    <Suspense fallback={<div className="h-dvh bg-surface" />}>
      <Usage />
    </Suspense>
  ),
})
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: () => <Adaptive desktop={<Settings />} mobile={<MobileSettings />} />,
})

const routeTree = rootRoute.addChildren([
  homeRoute,
  welcomeRoute,
  guideRoute,
  signInRoute,
  githubSignInRoute,
  repoRoute,
  connectRoute,
  launchRoute,
  threadRoute,
  mapRoute,
  reviewRoute,
  codeReviewRoute,
  mergedRoute,
  controlRoute,
  boardRoute,
  gitRoute,
  codeRoute,
  agentsRoute,
  skillsRoute,
  peopleRoute,
  remotesRoute,
  roboticsRoute,
  gpuRoute,
  gpuDesktopRoute,
  thermalRoute,
  notesRoute,
  noteRoute,
  usageRoute,
  settingsRoute,
  remoteSignInRoute,
])

export type HistoryKind = 'browser' | 'hash' | { memory: string }

export function createAstraRouter(history: HistoryKind = 'browser') {
  let h: RouterHistory | undefined
  if (history === 'hash') h = createHashHistory()
  else if (typeof history === 'object') h = createMemoryHistory({ initialEntries: [history.memory] })
  return createRouter({
    routeTree,
    history: h,
    defaultPreload: 'intent',
    defaultNotFoundComponent: () => <Adaptive desktop={<PageNotFound />} mobile={<MobileNotFound />} />,
    scrollRestoration: true,
    // Screens scroll inside the window, beside the sidebar, so a new one starts at its own top.
    scrollToTopSelectors: ['#astra-screen'],
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAstraRouter>
  }
}
