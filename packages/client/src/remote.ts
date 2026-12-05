import { createStore, del, get, set, type UseStore } from 'idb-keyval'
import { emptyState } from './reducer'
import { Store } from './store'
import type { Op, Presence } from './types'

const online = () => (typeof navigator === 'undefined' ? true : navigator.onLine)

export interface RemoteOptions {
  /** Relay base URL, e.g. https://sync.astra.example or ws://192.168.1.20:7420 for a LAN desktop. */
  url: string
  /** What the hello carries: the session token for a relay; null to a computer this browser has paired with. */
  token: string | null
  workspaceId: string
  me: string
  nodeId: string
  /**
   * Called when the other side refuses this client for good (the relay rejects the token, or a computer no
   * longer knows this browser): the app should sign in, or pair, again. `reason` is the wire's, if it gave one.
   */
  onUnauthorized?: (reason?: string) => void
  /** How to reach the other side. Default: the relay's `/v1/sync` WebSocket with JSON frames. */
  dial?: SyncDial
  /** IndexedDB database for the op cache. Default: one per workspace. */
  cache?: string
}

export type ClientFrame =
  | { t: 'hello'; workspaceId: string; nodeId: string; cursor: number; token: string | null }
  | { t: 'push'; ops: Op[] }
  | { t: 'presence'; presence: Presence[] }

export type ServerFrame =
  | { t: 'welcome'; cursor: number }
  | { t: 'ops'; ops: Op[]; cursor: number }
  | { t: 'ack'; ids: string[] }
  | { t: 'presence'; presence: Presence[] }
  | { t: 'error'; message: string }

/** One connection speaking the sync protocol. */
export interface SyncWire {
  /** Sends a frame; only after `open`. */
  send(frame: ClientFrame): void
  close(): void
}

export interface SyncWireEvents {
  /** Ready for the hello. */
  open(): void
  frame(frame: ServerFrame): void
  /**
   * Over. `fatal` names why reconnecting would not help (`unauthorized`, `keyMismatch`). `proRequired` is not
   * fatal: the client keeps the session and retries, since subscribing is all it takes.
   */
  close(fatal?: string): void
}

/** Starts one connection. `close` is called exactly once, also when it never opened. */
export type SyncDial = (events: SyncWireEvents) => SyncWire

/** The relay's sync endpoint: JSON text frames on a WebSocket. */
export function relayDial(relay: string): SyncDial {
  return (events) => {
    const url = new URL('/v1/sync', relay)
    url.protocol = url.protocol.replace('http', 'ws')
    url.searchParams.set('format', 'json')
    const ws = new WebSocket(url)
    ws.onopen = () => events.open()
    ws.onmessage = (ev) => events.frame(JSON.parse(String(ev.data)) as ServerFrame)
    // 4402: the relay syncs only for Astra Members. The client already heard it in the `error` frame.
    ws.onclose = () => events.close()
    return {
      send: (frame) => ws.send(JSON.stringify(frame)),
      close: () => ws.close(),
    }
  }
}

/**
 * Web SaaS (and LAN) client: talks the sync protocol over a wire (by default the relay's WebSocket with JSON
 * frames; for remote access, a Noise tunnel to one of your computers). Every op is cached in IndexedDB, and ops
 * made while offline queue there until the other side acknowledges them.
 */
export class RemoteClient extends Store {
  readonly kind = 'remote' as const
  readonly ready: Promise<void>
  private wire: SyncWire | null = null
  /** The wire is open and the hello is sent. */
  private live = false
  private readonly dial: SyncDial
  private cursor = 0
  private log: Op[] = []
  private pending: Op[] = []
  private backoff = 500
  private closed = false
  /** The relay said it syncs only for Astra Members; cleared by the next `welcome`. */
  private proRequired = false
  private readonly db: UseStore

  constructor(private readonly opts: RemoteOptions) {
    super(opts.nodeId)
    this.db = createStore(opts.cache ?? `astra-${opts.workspaceId}`, 'sync')
    this.dial = opts.dial ?? relayDial(opts.url)
    this.connectivity = {
      online: typeof navigator === 'undefined' ? true : navigator.onLine,
      relay: 'disconnected',
    }
    this.ready = this.init()
  }

