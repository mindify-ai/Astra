import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteClient, type ServerFrame, type SyncWireEvents } from '../src/remote'

// No IndexedDB in the test environment: the op cache is left empty.
vi.mock('idb-keyval', () => ({
  createStore: () => ({}),
  get: async () => undefined,
  set: async () => {},
  del: async () => {},
}))

/** A relay under test: every dial is recorded, and the test answers it. */
function relay() {
  const dials: { events: SyncWireEvents; sent: unknown[]; closed: boolean }[] = []
  return {
    dials,
    dial: (events: SyncWireEvents) => {
      const d = { events, sent: [] as unknown[], closed: false }
      dials.push(d)
      return {
        send: (f: unknown) => d.sent.push(f),
        close: () => {
          d.closed = true
        },
      }
    },
  }
}

describe('RemoteClient and Astra Member', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const start = async () => {
    const r = relay()
    const onUnauthorized = vi.fn()
    const client = new RemoteClient({
      url: 'https://sync.example.com',
      token: 'session',
      workspaceId: 'ws-1',
      me: 'p-1',
      nodeId: 'n-web',
      dial: r.dial,
      onUnauthorized,
    })
    await client.ready
    return { r, client, onUnauthorized }
  }
  const refuse = (d: { events: SyncWireEvents }, frame: ServerFrame) => {
    d.events.open()
    d.events.frame(frame)
    d.events.close()
  }

  it('says the membership is needed, keeps the session, and syncs once it is on', async () => {
    const { r, client, onUnauthorized } = await start()
    expect(r.dials).toHaveLength(1)
    refuse(r.dials[0]!, { t: 'error', message: 'proRequired' })
    expect(client.getConnectivity().relay).toBe('proRequired')
    // Not a sign-out: the session is still good.
    expect(onUnauthorized).not.toHaveBeenCalled()

    // It tries again by itself, unhurried; still refused, still the same status.
    await vi.advanceTimersByTimeAsync(4_000)
    expect(r.dials).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.dials).toHaveLength(2)
    refuse(r.dials[1]!, { t: 'error', message: 'proRequired' })
    expect(client.getConnectivity().relay).toBe('proRequired')

    // Subscribed: the next try is welcomed.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(r.dials).toHaveLength(3)
    r.dials[2]!.events.open()
    r.dials[2]!.events.frame({ t: 'welcome', cursor: 0 })
    expect(client.getConnectivity().relay).toBe('connected')
    // A later drop is an ordinary reconnect again.
    r.dials[2]!.events.close()
    expect(client.getConnectivity().relay).toBe('disconnected')
    client.close()
  })

  it('a rejected session is still a sign-out', async () => {
    const { r, client, onUnauthorized } = await start()
    r.dials[0]!.events.open()
    r.dials[0]!.events.frame({ t: 'error', message: 'unauthorized' })
    expect(onUnauthorized).toHaveBeenCalledWith('unauthorized')
    expect(client.getConnectivity().relay).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(r.dials).toHaveLength(1)
  })
})
