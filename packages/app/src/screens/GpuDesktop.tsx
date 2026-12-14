import {
  DESKTOP_PORT,
  type DesktopView,
  type GpuDesktopRoute,
  type GpuInstance,
  type GpuProvider,
  gpuDesktopRoutes,
  gpuProviderInfo,
  sshDenied,
} from '@astra/client'
import {
  ArrowLeftIcon,
  Button,
  ExternalIcon,
  PopOutIcon,
  ReloadIcon,
  Spec,
  Status,
  type Tone,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useHost } from '../context'
import { sandboxFor } from '../shared/browser'
import { allInstances, type GpuApi, type Load, useGpu } from '../shared/gpu'
import { SshDeniedHelp } from '../shared/sshHelp'
import { AppHeader, Page } from '../shell/AppHeader'
import { gpuLabel, Toggles } from './Gpu'

/**
 * What the streamed desktop may do in its frame: the browser sandbox's own set (never this app's origin), plus
 * pointer lock, which a 3D viewport needs to turn the camera.
 */
export const desktopSandbox = (url: string) => `${sandboxFor(url)} allow-pointer-lock`

/** Features the stream uses: hardware-decoded video with sound, gamepads, the clipboard and full screen. */
export const DESKTOP_ALLOW = 'autoplay; fullscreen; gamepad; clipboard-read; clipboard-write; keyboard-map'

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

type RouteKind = GpuDesktopRoute['kind']

const routeLabel: Record<RouteKind, string> = { tunnel: 'SSH tunnel', web: 'Provider address' }

/** The page the viewer shows, once it knows one. */
function pageOf(route: GpuDesktopRoute | undefined, tunnel: Load<DesktopView>): string | null {
  if (!route) return null
  if (route.kind === 'web') return route.url
  return tunnel.kind === 'ready' && tunnel.value.ready ? tunnel.value.url : null
}

/** The status line: a dot and a word, as everywhere. */
function statusOf(
  instance: GpuInstance | undefined,
  route: GpuDesktopRoute | undefined,
  tunnel: Load<DesktopView>,
): { tone: Tone; label: string } {
  if (!instance) return { tone: 'idle', label: 'Not found' }
  if (instance.state !== 'running') return { tone: 'working', label: 'Machine not running' }
  if (!route) return { tone: 'idle', label: 'No address yet' }
  if (route.kind === 'web') return { tone: 'success', label: 'Streaming' }
  switch (tunnel.kind) {
    case 'idle':
    case 'loading':
      return { tone: 'working', label: 'Connecting' }
    case 'error':
      return { tone: 'danger', label: 'Could not connect' }
    case 'ready':
      return tunnel.value.ready
        ? { tone: 'success', label: 'Streaming' }
        : { tone: 'needsYou', label: 'Desktop not answering' }
  }
}

/**
 * A rented machine's desktop, streamed into the app: the Selkies web client the machine serves (NVENC video at
 * up to 240 fps over WebSockets), in a frame that takes the keyboard, mouse, pointer lock, gamepads and the
 * clipboard. It reaches the desktop through an SSH port forward the desktop app opens, or the address the
 * provider publishes the port at.
 */
export function GpuDesktop({ provider, id }: { provider: GpuProvider; id: string }) {
  const gpu = useGpu()
  const activate = gpu?.activate
  useEffect(() => activate?.(), [activate])

  return (
    <Page className="h-dvh" header={<AppHeader nav={null} />}>
      {gpu ? (
        <Viewer gpu={gpu} provider={provider} id={id} />
      ) : (
        <main className="flex flex-col gap-4 p-8">
          <p className="m-0 max-w-[640px]">
            The desktop viewer runs in the desktop app, which opens the SSH tunnel to the machine.
          </p>
          <BackLink />
        </main>
      )}
    </Page>
  )
}

function BackLink() {
  return (
    <Link
      to="/gpu"
      className="flex shrink-0 items-center gap-2 font-mono text-spec uppercase text-ink-muted no-underline hover:text-ink"
    >
      <ArrowLeftIcon size={14} />
      GPU compute
    </Link>
  )
}

