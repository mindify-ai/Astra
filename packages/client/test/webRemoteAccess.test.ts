// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ClientFrame,
  formatPairingKey,
  loadViewing,
  memoryRemoteStorage,
  RemoteAccessError,
  type RemoteAccessStorage,
  type ServerFrame,
  type Session,
  saveViewing,
  WebRemoteAccess,
} from '../src'
import { generateNoiseKey, type NoiseCipher, NoiseResponder, noiseFingerprint, toHex } from '../src/noise'
import { decodeFrame, encodeFrame } from '../src/tunnel'

const RELAY = 'https://sync.example.com'
const session: Session = {
  token: 'tok-mark',
  workspaceId: 'ws-cloud',
  person: { kind: 'person', id: 'p-mark', name: 'Mark', initials: 'MA' },
  expiresAt: '2999-01-01T00:00:00Z',
}

/** A computer offering remote access, as `astra-node`'s hub behaves: Noise responder, pairing, sync frames. */
class Computer {
  readonly key = generateNoiseKey()
  readonly fingerprint = noiseFingerprint(this.key.publicKey)
  readonly paired = new Set<string>()
  readonly codes = new Set<string>()
  readonly hellos: Extract<ClientFrame, { t: 'hello' }>[] = []
  readonly pushed: ClientFrame[] = []
  online = true
  constructor(
    readonly nodeId = 'n-laptop',
    readonly name = 'MacBook Pro',
  ) {}
  listing() {
    return {
      nodeId: this.nodeId,
      name: this.name,
      fingerprint: this.fingerprint,
      workspaceId: 'ws-local-mark',
      personId: 'p-mark-local',
      since: '2026-12-04T08:00:00Z',
    }
  }
  /** A pairing key as the computer shows it. */
  pairingKey(code = 'K7QM2XRD') {
    this.codes.add(code)
    return formatPairingKey(code, this.fingerprint)
  }
  /** Serves one spliced socket. */
  accept(socket: FakeSocket) {
    const hs = new NoiseResponder(this.key)
    let cipher: NoiseCipher | null = null
    let peer = ''
    let step = 0
    const send = (f: ServerFrame) => {
      for (const m of (cipher as NoiseCipher).seal(encodeFrame(f))) socket.deliver(m)
    }
    socket.toComputer = (bytes) => {
      if (step === 0) {
        hs.readFirst(bytes)
        socket.deliver(hs.writeSecond())
        step = 1
      } else if (step === 1) {
        peer = toHex(hs.readThird(bytes))
        cipher = hs.cipher()
        step = 2
      } else {
        const plain = (cipher as NoiseCipher).open(bytes)
        if (!plain) return
        const frame = decodeFrame<ClientFrame>(plain)
        if (frame.t !== 'hello') {
          this.pushed.push(frame)
          if (frame.t === 'push') send({ t: 'ack', ids: frame.ops.map((o) => o.id) })
          return
        }
        this.hellos.push(frame)
        const code = frame.token?.startsWith('pair:') ? frame.token.slice(5) : null
        const byCode = !!code && this.codes.delete(code)
        if (frame.workspaceId !== 'ws-local-mark' || !(this.paired.has(peer) || byCode)) {
          send({ t: 'error', message: 'unauthorized' })
          socket.serverClose(4401)
          return
        }
        this.paired.add(peer)
        send({ t: 'welcome', cursor: 7 })
      }
    }
  }
}

/** The relay as a browser sees it: a hosts list and a dial WebSocket, refused before it opens when not allowed. */
const relay = {
  computers: [] as Computer[],
  /** The session the relay accepts. */
  token: 'tok-mark',
  pro: true,
  sockets: [] as FakeSocket[],
  /** Stands in for a computer on the wire (someone in between). */
  impostor: null as Computer | null,
}

