// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockClient } from '../src/mock'
import { demoSeed } from '../src/seed'
import {
  hashedPersonId,
  instrumentClient,
  MemoryTelemetry,
  noTelemetry,
  opEvents,
  type PostHogLike,
  PostHogTelemetry,
  pageAddress,
  scrubEvent,
  telemetryConsent,
} from '../src/telemetry'
import type { Message, Mission } from '../src/types'

class FakePostHog implements PostHogLike {
  calls: [string, ...unknown[]][] = []
  config: Record<string, unknown> | null = null
  init(key: string, config: Record<string, unknown>) {
    this.config = config
    this.calls.push(['init', key])
  }
  capture(event: string, props?: Record<string, unknown>) {
    this.calls.push(['capture', event, props])
  }
  register(props: Record<string, unknown>) {
    this.calls.push(['register', props])
  }
  identify(id: string) {
    this.calls.push(['identify', id])
  }
  setPersonProperties(set?: Record<string, unknown>, once?: Record<string, unknown>) {
    this.calls.push(['person', set, once])
  }
  reset() {
    this.calls.push(['reset'])
  }
  opt_in_capturing() {
    this.calls.push(['opt_in'])
  }
  opt_out_capturing() {
    this.calls.push(['opt_out'])
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('telemetry consent', () => {
  it('defaults on, follows the stored choice, and honours Do Not Track', () => {
    expect(telemetryConsent()).toBe(true)
    localStorage.setItem('astra.telemetry', 'off')
    expect(telemetryConsent()).toBe(false)
    localStorage.removeItem('astra.telemetry')
    Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true })
    expect(telemetryConsent()).toBe(false)
    localStorage.setItem('astra.telemetry', 'on')
    expect(telemetryConsent()).toBe(true)
    Object.defineProperty(navigator, 'doNotTrack', { value: null, configurable: true })
  })
})

