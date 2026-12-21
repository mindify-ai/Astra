import type { AstraClient } from './store'
import type { OpBody } from './types'

// Product telemetry (PostHog). Opt-out per device from Settings; never sent when a build has no key.
//
// What is sent: event names, the route *template* (`/missions/$missionId`, never an id), the platform, the app
// version, counts and enum values (a mission's mode, a command's type), and uncaught errors (type, message, stack).
// On the web, events also carry the site's own address with the route template as its path
// (`https://goastra.cloud.run/missions/$missionId`), which is what PostHog's Web analytics counts pages by.
// What is never sent: code, diffs, goals, messages, file or repository names, the address actually open (its ids,
// query or referrer), names, emails or keys. A signed-in person is identified by a SHA-256 of their Astra person id,
// so events can be grouped per person without saying who they are.

export type TelemetryValue = string | number | boolean | null
export type TelemetryProps = Readonly<Record<string, TelemetryValue>>
export type TelemetryLogLevel = 'info' | 'warn' | 'error'

export interface Telemetry {
  /** True when this build can send telemetry (a PostHog project key is configured). */
  readonly available: boolean
  /** The person's choice on this device; false when not available. */
  enabled(): boolean
  setEnabled(on: boolean): void
  /** Notifies when `enabled()` changes (for `useSyncExternalStore`). */
  subscribe(listener: () => void): () => void
  capture(event: string, props?: TelemetryProps): void
  /** A structured log line to PostHog Logs (names and enums only, never content). Absent where logs aren't sent. */
  log?(level: TelemetryLogLevel, body: string, props?: TelemetryProps): void
  /** A screen view (`$pageview` on the web, `$screen` in the apps); `route` is a route template, never a path. */
  screen(route: string): void
  /** Ties later events to a signed-in person (hashed). */
  identify(personId: string): void
  /**
   * What is known about the signed-in person, for cohorts: enums and dates only (their plan, the day they were
   * first seen). `once` keeps the first value it was given.
   */
  person(set: TelemetryProps, once?: TelemetryProps): void
  /** Forgets the identity on this device (sign out). */
  reset(): void
}

/** No telemetry: tests, previews, and builds without a key. */
export const noTelemetry: Telemetry = {
  available: false,
  enabled: () => false,
  setEnabled: () => {},
  subscribe: () => () => {},
  capture: () => {},
  screen: () => {},
  identify: () => {},
  person: () => {},
  reset: () => {},
}

const CONSENT_KEY = 'astra.telemetry'

/** The stored choice; with none, on unless the browser asks not to be tracked (DNT or GPC). */
export function telemetryConsent(): boolean {
  try {
    const v = localStorage.getItem(CONSENT_KEY)
    if (v === 'on') return true
    if (v === 'off') return false
  } catch {
    /* storage blocked: fall through to the browser's signal */
  }
  if (typeof navigator === 'undefined') return true
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
  return !(nav.doNotTrack === '1' || nav.globalPrivacyControl === true)
}

function storeConsent(on: boolean): void {
  try {
    localStorage.setItem(CONSENT_KEY, on ? 'on' : 'off')
  } catch {
    /* storage blocked: the choice lasts for this session */
  }
}

/** A pseudonymous id for a person: hex SHA-256 of `astra:<id>`, truncated to 32 characters. */
export async function hashedPersonId(personId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`astra:${personId}`))
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The slice of posthog-js this module uses; tests pass a fake. */
export interface PostHogLike {
  init(key: string, config: Record<string, unknown>): unknown
  capture(event: string, props?: Record<string, unknown>): unknown
  register(props: Record<string, unknown>): unknown
  /** PostHog Logs: structured records with a severity (posthog-js 1.368+). */
  logger?: Record<TelemetryLogLevel, (body: string, attributes?: Record<string, unknown>) => unknown>
  identify(id: string): unknown
  setPersonProperties(set?: Record<string, unknown>, once?: Record<string, unknown>): unknown
  reset(): unknown
  opt_in_capturing(): unknown
  opt_out_capturing(): unknown
}

