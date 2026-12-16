import type { AstraClient, Telemetry } from '@astra/client'
import type { WindowActions } from '@astra/ui'
import { RouterProvider } from '@tanstack/react-router'
import { useMemo } from 'react'
import { AstraProvider, type HostCapabilities, type Platform } from './context'
import type { ExtensionsConfig } from './extensions'
import { createAstraRouter, type HistoryKind } from './router'

export interface AstraAppProps {
  client: AstraClient
  platform: Platform
  history?: HistoryKind
  windowActions?: WindowActions
  host?: HostCapabilities
  /** Usage events (PostHog); none when omitted. */
  telemetry?: Telemetry
  /** Where extensions are kept and installed from; IndexedDB and open-vsx.org when omitted. */
  extensions?: ExtensionsConfig
}

/** The whole Astra UI. Desktop (Tauri), phones (Tauri mobile) and the web SaaS all mount this. */
export function AstraApp({
  client,
  platform,
  history = 'browser',
  windowActions,
  host,
  telemetry,
  extensions,
}: AstraAppProps) {
  const router = useMemo(() => createAstraRouter(history), [history])
  return (
    <AstraProvider
      client={client}
      platform={platform}
      windowActions={windowActions}
      host={host}
      telemetry={telemetry}
      extensions={extensions}
    >
      <RouterProvider router={router} />
    </AstraProvider>
  )
}