describe('PostHogTelemetry', () => {
  it('loads the SDK lazily, with only the events it sends, and flushes the queue', async () => {
    const ph = new FakePostHog()
    let loads = 0
    const t = new PostHogTelemetry({
      key: 'phc_test',
      superProperties: { app: 'web', version: '1.0.0' },
      load: async () => {
        loads += 1
        return ph
      },
    })
    expect(loads).toBe(0)
    t.capture('one', { n: 1 })
    t.screen('/missions/$missionId')
    await flush()
    expect(loads).toBe(1)
    expect(ph.config).toMatchObject({
      api_host: 'https://us.i.posthog.com',
      autocapture: false,
      capture_pageview: false,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
      person_profiles: 'identified_only',
      ip: false,
    })
    expect(ph.config?.property_denylist).toContain('$current_url')
    expect(ph.config?.capture_pageleave).toBe(false)
    expect(ph.calls).toEqual([
      ['init', 'phc_test'],
      ['register', { app: 'web', version: '1.0.0' }],
      ['capture', 'one', { n: 1 }],
      ['capture', '$screen', { $screen_name: '/missions/$missionId', route: '/missions/$missionId' }],
    ])
    // An app has no web address: nothing URL-ish survives, and none is added.
    const send = ph.config?.before_send as (e: unknown) => { properties: Record<string, unknown> }
    const sent = send({ event: 'x', properties: { $current_url: 'tauri://localhost/#/missions/m-1', n: 1 } })
    expect(sent.properties).toEqual({ n: 1 })
  })

  it('on the web, sends screens as pageviews at the route template, and reports every event there', async () => {
    const ph = new FakePostHog()
    const t = new PostHogTelemetry({ key: 'k', site: 'https://goastra.cloud.run', load: async () => ph })
    t.screen('/missions/$missionId')
    await flush()
    expect(ph.config?.capture_pageview).toBe(false)
    expect(ph.config?.capture_pageleave).toBe(true)
    expect(ph.calls.at(-1)).toEqual([
      'capture',
      '$pageview',
      {
        route: '/missions/$missionId',
        $current_url: 'https://goastra.cloud.run/missions/$missionId',
        $host: 'goastra.cloud.run',
        $pathname: '/missions/$missionId',
      },
    ])
    // What the SDK adds on its own (the address actually open, the referrer, the page title) is replaced.
    const send = ph.config?.before_send as (e: unknown) => { properties: Record<string, unknown> }
    const sent = send({
      event: '$pageleave',
      properties: {
        $current_url: 'https://goastra.cloud.run/missions/m-1?x=1',
        $pathname: '/missions/m-1',
        $referrer: 'https://github.com/acme/secret',
        title: 'Secret mission',
        $session_id: 's',
      },
    })
    expect(sent.properties).toEqual({
      $session_id: 's',
      $current_url: 'https://goastra.cloud.run/missions/$missionId',
      $host: 'goastra.cloud.run',
      $pathname: '/missions/$missionId',
    })
    expect(JSON.stringify(sent)).not.toMatch(/m-1|github|Secret/)
  })

  it('never loads the SDK on a device that opted out', async () => {
    localStorage.setItem('astra.telemetry', 'off')
    let loads = 0
    const t = new PostHogTelemetry({
      key: 'k',
      load: async () => {
        loads += 1
        return new FakePostHog()
      },
    })
    t.capture('x')
    t.identify('p-1')
    await flush()
    expect(loads).toBe(0)
    expect(t.enabled()).toBe(false)
  })

  it('opting out records the choice once, stores it, and stops capturing', async () => {
    const ph = new FakePostHog()
    const t = new PostHogTelemetry({ key: 'k', load: async () => ph })
    let notified = 0
    t.subscribe(() => {
      notified += 1
    })
    t.capture('before')
    await flush()
    t.setEnabled(false)
    t.capture('after')
    await flush()
    expect(localStorage.getItem('astra.telemetry')).toBe('off')
    expect(notified).toBe(1)
    const events = ph.calls.filter((c) => c[0] === 'capture').map((c) => c[1])
    expect(events).toEqual(['before', 'telemetry_disabled'])
    expect(ph.calls.at(-1)).toEqual(['opt_out'])
  })

  it('identifies a person by a hash of their id, never the id itself', async () => {
    const ph = new FakePostHog()
    const t = new PostHogTelemetry({ key: 'k', load: async () => ph })
    t.identify('p-mark')
    // The id is hashed first, which takes as long as the machine takes: wait for the call, not for two ticks.
    const id = await vi.waitFor(() => {
      const call = ph.calls.find((c) => c[0] === 'identify')
      if (!call) throw new Error('not identified yet')
      return call[1]
    })
    expect(id).toBe(await hashedPersonId('p-mark'))
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(String(id)).not.toContain('mark')
  })

  it('says what plan a signed-in person is on, after identifying them, and nothing about an anonymous device', async () => {
    const ph = new FakePostHog()
    const t = new PostHogTelemetry({ key: 'k', load: async () => ph })
    // Nobody is signed in: a device has no profile to put a plan on.
    t.person({ plan: 'free' })
    await flush()
    expect(ph.calls.some((c) => c[0] === 'person')).toBe(false)

    t.identify('p-mark')
    t.person({ plan: 'trial' }, { first_plan: 'trial', first_seen_on: '2026-12-20' })
    await vi.waitFor(() => {
      if (!ph.calls.some((c) => c[0] === 'person')) throw new Error('not yet')
    })
    const names = ph.calls.map((c) => c[0])
    expect(names.indexOf('identify')).toBeLessThan(names.indexOf('person'))
    expect(ph.calls.find((c) => c[0] === 'person')).toEqual([
      'person',
      { plan: 'trial' },
      { first_plan: 'trial', first_seen_on: '2026-12-20' },
    ])

    // Signed out: the next person's plan is not put on this one.
    t.reset()
    t.person({ plan: 'pro' })
    await flush()
    expect(ph.calls.filter((c) => c[0] === 'person')).toHaveLength(1)
  })

  it('drops events when the SDK cannot load', async () => {
    const t = new PostHogTelemetry({ key: 'k', load: () => Promise.reject(new Error('offline')) })
    t.capture('x')
    await flush()
    expect(() => t.capture('y')).not.toThrow()
  })
})