  private async init() {
    this.state = emptyState(this.opts.workspaceId, this.opts.me)
    const [log, pending, cursor] = await Promise.all([
      get<Op[]>('log', this.db),
      get<Op[]>('pending', this.db),
      get<number>('cursor', this.db),
    ])
    this.log = log ?? []
    this.pending = pending ?? []
    this.cursor = cursor ?? 0
    this.receive([...this.log, ...this.pending])
    this.emit()
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.connect())
      window.addEventListener('offline', () => this.setConnectivity({ online: false, relay: 'disconnected' }))
    }
    this.connect()
  }

  close() {
    this.closed = true
    this.wire?.close()
  }

  /** Drops the local cache (sign out). */
  async forget() {
    await Promise.all([del('log', this.db), del('pending', this.db), del('cursor', this.db)])
  }

  private connect() {
    if (this.closed || this.wire) return
    let opened = false
    const wire = this.dial({
      open: () => {
        if (this.wire !== wire) return
        opened = true
        wire.send({
          t: 'hello',
          workspaceId: this.opts.workspaceId,
          nodeId: this.opts.nodeId,
          cursor: this.cursor,
          token: this.opts.token,
        })
        this.live = true
      },
      frame: (f) => {
        if (this.wire === wire) this.onFrame(f)
      },
      close: (fatal) => {
        if (this.wire !== wire) return
        this.wire = null
        this.live = false
        const refused = this.proRequired || fatal === 'proRequired'
        this.setConnectivity({ online: online(), relay: refused ? 'proRequired' : 'disconnected' })
        if (fatal && !refused) {
          this.closed = true
          this.opts.onUnauthorized?.(fatal)
        } else if (!this.closed) {
          // A connection that opened earns a fresh, short wait; one that never did backs off. Refused for the
          // membership: nothing to hurry for, it changes when the person subscribes.
          if (refused) this.backoff = Math.max(this.backoff, 5_000)
          else if (opened) this.backoff = 500
          setTimeout(() => this.connect(), this.backoff)
          this.backoff = Math.min(this.backoff * 2, 30_000)
        }
      },
    })
    this.wire = wire
  }

  private onFrame(f: ServerFrame) {
    if (f.t === 'welcome') {
      this.backoff = 500
      this.proRequired = false
      this.setConnectivity({ online: true, relay: 'connected' })
      this.flush()
    } else if (f.t === 'ops') {
      this.receive(f.ops)
      const known = new Set(this.log.map((o) => o.id))
      this.log.push(...f.ops.filter((o) => !known.has(o.id)))
      this.cursor = Math.max(this.cursor, f.cursor)
      void set('log', this.log, this.db)
      void set('cursor', this.cursor, this.db)
    } else if (f.t === 'ack') {
      const acked = new Set(f.ids)
      this.pending = this.pending.filter((o) => !acked.has(o.id))
      void set('pending', this.pending, this.db)
    } else if (f.t === 'presence') {
      this.state = { ...this.state, presence: f.presence }
      this.emit()
    } else if (f.t === 'error' && f.message === 'proRequired') {
      // Not an Astra Member (yet): keep the session, say so, and try again later. The relay closes the socket.
      this.proRequired = true
      this.live = false
      this.setConnectivity({ online: online(), relay: 'proRequired' })
    } else if (f.t === 'error' && f.message === 'unauthorized') {
      this.closed = true
      this.live = false
      const wire = this.wire
      this.wire = null
      wire?.close()
      this.setConnectivity({ online: online(), relay: 'disconnected' })
      this.opts.onUnauthorized?.('unauthorized')
    }
  }

  private flush() {
    if (this.live && this.pending.length > 0) this.wire?.send({ t: 'push', ops: this.pending })
  }

  protected async send(ops: Op[]): Promise<void> {
    this.pending.push(...ops)
    await set('pending', this.pending, this.db)
    this.flush()
  }

  protected override sendPresence(presence: Presence[]): void {
    if (this.live) this.wire?.send({ t: 'presence', presence })
  }
}