class FakeSocket {
  readyState = 0
  binaryType = 'blob'
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  toComputer: (bytes: Uint8Array) => void = () => {}
  readonly sent: Uint8Array[] = []
  constructor(
    readonly url: URL,
    readonly protocols: string[],
  ) {
    relay.sockets.push(this)
    queueMicrotask(() => {
      const nodeId = new URL(url).searchParams.get('nodeId')
      const computer = relay.computers.find((c) => c.nodeId === nodeId && c.online)
      const allowed = protocols[0] === 'astra-remote' && protocols[1] === `bearer.${relay.token}` && relay.pro
      if (!allowed || !computer) return this.serverClose(1006)
      ;(relay.impostor ?? computer).accept(this)
      this.readyState = 1
      this.onopen?.()
    })
  }
  send(bytes: Uint8Array) {
    this.sent.push(bytes)
    const copy = bytes.slice()
    queueMicrotask(() => this.toComputer(copy))
  }
  deliver(bytes: Uint8Array) {
    const data = bytes.slice().buffer
    queueMicrotask(() => this.readyState === 1 && this.onmessage?.({ data }))
  }
  close() {
    this.serverClose(1000)
  }
  serverClose(code: number) {
    if (this.readyState === 3) return
    queueMicrotask(() => {
      if (this.readyState === 3) return
      this.readyState = 3
      this.onclose?.({ code })
    })
  }
}

function access(storage: RemoteAccessStorage = memoryRemoteStorage()) {
  const opened: (string | null)[] = []
  const ra = new WebRemoteAccess({
    relay: RELAY,
    session,
    nodeId: 'n-web-1',
    viewing: null,
    open: (c) => opened.push(c?.nodeId ?? null),
    storage,
    timeoutMs: 500,
  })
  return { ra, opened, storage }
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof RemoteAccessError ? e.code : `other: ${String(e)}`),
  )