function Viewer({ gpu, provider, id }: { gpu: GpuApi; provider: GpuProvider; id: string }) {
  const host = useHost()
  const instance = allInstances(gpu).find((m) => m.provider === provider && m.id === id)
  const routes = instance ? gpuDesktopRoutes(instance, DESKTOP_PORT) : []
  const [picked, setPicked] = useState<RouteKind | null>(null)
  const route = routes.find((r) => r.kind === picked) ?? routes[0]
  const [tunnel, setTunnel] = useState<Load<DesktopView>>({ kind: 'idle' })
  /** Bumped to load the page again (and to ask a tunnel's desktop again whether it answers). */
  const [attempt, setAttempt] = useState(0)
  const stage = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)

  const destination = route?.kind === 'tunnel' ? route.destination : null
  const openDesktop = gpu.openDesktop
  const closeDesktop = gpu.closeDesktop
  /** The destination the viewer wants now, and the forwards it opened for it. */
  const wanted = useRef<string | null>(null)
  wanted.current = destination
  const opened = useRef(new Map<string, string>())

  // The forward lasts while the viewer shows this destination: leaving the screen, or switching to the
  // provider's address, closes it. Trying again keeps it and only asks the desktop again.
  useEffect(() => {
    if (!destination) return
    const forwards = opened.current
    return () => {
      const id = forwards.get(destination)
      forwards.delete(destination)
      if (id) void closeDesktop(id)
    }
  }, [destination, closeDesktop])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` asks again
  useEffect(() => {
    if (!destination) {
      setTunnel({ kind: 'idle' })
      return
    }
    let live = true
    setTunnel((t) => (t.kind === 'ready' ? t : { kind: 'loading' }))
    openDesktop({ destination, port: DESKTOP_PORT, rented: true }).then(
      (view) => {
        if (wanted.current !== destination) {
          // The viewer moved on while ssh was connecting.
          void closeDesktop(view.id)
          return
        }
        opened.current.set(destination, view.id)
        if (live) setTunnel({ kind: 'ready', value: view })
      },
      (e) => {
        if (live)
          setTunnel({ kind: 'error', message: message(e, 'The machine could not be reached over SSH.') })
      },
    )
    return () => {
      live = false
    }
  }, [destination, attempt, openDesktop, closeDesktop])

  const page = pageOf(route, tunnel)
  const { tone, label } = statusOf(instance, route, tunnel)

  const fullScreen = useCallback(() => {
    void stage.current?.requestFullscreen?.().catch(() => undefined)
  }, [])

  return (
    <main className="flex min-h-0 grow flex-col">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2">
        <BackLink />
        <h1 className="m-0 font-mono text-data font-normal">{instance?.name ?? id}</h1>
        {instance ? (
          <Spec>
            {[
              gpuProviderInfo[instance.provider].name.toUpperCase(),
              gpuLabel(instance),
              instance.region,
            ].join(' · ')}
          </Spec>
        ) : null}
        <span role="status">
          <Status tone={tone}>{label}</Status>
        </span>
        <span className="grow" />
        {routes.length > 1 && route ? (
          <Toggles
            label="Connect through"
            options={routes.map((r) => ({ value: r.kind, label: routeLabel[r.kind] }))}
            value={route.kind}
            onChange={setPicked}
          />
        ) : null}
        <span className="flex items-center gap-1">
          <Button
            variant="text"
            size="sm"
            aria-label="Reload the desktop"
            title="Reload the stream (and check the desktop answers)"
            disabled={!route}
            onClick={() => setAttempt((n) => n + 1)}
          >
            <ReloadIcon size={14} />
          </Button>
          <Button
            variant="text"
            size="sm"
            aria-label="Full screen"
            title="Full screen: Esc leaves it"
            disabled={!page}
            onClick={fullScreen}
          >
            <PopOutIcon size={14} />
          </Button>
          {host.openUrl && page ? (
            <Button
              variant="text"
              size="sm"
              aria-label="Open in browser"
              title="Open the stream in your browser"
              onClick={() => host.openUrl?.(page)}
            >
              <ExternalIcon size={14} />
            </Button>
          ) : null}
        </span>
      </div>
      <div ref={stage} className="relative min-h-0 grow bg-surface-sunken">
        {page ? (
          <iframe
            key={`${page}#${attempt}`}
            ref={frame}
            title={`Desktop of ${instance?.name ?? id}`}
            src={page}
            sandbox={desktopSandbox(page)}
            allow={DESKTOP_ALLOW}
            allowFullScreen
            onLoad={() => frame.current?.focus()}
            className="absolute inset-0 block size-full border-0"
          />
        ) : (
          <Notice
            instance={instance}
            route={route}
            tunnel={tunnel}
            onRetry={() => setAttempt((n) => n + 1)}
          />
        )}
      </div>
      <Spec as="p" className="m-0 border-t border-line px-4 py-1">
        Click the desktop to give it the keyboard and mouse. Frame rate, bitrate and encoder are in the
        stream's own side menu.
        {route?.kind === 'web' ? ' At the provider address the desktop asks for its own login (PASSWD).' : ''}
      </Spec>
    </main>
  )
}

/** Why there is no stream to show yet, and what to do about it. */
function Notice({
  instance,
  route,
  tunnel,
  onRetry,
}: {
  instance: GpuInstance | undefined
  route: GpuDesktopRoute | undefined
  tunnel: Load<DesktopView>
  onRetry: () => void
}) {
  let text: string
  let retry = false
  let denied: string | null = null
  if (!instance) text = 'This machine is not among your machines. It may have been terminated.'
  else if (instance.state !== 'running')
    text = 'The machine is not running. Its desktop opens here once it is, and has an address.'
  else if (!route) text = 'The machine has no SSH address or published desktop port yet.'
  else if (tunnel.kind === 'error') {
    text = tunnel.message
    retry = true
    if (route.kind === 'tunnel' && sshDenied(tunnel.message)) denied = route.destination
  } else if (tunnel.kind === 'ready' && !tunnel.value.ready) {
    text = `The tunnel is open, but nothing answers on port ${DESKTOP_PORT} yet. A new machine takes a minute or two to start its desktop. A machine only has one if its image serves it there: the Astra game-dev image does, an ordinary CUDA image does not.`
    retry = true
  } else text = 'Opening an SSH tunnel to the machine.'
  return (
    <div className="absolute inset-0 flex items-center justify-center p-8">
      <div className="flex max-w-[720px] flex-col items-start gap-4 border border-line bg-surface p-6">
        <p className={denied ? 'm-0 text-danger' : 'm-0'}>{text}</p>
        {denied && instance ? <SshDeniedHelp destination={denied} provider={instance.provider} /> : null}
        {retry ? (
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </div>
    </div>
  )
}
