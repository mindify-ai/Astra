import { AstraApp, type HostAccount, type Platform } from '@astra/app'
import {
  creditOffer,
  DEFAULT_SYNC_SERVER,
  isTauri,
  MockClient,
  memberOfferOf,
  noTelemetry,
  PostHogTelemetry,
  RelayAuth,
  serverBaseUrl,
  starterSeed,
  TauriClient,
  type Telemetry,
  tauriAgentSecrets,
  tauriBilling,
  tauriCredit,
  tauriFiles,
  tauriGit,
  tauriGithub,
  tauriGpu,
  tauriIssues,
  tauriKernel,
  tauriLatex,
  tauriLoopback,
  tauriRemoteAccess,
  tauriSandbox,
  tauriSsh,
  tauriTerminal,
  tauriUpdates,
  tauriWorkspaces,
} from '@astra/client'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { open } from '@tauri-apps/plugin-dialog'
import { openUrl } from '@tauri-apps/plugin-opener'
import { platform as osPlatform } from '@tauri-apps/plugin-os'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'

function detectPlatform(): Platform {
  if (!isTauri()) {
    // Plain browser: honour `?platform=` like the web app, otherwise guess from the user agent.
    const q = new URLSearchParams(location.search).get('platform')
    if (q === 'mac' || q === 'windows' || q === 'linux' || q === 'ios' || q === 'android') return q
    const ua = navigator.userAgent
    if (/Mac/.test(ua)) return 'mac'
    if (/Win/.test(ua)) return 'windows'
    return 'linux'
  }
  const p = osPlatform()
  if (p === 'macos') return 'mac'
  if (p === 'windows' || p === 'linux' || p === 'ios' || p === 'android') return p
  return 'linux'
}

/** Usage data goes to PostHog when the build has a key; the person can turn it off in Settings. */
function createTelemetry(platform: Platform): Telemetry {
  const key = import.meta.env.VITE_POSTHOG_KEY
  if (!key) return noTelemetry
  return new PostHogTelemetry({
    key,
    host: import.meta.env.VITE_POSTHOG_HOST,
    // No `site`: an app has no web address, so screens are `$screen` events (PostHog's app view) and no URL is sent.
    superProperties: { app: isTauri() ? 'desktop' : 'desktop-browser', platform, version: __ASTRA_VERSION__ },
    logs: {
      serviceName: platform === 'ios' || platform === 'android' ? 'astra-mobile' : 'astra-desktop',
      serviceVersion: __ASTRA_VERSION__,
      environment: import.meta.env.MODE,
    },
  })
}

const root = createRoot(document.getElementById('root')!)

// The Vite dev server (:1420) can also be opened in a plain browser, where there is no Tauri bridge
// and no local node. Fall back to an in-browser workspace (no demo data) there instead of failing on `invoke`.
if (!isTauri()) {
  console.info('Astra: not running inside the Tauri shell; using an in-browser workspace.')
  root.render(
    <StrictMode>
      <AstraApp
        client={new MockClient({ seed: starterSeed })}
        platform={detectPlatform()}
        history="hash"
        host={{ appVersion: __ASTRA_VERSION__ }}
        telemetry={createTelemetry(detectPlatform())}
      />
    </StrictMode>,
  )
} else {
  startNode()
}

const setZoom = (level: number) => void TauriClient.setZoom(level).catch(() => {})