export interface PostHogOptions {
  /** The project API key (public, write-only: safe to ship in an app). */
  key: string
  /** Ingestion host; defaults to PostHog Cloud US. */
  host?: string
  /**
   * The web origin the app is served from (`https://goastra.cloud.run`). Set, screens are `$pageview` events whose
   * address is this origin plus the route template, so PostHog's Web analytics has pages, entry paths and bounce
   * rate; every other event carries the same address. Unset (desktop and phone apps), screens are `$screen` events
   * and no address is sent at all.
   */
  site?: string
  /** Sent with every event: `app` (web, desktop), `platform`, `version`. */
  superProperties?: TelemetryProps
  /** PostHog Logs resource identity; only `telemetry.log` lines are sent. */
  logs?: { serviceName?: string; serviceVersion?: string; environment?: string }
  /** Loads the SDK; defaults to the bundle that never loads external scripts. */
  load?: () => Promise<PostHogLike>
}

const DEFAULT_HOST = 'https://us.i.posthog.com'

/** URL-ish properties posthog-js adds on its own: they would carry ids and hosts, so they are dropped. */
const DENYLIST = [
  '$current_url',
  '$pathname',
  '$host',
  '$referrer',
  '$referring_domain',
  '$initial_current_url',
  '$initial_pathname',
  '$initial_host',
  '$initial_referrer',
  '$initial_referring_domain',
  '$session_entry_url',
  '$session_entry_host',
  '$session_entry_pathname',
  '$session_entry_referrer',
  '$session_entry_referring_domain',
]

/**
 * Any property naming a URL, host, path or referrer, caught by pattern so new SDK fields are dropped too; and the
 * page `title` the SDK adds to `$pageview`, which could one day name what is open.
 */
const URLISH = /(url|host|pathname|referr|referring|search_engine|utm_|gclid|fbclid)|^title$/i

/** The address an event is reported at: the site's origin with the route template as its path. */
export interface PageAddress {
  readonly $current_url: string
  readonly $host: string
  readonly $pathname: string
}

/** The address for `route` on `site`, or null when the site isn't an http(s) origin. */
export function pageAddress(site: string, route: string): PageAddress | null {
  try {
    const u = new URL(site)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    const path = route.startsWith('/') ? route : `/${route}`
    return { $current_url: `${u.origin}${path}`, $host: u.host, $pathname: path }
  } catch {
    return null
  }
}

/**
 * Drops URL-ish properties from an event (and from the person properties it sets), whatever the SDK added. With a
 * `page`, the event is then reported at that address instead: the route template, never the address actually open.
 */
export function scrubEvent<
  T extends { properties?: Record<string, unknown>; $set?: unknown; $set_once?: unknown },
>(event: T | null, page: PageAddress | null = null): T | null {
  if (!event) return event
  const clean = (o: unknown) => {
    if (!o || typeof o !== 'object') return o
    return Object.fromEntries(Object.entries(o as Record<string, unknown>).filter(([k]) => !URLISH.test(k)))
  }
  const properties = clean(event.properties) as Record<string, unknown> | undefined
  if (properties) {
    for (const k of ['$set', '$set_once']) if (k in properties) properties[k] = clean(properties[k])
    if (page) Object.assign(properties, page)
  }
  return {
    ...event,
    properties,
    ...('$set' in event ? { $set: clean(event.$set) } : {}),
    ...('$set_once' in event ? { $set_once: clean(event.$set_once) } : {}),
  }
}

const loadPostHog = async (): Promise<PostHogLike> => {
  const mod = await import('posthog-js/no-external')
  return mod.default as unknown as PostHogLike
}

/**
 * PostHog behind the `Telemetry` interface. The SDK loads lazily on the first event the person allows, so a
 * device that opted out never downloads or starts it. Events before it loads are queued; if it can't load
 * (offline, blocked), they are dropped and the app carries on.
 */