beforeEach(() => {
  relay.computers = [new Computer()]
  relay.token = 'tok-mark'
  relay.pro = true
  relay.sockets = []
  relay.impostor = null
  sessionStorage.clear()
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL, init?: { headers?: Record<string, string> }) => {
      expect(String(url)).toBe(`${RELAY}/v1/remote/hosts`)
      if (init?.headers?.authorization !== `Bearer ${relay.token}`)
        return new Response('{"error":"unauthorized"}', { status: 401 })
      if (!relay.pro) return new Response('{"error":"proRequired"}', { status: 403 })
      const hosts = relay.computers.filter((c) => c.online).map((c) => c.listing())
      return new Response(JSON.stringify({ hosts: [...hosts, { nodeId: 'n-bad', fingerprint: 'zz' }] }))
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('your computers, from a browser', () => {
  it('lists the computers the relay has for you, none paired yet', async () => {
    const { ra } = access()
    expect(ra.viewerOnly).toBe(true)
    const list = await ra.computers()
    expect(list.map((c) => [c.nodeId, c.name, c.paired])).toEqual([['n-laptop', 'MacBook Pro', false]])
    expect((await ra.status()).signedIn).toBe(true)
  })

  it('says why the list is refused', async () => {
    const { ra } = access()
    relay.pro = false
    expect(await code(ra.computers())).toBe('proRequired')
    relay.pro = true
    relay.token = 'renewed-elsewhere'
    expect(await code(ra.computers())).toBe('unauthorized')
  })

  it('pairs with the key the computer shows, then opens it without one', async () => {
    const { ra, opened, storage } = access()
    const laptop = relay.computers[0] as Computer
    const [listed] = await ra.computers()
    await ra.connect(listed as never, laptop.pairingKey())

    expect(opened).toEqual(['n-laptop'])
    expect(laptop.paired.size).toBe(1)
    expect(laptop.hellos[0]).toMatchObject({
      workspaceId: 'ws-local-mark',
      nodeId: 'n-web-1',
      token: 'pair:K7QM2XRD',
    })
    // The session travels as a subprotocol, never in the address.
    const socket = relay.sockets[0] as FakeSocket
    expect(socket.protocols).toEqual(['astra-remote', 'bearer.tok-mark'])
    expect(String(socket.url)).toBe('wss://sync.example.com/v1/remote/dial?nodeId=n-laptop')
    expect(String(socket.url)).not.toContain('tok-mark')
    // Nothing readable crosses the relay: the hello is not in what was sent.
    const wire = socket.sent.map((b) => new TextDecoder().decode(b)).join('')
    expect(wire).not.toContain('ws-local-mark')
    expect(wire).not.toContain('K7QM2XRD')

    // Pinned, and this tab reopens on it.
    expect((await ra.computers())[0]?.paired).toBe(true)
    expect(loadViewing(RELAY, 'p-mark')).toMatchObject({ nodeId: 'n-laptop', personId: 'p-mark-local' })
    expect((await storage.get())?.known.map((k) => k.fingerprint)).toEqual([laptop.fingerprint])

    // Later, and from a fresh page with the same storage: no key needed.
    const again = new WebRemoteAccess({
      relay: RELAY,
      session,
      nodeId: 'n-web-1',
      viewing: null,
      open: () => {},
      storage,
    })
    await again.connect((await again.computers())[0] as never, null)
    expect(laptop.hellos[1]?.token).toBeNull()
  })

  it('catches a key that is mistyped, for another computer, or missing, before dialling', async () => {
    const { ra, opened } = access()
    const other = new Computer('n-studio', 'Studio')
    const [listed] = await ra.computers()
    expect(await code(ra.connect(listed as never, 'not a key'))).toBe('badKey')
    expect(await code(ra.connect(listed as never, other.pairingKey()))).toBe('keyMismatch')
    expect(await code(ra.connect(listed as never, null))).toBe('badKey')
    expect(relay.sockets).toHaveLength(0)
    expect(opened).toEqual([])
  })

  it('refuses a computer whose key is not the listed one, and tells it nothing', async () => {
    const { ra, opened } = access()
    const laptop = relay.computers[0] as Computer
    const [listed] = await ra.computers()
    // Someone between the browser and the computer answers with their own key.
    relay.impostor = new Computer('n-laptop', 'MacBook Pro')
    expect(await code(ra.connect(listed as never, laptop.pairingKey()))).toBe('keyMismatch')
    expect(relay.impostor.hellos).toEqual([])
    expect((relay.sockets[0] as FakeSocket).sent).toHaveLength(1) // only the first handshake message
    expect(opened).toEqual([])
    expect((await ra.computers())[0]?.paired).toBe(false)
  })

  it('reports a key the computer will not take, and a computer that forgot this browser', async () => {
    const { ra, opened } = access()
    const laptop = relay.computers[0] as Computer
    const [listed] = await ra.computers()
    const key = laptop.pairingKey()
    laptop.codes.clear() // used or expired
    expect(await code(ra.connect(listed as never, key))).toBe('keyRefused')

    await ra.connect(listed as never, laptop.pairingKey('ABCD2345'))
    expect(opened).toEqual(['n-laptop'])
    laptop.paired.clear() // forgotten on the computer
    const [paired] = await ra.computers()
    expect(paired?.paired).toBe(true)
    expect(await code(ra.connect(paired as never, null))).toBe('keyRefused')
    expect((await ra.computers())[0]?.paired).toBe(false)
  })

  it('tells a computer that is off from a session that ended', async () => {
    const { ra } = access()
    const laptop = relay.computers[0] as Computer
    const [listed] = await ra.computers()
    const key = laptop.pairingKey()
    laptop.online = false
    expect(await code(ra.connect(listed as never, key))).toBe('offline')
    laptop.online = true
    relay.token = 'renewed-elsewhere'
    expect(await code(ra.connect(listed as never, key))).toBe('unauthorized')
    relay.token = 'tok-mark'
    relay.pro = false
    expect(await code(ra.connect(listed as never, key))).toBe('proRequired')
  })

  it('goes back to this browser`s own workspace', async () => {
    const { ra, opened } = access()
    const laptop = relay.computers[0] as Computer
    await ra.connect((await ra.computers())[0] as never, laptop.pairingKey())
    await ra.disconnect()
    expect(opened).toEqual(['n-laptop', null])
    expect(loadViewing(RELAY, 'p-mark')).toBeNull()
  })

  it('starts afresh for another person on the same browser', async () => {
    const { ra, storage } = access()
    const laptop = relay.computers[0] as Computer
    await ra.connect((await ra.computers())[0] as never, laptop.pairingKey())
    const before = (await storage.get())?.key
    const lin = new WebRemoteAccess({
      relay: RELAY,
      session: { ...session, person: { ...session.person, id: 'p-lin', name: 'Lin' } },
      nodeId: 'n-web-1',
      viewing: null,
      open: () => {},
      storage,
    })
    expect((await lin.computers())[0]?.paired).toBe(false)
    expect((await storage.get())?.key).not.toEqual(before)
  })

  it('forgets its key and pairings on sign out', async () => {
    const { ra, storage } = access()
    const laptop = relay.computers[0] as Computer
    await ra.connect((await ra.computers())[0] as never, laptop.pairingKey())
    const before = (await storage.get())?.key
    await ra.reset()
    expect(await storage.get()).toBeNull()
    expect(loadViewing(RELAY, 'p-mark')).toBeNull()
    expect((await ra.computers())[0]?.paired).toBe(false)
    expect((await storage.get())?.key).not.toEqual(before)
  })
})

describe('the sync connection to an opened computer', () => {
  /** Pairs, then dials as the sync client does. */
  async function dialled() {
    const { ra } = access()
    const laptop = relay.computers[0] as Computer
    const [listed] = await ra.computers()
    await ra.connect(listed as never, laptop.pairingKey())
    const known = loadViewing(RELAY, 'p-mark')
    if (!known) throw new Error('not viewing')
    const frames: ServerFrame[] = []
    const closed: (string | undefined)[] = []
    let open!: () => void
    const ready = new Promise<void>((r) => {
      open = r
    })
    const dial = () =>
      ra.dial(known)({ open, frame: (f) => frames.push(f), close: (fatal) => closed.push(fatal) })
    return { ra, laptop, known, frames, closed, ready, dial }
  }

  it('carries sync frames both ways inside the session', async () => {
    const t = await dialled()
    const wire = t.dial()
    await t.ready
    wire.send({ t: 'hello', workspaceId: 'ws-local-mark', nodeId: 'n-web-1', cursor: 3, token: null })
    await vi.waitFor(() => expect(t.frames).toEqual([{ t: 'welcome', cursor: 7 }]))
    const op = {
      id: '01J0000000000000000000000A',
      hlc: '0001732180000000:000000:n-web-1',
      actor: 'p-mark-local',
      body: { type: 'put', entity: { kind: 'person', id: 'p-x', name: 'Xu', initials: 'XU' } },
    }
    wire.send({ t: 'push', ops: [op as never] })
    await vi.waitFor(() => expect(t.frames[1]).toEqual({ t: 'ack', ids: [op.id] }))
    expect(t.laptop.pushed).toEqual([{ t: 'push', ops: [op] }])
    wire.close()
    await vi.waitFor(() => expect(t.closed).toEqual([undefined]))
  })

  it('stops for good when the computer forgot this browser or the session ended', async () => {
    const t = await dialled()
    t.laptop.paired.clear()
    const wire = t.dial()
    await t.ready
    wire.send({ t: 'hello', workspaceId: 'ws-local-mark', nodeId: 'n-web-1', cursor: 0, token: null })
    await vi.waitFor(() => expect(t.closed).toEqual(['unauthorized']))
    expect(t.frames).toEqual([{ t: 'error', message: 'unauthorized' }])

    relay.token = 'renewed-elsewhere'
    t.dial()
    await vi.waitFor(() => expect(t.closed).toEqual(['unauthorized', 'sessionExpired']))
  })

  it('keeps trying while the computer is only off', async () => {
    const t = await dialled()
    t.laptop.online = false
    t.dial()
    await vi.waitFor(() => expect(t.closed).toEqual([undefined]))
  })

  it('stops when the key on the wire is not the pinned one', async () => {
    const t = await dialled()
    relay.impostor = new Computer('n-laptop')
    t.dial()
    await vi.waitFor(() => expect(t.closed).toEqual(['keyMismatch']))
  })
})

describe('the computer a tab is showing', () => {
  it('is kept for a reload, for the same relay and person only', () => {
    const computer = {
      nodeId: 'n-laptop',
      name: 'MacBook Pro',
      fingerprint: 'ab'.repeat(32),
      workspaceId: 'ws-local-mark',
      personId: 'p-mark-local',
    }
    saveViewing(RELAY, 'p-mark', computer)
    expect(loadViewing(RELAY, 'p-mark')).toEqual(computer)
    expect(loadViewing(RELAY, 'p-lin')).toBeNull()
    expect(loadViewing('https://other.example.com', 'p-mark')).toBeNull()
    saveViewing(RELAY, 'p-mark', null)
    expect(loadViewing(RELAY, 'p-mark')).toBeNull()
    sessionStorage.setItem('astra.remote.viewing', '{not json')
    expect(loadViewing(RELAY, 'p-mark')).toBeNull()
  })
})