function startNode() {
  const client = new TauriClient()
  const platform = detectPlatform()
  const desktop = platform !== 'ios' && platform !== 'android'
  const telemetry = createTelemetry(platform)
  client.ready
    .then(() => {
      const signedIn = client.info?.account ?? null
      // "Sign in to sync" signs this app in to a sync server (the one it signed in to before, else the build's
      // default, else goastra.cloud.run), then the shell restarts on that workspace. It is separate from
      // signing in with GitHub on this machine (`github` below), which only lists and clones repositories.
      const account: HostAccount = {
        server: signedIn?.server || import.meta.env.VITE_ASTRA_RELAY_URL || DEFAULT_SYNC_SERVER,
        person: signedIn?.person ?? null,
        // One click: GitHub in the system browser, then back to this window through a loopback port.
        auth: (server) =>
          new RelayAuth(
            server,
            undefined,
            tauriLoopback((url) => void openUrl(url)),
          ),
        signIn: async (server, session) => {
          telemetry.capture('signed_in', { app: 'desktop', sync: true })
          return TauriClient.signIn(server, session)
        },
      }
      // GitHub on this machine (list and clone your repositories; not a sync sign-in): desktops only.
      const github = desktop
        ? {
            ...tauriGithub(client.info?.github?.login ?? null),
            afterSignIn: () => {
              telemetry.capture('signed_in', { app: 'desktop', sync: false })
              // Reopen on your repositories, with the GitHub account loaded.
              location.hash = '#/setup/repo?source=github'
              location.reload()
            },
          }
        : undefined
      root.render(
        <StrictMode>
          <AstraApp
            client={client}
            platform={platform}
            history="hash"
            telemetry={telemetry}
            windowActions={{
              onClose: () => void TauriClient.windowAction('close'),
              onMinimize: () => void TauriClient.windowAction('minimize'),
              onMaximize: () => void TauriClient.windowAction('toggleMaximize'),
            }}
            host={{
              pickFolder: async () => {
                const picked = await open({ directory: true, multiple: false, title: 'Open a local folder' })
                return typeof picked === 'string' ? picked : null
              },
              copy: (text) => writeText(text),
              openUrl: (url) => void openUrl(url),
              setZoom: desktop ? setZoom : undefined,
              focusWindow: () => {
                const w = getCurrentWindow()
                void w
                  .unminimize()
                  .then(() => w.show())
                  .then(() => w.setFocus())
                  .catch(() => {})
              },
              account,
              // Astra Member: the shell opens Stripe's pages in the default browser, asked of the sync server
              // with this app's own session (signed in to a sync server), so there is no second sign-in on the way.
              billing: signedIn ? { ...tauriBilling(), elsewhere: true } : undefined,
              // Astra credit: the balance through the shell with this app's session, and
              // what the sync server gives a new account, asked before anyone has signed in.
              credit: {
                balance: signedIn ? () => tauriCredit().balance() : undefined,
                offer: desktop
                  ? () => creditOffer(serverBaseUrl(account.server) ?? account.server)
                  : undefined,
                // The plans and the no-card trial, said on Welcome and the sign-in page (phones sign in too).
                members: () => memberOfferOf(serverBaseUrl(account.server) ?? account.server),
              },
              // The cloud sandbox (Astra Member): asked of the sync server through the shell, with this app's
              // session. Not while this phone shows one of your computers' workspaces.
              sandbox: signedIn && !client.info?.viewing ? tauriSandbox() : undefined,
              github,
              signOut: signedIn ? () => void TauriClient.signOut() : undefined,
              // Shared workspaces: invite teammates, join theirs, switch (signed in to a sync server).
              workspaces: signedIn ? tauriWorkspaces : undefined,
              terminal: desktop ? tauriTerminal : undefined,
              files: desktop ? tauriFiles : undefined,
              latex: desktop ? tauriLatex : undefined,
              // Notebook kernels run on this machine, in the project's environment when it has one.
              kernel: desktop ? tauriKernel : undefined,
              git: desktop ? tauriGit : undefined,
              // Agent keys (a Viorant run key) go to this machine's keychain; phones run no agents.
              agentSecrets: desktop ? tauriAgentSecrets : undefined,
              // A local-only workspace syncs through the one host it is connected to: one SSH host at a time.
              ssh: desktop ? tauriSsh(!signedIn) : undefined,
              // Cloud GPUs to rent and attach over SSH; the provider keys stay in this machine's keychain.
              gpu: desktop ? tauriGpu : undefined,
              // Issue trackers in Mission Control; their keys stay in this machine's keychain too.
              issues: desktop ? tauriIssues : undefined,
              // Remote access (Astra Pro): a computer offers its workspace; a phone opens one of your computers.
              remoteAccess: tauriRemoteAccess(
                client.info?.viewing
                  ? { nodeId: client.info.viewing.nodeId, name: client.info.viewing.name }
                  : null,
              ),
              appVersion: __ASTRA_VERSION__,
              // Updating in place from GitHub releases, verified against the build's key (phones use their stores).
              updates: desktop ? tauriUpdates : undefined,
            }}
          />
        </StrictMode>,
      )
    })
    .catch((err: unknown) => {
      // The Rust core failed to start (corrupt data dir, permissions). Show why instead of a blank window.
      const el = document.getElementById('root')!
      el.textContent = `Astra could not start its local node: ${String(err)}`
      el.style.cssText =
        'padding:48px;font:14px/22px Barlow,system-ui;color:#F97066;background:#000;min-height:100vh'
    })
}