export class PostHogTelemetry implements Telemetry {
  readonly available = true
  private on: boolean
  private listeners = new Set<() => void>()
  private client: PostHogLike | null = null
  private loading: Promise<PostHogLike | null> | null = null
  private queue: ((ph: PostHogLike) => void)[] = []
  private identified: string | null = null
  /** Settles once the person is identified, so what is said about them lands on their profile. */
  private identifying: Promise<void> = Promise.resolve()
  /** Where events are reported on the web: the last screen's route template on the site. */
  private page: PageAddress | null = null

  constructor(private readonly opts: PostHogOptions) {
    this.on = telemetryConsent()
  }

  enabled = (): boolean => this.on

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setEnabled(on: boolean): void {
    if (on === this.on) return
    // Record the opt-out while still allowed, so the decision itself is counted once.
    if (!on) this.capture('telemetry_disabled')
    this.on = on
    storeConsent(on)
    for (const l of this.listeners) l()
    if (this.client) {
      if (on) this.client.opt_in_capturing()
      else this.client.opt_out_capturing()
    }
    if (on) this.capture('telemetry_enabled')
  }

  capture(event: string, props: TelemetryProps = {}): void {
    this.run((ph) => ph.capture(event, { ...props }))
  }

  log(level: TelemetryLogLevel, body: string, props: TelemetryProps = {}): void {
    this.run((ph) => ph.logger?.[level](body, { ...props }))
  }

  screen(route: string): void {
    const page = this.opts.site ? pageAddress(this.opts.site, route) : null
    if (page) {
      this.run((ph) => {
        // Set as the event is sent, so an event queued before this screen keeps the address it was made on.
        this.page = page
        ph.capture('$pageview', { route, ...page })
      })
    } else {
      this.run((ph) => ph.capture('$screen', { $screen_name: route, route }))
    }
  }

  /** `before_send`: scrubs every event and reports it at the current screen's address (web only). */
  private beforeSend = <T extends { properties?: Record<string, unknown> }>(event: T | null): T | null =>
    scrubEvent(event, this.page)

  identify(personId: string): void {
    if (!this.on || this.identified === personId) return
    this.identified = personId
    this.identifying = hashedPersonId(personId).then(
      (id) => this.run((ph) => ph.identify(id)),
      () => {
        /* no WebCrypto: stay anonymous */
      },
    )
  }

  person(set: TelemetryProps, once: TelemetryProps = {}): void {
    // Only someone signed in has a profile: an anonymous device stays a device.
    const who = this.identified
    if (!this.on || who === null) return
    void this.identifying.then(() => {
      if (this.identified === who) this.run((ph) => ph.setPersonProperties({ ...set }, { ...once }))
    })
  }

  reset(): void {
    this.identified = null
    this.identifying = Promise.resolve()
    this.client?.reset()
  }

  private run(fn: (ph: PostHogLike) => void): void {
    if (!this.on) return
    if (this.client) {
      try {
        fn(this.client)
      } catch {
        /* telemetry never breaks the app */
      }
      return
    }
    if (this.queue.length < 100) this.queue.push(fn)
    void this.start()
  }

