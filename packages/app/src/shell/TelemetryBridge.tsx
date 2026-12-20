import { type PlanStatus, planStatus } from '@astra/client'
import { useRouterState } from '@tanstack/react-router'
import { useEffect } from 'react'
import {
  useAstraState,
  useClient,
  useConnectivity,
  useHost,
  usePlatform,
  useTelemetry,
  useTelemetryEnabled,
} from '../context'
import { readStored, writeStored } from '../preferences'

const ACTIVE_DAY_KEY = 'astra.telemetry.activeDay'
const PLAN_KEY = 'astra.telemetry.plan'

/** The UTC day, `2026-12-20`: a date, never a time. */
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** What this device last reported as `person`'s plan, if it reported one. */
function lastPlan(person: string): PlanStatus | null {
  try {
    const stored = JSON.parse(readStored(PLAN_KEY) ?? 'null') as {
      person?: string
      status?: PlanStatus
    } | null
    return stored?.person === person && stored.status ? stored.status : null
  } catch {
    return null
  }
}

/**
 * Reports what usage data is made of (see `@astra/client` telemetry), and renders nothing:
 *
 * - screen views, by route template, never its ids;
 * - `app_active`, at most once a day on a device: the event retention is counted on, since an app left open for a
 *   week opens once;
 * - once signed in to a sync server, who is using the app (hashed) and the plan they are on, as a person property
 *   to group cohorts by, with `trial_started` and `plan_changed` when it moves (a trial that became a paid plan,
 *   or ended).
 */
export function TelemetryBridge() {
  const telemetry = useTelemetry()
  const enabled = useTelemetryEnabled()
  const client = useClient()
  const host = useHost()
  const { layout } = usePlatform()
  const s = useAstraState()
  const me = s.me
  const { relay } = useConnectivity()
  const route = useRouterState({ select: (r) => r.matches.at(-1)?.routeId })
  const signedIn = client.kind === 'remote' || !!host.account?.person
  // The plan is the sync server's to say: before it has, a new device would report everyone as free.
  const status = signedIn && me && relay !== 'disconnected' ? planStatus(s.plans[me]) : null
  const trialEndsAt = s.plans[me]?.trialEndsAt ?? null

  useEffect(() => {
    if (enabled) telemetry.capture('app_opened', { client: client.kind, layout })
  }, [enabled, telemetry, client.kind, layout])

  useEffect(() => {
    if (!enabled) return
    const active = () => {
      if (document.visibilityState === 'hidden') return
      const today = day(Date.now())
      if (readStored(ACTIVE_DAY_KEY) === today) return
      writeStored(ACTIVE_DAY_KEY, today)
      telemetry.capture('app_active', { client: client.kind, layout })
    }
    active()
    // An app left open counts again on the day it is next looked at.
    document.addEventListener('visibilitychange', active)
    window.addEventListener('focus', active)
    return () => {
      document.removeEventListener('visibilitychange', active)
      window.removeEventListener('focus', active)
    }
  }, [enabled, telemetry, client.kind, layout])

  useEffect(() => {
    if (enabled && route) telemetry.screen(route)
  }, [enabled, telemetry, route])

  useEffect(() => {
    if (enabled && signedIn && me) telemetry.identify(me)
  }, [enabled, telemetry, signedIn, me])

  useEffect(() => {
    if (!enabled || !status || !me) return
    // The sync server puts the plan a moment after connecting: wait for it to settle before calling it a change.
    const timer = setTimeout(() => {
      const before = lastPlan(me)
      telemetry.person(
        { plan: status, ...(trialEndsAt ? { trial_ends_on: day(Date.parse(trialEndsAt)) } : {}) },
        { first_plan: status, first_seen_on: day(Date.now()) },
      )
      if (before === status) return
      writeStored(PLAN_KEY, JSON.stringify({ person: me, status }))
      if (before) telemetry.capture('plan_changed', { from: before, to: status })
      else if (status === 'trial') telemetry.capture('trial_started')
    }, 3000)
    return () => clearTimeout(timer)
  }, [enabled, telemetry, status, trialEndsAt, me])

  return null
}
