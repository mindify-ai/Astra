import { useRouterState } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useAstraState, useClient, useHost, usePlatform, useTelemetry, useTelemetryEnabled } from '../context'

/**
 * Reports screen views (the route template, never its ids) and, once signed in to a sync server, who is using the
 * app (hashed; see `@astra/client` telemetry). Renders nothing.
 */
export function TelemetryBridge() {
  const telemetry = useTelemetry()
  const enabled = useTelemetryEnabled()
  const client = useClient()
  const host = useHost()
  const { layout } = usePlatform()
  const me = useAstraState().me
  const route = useRouterState({ select: (r) => r.matches.at(-1)?.routeId })
  const signedIn = client.kind === 'remote' || !!host.account?.person

  useEffect(() => {
    if (enabled) telemetry.capture('app_opened', { client: client.kind, layout })
  }, [enabled, telemetry, client.kind, layout])

  useEffect(() => {
    if (enabled && route) telemetry.screen(route)
  }, [enabled, telemetry, route])

  useEffect(() => {
    if (enabled && signedIn && me) telemetry.identify(me)
  }, [enabled, telemetry, signedIn, me])

  return null
}