  private start(): Promise<PostHogLike | null> {
    this.loading ??= (this.opts.load ?? loadPostHog)()
      .then((ph) => {
        ph.init(this.opts.key, {
          api_host: this.opts.host || DEFAULT_HOST,
          // Only the events this module sends: no DOM autocapture, replay, surveys or remote scripts.
          autocapture: false,
          rageclick: false,
          // Screen views are sent by `screen` with the route template, never the address actually open. On the
          // web, leaving a page is counted too (bounce rate, time on page), reported at the same template.
          capture_pageview: false,
          capture_pageleave: !!this.opts.site,
          capture_dead_clicks: false,
          // Uncaught errors and unhandled promise rejections, through the SDK's own global handlers (set up once, here).
          capture_exceptions: {
            capture_unhandled_errors: true,
            capture_unhandled_rejections: true,
            capture_console_errors: false,
          },
          capture_performance: false,
          disable_session_recording: true,
          disable_surveys: true,
          disable_product_tours: true,
          disable_conversations: true,
          disable_web_experiments: true,
          disable_external_dependency_loading: true,
          advanced_disable_flags: true,
          mask_all_text: true,
          mask_all_element_attributes: true,
          save_referrer: false,
          property_denylist: DENYLIST,
          before_send: this.beforeSend,
          person_profiles: 'identified_only',
          persistence: 'localStorage',
          ip: false,
          // Logs: the console is never captured (no `captureConsoleLogs`), only lines sent through `log`.
          ...(this.opts.logs ? { logs: this.opts.logs } : {}),
        })
        if (this.opts.superProperties) ph.register({ ...this.opts.superProperties })
        if (!this.on) ph.opt_out_capturing()
        this.client = ph
        const queued = this.queue
        this.queue = []
        for (const fn of queued) this.run(fn)
        return ph
      })
      .catch(() => {
        this.queue = []
        return null
      })
    return this.loading
  }
}

/** Collects events in memory (tests). */
export class MemoryTelemetry implements Telemetry {
  readonly available = true
  readonly events: { event: string; props: TelemetryProps }[] = []
  identity: string | null = null
  /** What `person` was told, merged: `once` keeps its first values. */
  profile: { set: Record<string, TelemetryValue>; once: Record<string, TelemetryValue> } = {
    set: {},
    once: {},
  }
  private on: boolean
  private listeners = new Set<() => void>()

  constructor(on = true) {
    this.on = on
  }

  enabled = (): boolean => this.on
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  setEnabled(on: boolean): void {
    this.on = on
    for (const l of this.listeners) l()
  }
  capture(event: string, props: TelemetryProps = {}): void {
    if (this.on) this.events.push({ event, props })
  }
  screen(route: string): void {
    this.capture('$screen', { route })
  }
  identify(personId: string): void {
    if (this.on) this.identity = personId
  }
  person(set: TelemetryProps, once: TelemetryProps = {}): void {
    if (!this.on || this.identity === null) return
    this.profile = { set: { ...this.profile.set, ...set }, once: { ...once, ...this.profile.once } }
  }
  reset(): void {
    this.identity = null
    this.profile = { set: {}, once: {} }
  }
}

/** The telemetry events an op stands for: names and enums only, never its content. */
export function opEvents(body: OpBody): { event: string; props: TelemetryProps }[] {
  switch (body.type) {
    case 'put': {
      const e = body.entity
      if (e.kind === 'mission') return [{ event: 'mission_created', props: { mode: e.mode } }]
      if (e.kind === 'message' && e.author.type === 'person')
        return [{ event: 'message_sent', props: { side: e.side !== null } }]
      return []
    }
    case 'command':
      return [{ event: 'command_sent', props: { command: body.command.type } }]
    default:
      return []
  }
}

/**
 * The same client, with each submitted op reported to `telemetry` (see `opEvents`). Everything else passes
 * straight through, including `instanceof` checks and the client's own methods.
 */
export function instrumentClient<C extends AstraClient>(client: C, telemetry: Telemetry): C {
  if (!telemetry.available) return client
  const submit = (bodies: OpBody[]) => {
    const result = client.submit(bodies)
    if (telemetry.enabled())
      for (const b of bodies) for (const { event, props } of opEvents(b)) telemetry.capture(event, props)
    return result
  }
  // Bound once per method, so `client.subscribe` stays the same function (useSyncExternalStore relies on it).
  const bound = new Map<PropertyKey, unknown>()
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'submit') return submit
      const v = Reflect.get(target, prop, receiver)
      if (typeof v !== 'function') return v
      let b = bound.get(prop) as { fn: unknown; bound: unknown } | undefined
      if (!b || b.fn !== v) {
        b = { fn: v, bound: v.bind(target) }
        bound.set(prop, b)
      }
      return b.bound
    },
  })
}