describe('scrubEvent', () => {
  it('drops every URL, host, path and referrer property, including ones the SDK adds later', () => {
    const e = scrubEvent({
      event: '$screen',
      properties: {
        route: '/missions/$missionId',
        $current_url: 'https://app.example.com/missions/m-1',
        $session_entry_url: 'https://app.example.com/missions/m-1',
        $session_entry_pathname: '/missions/m-1',
        $session_entry_host: 'app.example.com',
        $some_future_url: 'x',
        $referrer: 'https://github.com',
        $browser: 'Chrome',
        $set: { $initial_current_url: 'x', $browser: 'Chrome' },
      },
      $set_once: { $initial_pathname: '/missions/m-1', $initial_os: 'Mac' },
    })
    expect(e?.properties).toEqual({
      route: '/missions/$missionId',
      $browser: 'Chrome',
      $set: { $browser: 'Chrome' },
    })
    expect(e?.$set_once).toEqual({ $initial_os: 'Mac' })
    expect(JSON.stringify(e)).not.toContain('m-1')
    expect(scrubEvent(null)).toBeNull()
  })

  it('reports an event at the given address instead', () => {
    const page = pageAddress('https://goastra.cloud.run/', '/settings')
    const e = scrubEvent(
      { event: '$exception', properties: { $current_url: 'https://x/settings?token=t' } },
      page,
    )
    expect(e?.properties).toEqual({
      $current_url: 'https://goastra.cloud.run/settings',
      $host: 'goastra.cloud.run',
      $pathname: '/settings',
    })
  })
})

describe('pageAddress', () => {
  it('joins an http(s) origin and a route template, and refuses anything else', () => {
    expect(pageAddress('http://localhost:5173', 'missions')).toEqual({
      $current_url: 'http://localhost:5173/missions',
      $host: 'localhost:5173',
      $pathname: '/missions',
    })
    expect(pageAddress('tauri://localhost', '/')).toBeNull()
    expect(pageAddress('not a url', '/')).toBeNull()
  })
})

describe('opEvents', () => {
  it('reports names and enums, never content', () => {
    const mission = { kind: 'mission', mode: 'race', goal: 'secret goal', title: 'Secret' } as Mission
    expect(opEvents({ type: 'put', entity: mission })).toEqual([
      { event: 'mission_created', props: { mode: 'race' } },
    ])
    const message = {
      kind: 'message',
      author: { type: 'person', personId: 'p' },
      body: 'secret text',
      side: null,
    } as unknown as Message
    expect(opEvents({ type: 'put', entity: message })).toEqual([
      { event: 'message_sent', props: { side: false } },
    ])
    const send = opEvents({
      type: 'command',
      node: 'n',
      command: { type: 'sendMessage', missionId: 'm', to: null, body: 'secret text', side: null },
    })
    expect(send).toEqual([{ event: 'command_sent', props: { command: 'sendMessage' } }])
    expect(JSON.stringify(send)).not.toContain('secret')
  })
})

describe('instrumentClient', () => {
  it('reports submitted ops and passes everything else through', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const t = new MemoryTelemetry()
    const wrapped = instrumentClient(client, t)
    expect(wrapped).toBeInstanceOf(MockClient)
    expect(wrapped.getState()).toBe(client.getState())
    expect(wrapped.subscribe).toBe(wrapped.subscribe)
    await wrapped.submit([{ type: 'command', node: 'n', command: { type: 'testAgent', agentId: 'a' } }])
    expect(t.events).toEqual([{ event: 'command_sent', props: { command: 'testAgent' } }])
  })

  it('returns the client itself when telemetry is unavailable', () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    expect(instrumentClient(client, noTelemetry)).toBe(client)
  })
})
