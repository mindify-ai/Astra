import { AstraApp, type Platform, SignIn } from '@astra/app'
import {
  type AstraClient,
  browserRedirect,
  clearSession,
  demoSeed,
  loadSession,
  MockAuth,
  MockClient,
  MockSshHost,
  noTelemetry,
  PostHogTelemetry,
  RelayAuth,
  RemoteClient,
  type Session,
  type SshHost,
  saveSession,
  type Telemetry,
} from '@astra/client'
import { StrictMode, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'

const params = new URLSearchParams(location.search)
const relayUrl = import.meta.env.VITE_ASTRA_RELAY_URL
const devAuth = import.meta.env.VITE_ASTRA_DEV_AUTH === '1'

/** `?platform=mac|windows|linux|ios|android` previews another platform's chrome (design review, screenshots). */
function platformFromUrl(): Platform {
  const p = params.get('platform')
  return p === 'mac' || p === 'windows' || p === 'linux' || p === 'ios' || p === 'android' ? p : 'web'
}

/** Usage data goes to PostHog when the build has a key; the person can turn it off in Settings. */
const telemetry: Telemetry = import.meta.env.VITE_POSTHOG_KEY
  ? new PostHogTelemetry({
      key: import.meta.env.VITE_POSTHOG_KEY,
      host: import.meta.env.VITE_POSTHOG_HOST,
      superProperties: { app: 'web', platform: platformFromUrl(), version: __ASTRA_VERSION__ },
    })
  : noTelemetry

function nodeId(): string {
  let id = localStorage.getItem('astra.nodeId')
  if (!id) {
    id = `n-web-${crypto.randomUUID().slice(0, 8)}`
    localStorage.setItem('astra.nodeId', id)
  }
  return id
}

function Workspace({
  client,
  onSignOut,
  ssh,
  syncServer,
}: {
  client: AstraClient
  onSignOut?: () => void
  /** The demo's mock SSH hosts; the hosted web app has none. */
  ssh?: SshHost
  /** The relay this workspace syncs through (shown in Settings). */
  syncServer?: string
}) {
  ;(window as unknown as { astra?: AstraClient }).astra = client
  const host = useMemo(
    () => ({ signOut: onSignOut, ssh, syncServer, appVersion: __ASTRA_VERSION__ }),
    [onSignOut, ssh, syncServer],
  )
  return <AstraApp client={client} platform={platformFromUrl()} host={host} telemetry={telemetry} />
}

/** Signed in to a relay: the real workspace, synced and cached in IndexedDB. */
function Hosted({ relay }: { relay: string }) {
  const [session, setSession] = useState<Session | null>(() => loadSession(relay))
  // One click: GitHub's sign-in page in this tab, then back here (the device flow when the relay can't).
  const auth = useMemo(() => new RelayAuth(relay, undefined, browserRedirect), [relay])
  const signOut = () => {
    clearSession()
    setSession(null)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new client only when the session changes
  const client = useMemo(
    () =>
      session
        ? new RemoteClient({
            url: relay,
            token: session.token,
            workspaceId: session.workspaceId,
            me: session.person.id,
            nodeId: nodeId(),
            onUnauthorized: signOut,
          })
        : null,
    [session, relay],
  )
  if (!session || !client) {
    return (
      <SignIn
        auth={auth}
        devAuth={devAuth}
        onSignedIn={(s) => {
          saveSession(relay, s)
          telemetry.capture('signed_in', { app: 'web' })
          setSession(s)
        }}
      />
    )
  }
  return (
    <Workspace
      client={client}
      syncServer={relay}
      onSignOut={() => {
        if (client instanceof RemoteClient) {
          client.close()
          void client.forget()
        }
        signOut()
      }}
    />
  )
}

/** No relay configured: the design's demo workspace, fully in the browser. `?signin` previews the sign-in flow. */
function Demo() {
  const [signedIn, setSignedIn] = useState(!params.has('signin'))
  const client = useMemo(
    () => new MockClient({ seed: demoSeed, latency: params.has('instant') ? 0 : 600 }),
    [],
  )
  const auth = useMemo(() => new MockAuth(), [])
  // Demo SSH hosts so the Remote hosts screen, the palette and the header show real states.
  const ssh = useMemo(
    () =>
      new MockSshHost(
        true,
        ['build-box', 'gpu-01', 'bare-vm', 'down-host'],
        'ws-local',
        params.has('instant') ? 0 : 600,
      ),
    [],
  )
  if (!signedIn)
    return (
      <SignIn
        auth={auth}
        devAuth={devAuth}
        onSignedIn={() => {
          setTimeout(() => setSignedIn(true), 600)
        }}
      />
    )
  return (
    <Workspace
      client={client}
      ssh={ssh}
      onSignOut={params.has('signin') ? () => setSignedIn(false) : undefined}
    />
  )
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    /* offline cache unavailable; the app still works online */
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>{relayUrl ? <Hosted relay={relayUrl} /> : <Demo />}</StrictMode>,
)
