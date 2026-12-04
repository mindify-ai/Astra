/**
 * Remote access from a browser: open one of your computers' workspaces in the web app, from any other computer
 * (docs/PROTOCOL.md "Remote access"). The same pairing key and Noise session as the phone apps, run here in
 * the page: the relay lists your computers and splices the socket, and never sees the work.
 *
 * This browser's key and the fingerprints it has pinned live in IndexedDB. A page can read what it stores, so
 * a browser is only as private as the device it runs on: forget it on the computer (Settings, Remote access)
 * to cut it off.
 */

import { createStore, del, get, set } from 'idb-keyval'
import type { Session } from './auth'
import { generateNoiseKey, type NoiseKey, noiseKeyFrom } from './noise'
import type { SyncDial } from './remote'
import {
  type PairingKey,
  parsePairingKey,
  RemoteAccessError,
  type RemoteAccessHost,
  type RemoteAccessStatus,
  type RemoteComputer,
  type RemoteHostState,
  type RemoteViewing,
} from './remoteAccess'
import { tunnelDial } from './tunnel'

/** A computer this browser has paired with: its key fingerprint, pinned. */
export interface KnownComputer {
  nodeId: string
  name: string
  /** Hex SHA-256 of its Noise key (64 digits). */
  fingerprint: string
  workspaceId: string
  /** Who you are in its workspace. */
  personId: string
}

interface Stored {
  /** Whose key and pairings these are: another person signing in on this browser starts afresh. */
  me: string
  /** This browser's Noise private key. */
  key: Uint8Array
  known: KnownComputer[]
}

/** Where the key and the pinned computers are kept. */
export interface RemoteAccessStorage {
  get(): Promise<Stored | null>
  set(value: Stored): Promise<void>
  clear(): Promise<void>
}

/** IndexedDB, one record for this origin. */
export function browserRemoteStorage(): RemoteAccessStorage {
  const db = createStore('astra-remote-access', 'web')
  return {
    get: async () => (await get<Stored>('state', db)) ?? null,
    set: (value) => set('state', value, db),
    clear: () => del('state', db),
  }
}

/** For tests and private windows without IndexedDB: lasts as long as the page. */
export function memoryRemoteStorage(): RemoteAccessStorage {
  let value: Stored | null = null
  return {
    get: async () => value,
    set: async (v) => {
      value = v
    },
    clear: async () => {
      value = null
    },
  }
}

const VIEWING = 'astra.remote.viewing'

/**
 * The computer this tab is showing, kept for a reload. It is per tab (`sessionStorage`): a new tab opens on
 * your own workspace. Only for the same relay and person it was saved under.
 */
export function loadViewing(relay: string, personId: string): KnownComputer | null {
  try {
    const raw = sessionStorage.getItem(VIEWING)
    if (!raw) return null
    const v = JSON.parse(raw) as { relay?: string; me?: string; computer?: KnownComputer }
    const c = v.computer
    if (v.relay !== relay || v.me !== personId || !c) return null
    if (![c.nodeId, c.name, c.fingerprint, c.workspaceId, c.personId].every((x) => typeof x === 'string'))
      return null
    return c
  } catch {
    return null
  }
}

export function saveViewing(relay: string, personId: string, computer: KnownComputer | null): void {
  try {
    if (computer) sessionStorage.setItem(VIEWING, JSON.stringify({ relay, me: personId, computer }))
    else sessionStorage.removeItem(VIEWING)
  } catch {
    /* storage blocked: the choice lasts until the page reloads */
  }
}

export interface WebRemoteAccessOptions {
  /** Relay base URL. */
  relay: string
  session: Session
  /** This browser's node id (how the computer lists it among its paired devices). */
  nodeId: string
  /** The computer this page is showing now. */
  viewing: KnownComputer | null
  /** Show `computer`'s workspace (null: back to your own). */
  open(computer: KnownComputer | null): void
  storage?: RemoteAccessStorage
  /** How long to wait for the computer to answer a pairing, in milliseconds. */
  timeoutMs?: number
}

const sameComputer = (a: Pick<KnownComputer, 'nodeId' | 'fingerprint'>, b: typeof a) =>
  a.nodeId === b.nodeId && a.fingerprint.toLowerCase() === b.fingerprint.toLowerCase()

/** Remote access in the web app: lists, pairs with and opens your computers. It cannot offer one. */
export class WebRemoteAccess implements RemoteAccessHost {
  readonly viewerOnly = true
  readonly viewing: RemoteViewing | null
  private readonly storage: RemoteAccessStorage
  private state: Promise<Stored> | null = null

  constructor(private readonly opts: WebRemoteAccessOptions) {
    this.viewing = opts.viewing ? { nodeId: opts.viewing.nodeId, name: opts.viewing.name } : null
    this.storage = opts.storage ?? browserRemoteStorage()
  }

  /** The stored key and pins, creating the key on first use. */
  private load(): Promise<Stored> {
    this.state ??= this.storage
      .get()
      .catch(() => null)
      .then(async (stored) => {
        const me = this.opts.session.person.id
        if (stored?.me === me && stored.key?.length === 32 && Array.isArray(stored.known)) return stored
        const fresh: Stored = { me, key: generateNoiseKey().privateKey, known: [] }
        await this.storage.set(fresh).catch(() => {
          /* no storage: the pairing lasts until the page reloads */
        })
        return fresh
      })
    return this.state
  }

  private async save(next: Stored) {
    this.state = Promise.resolve(next)
    await this.storage.set(next).catch(() => {})
  }

  private key = async (): Promise<NoiseKey> => noiseKeyFrom((await this.load()).key)

  async status(): Promise<RemoteAccessStatus> {
    return {
      host: { state: 'off' },
      server: this.opts.relay,
      person: this.opts.session.person,
      name: '',
      devices: [],
      viewing: this.viewing,
      signedIn: true,
    }
  }

  subscribe(_listener: (host: RemoteHostState) => void) {
    return () => {}
  }

  signIn() {
    return this.status()
  }

  // A browser has no workspace of its own to offer.
  enable(): Promise<RemoteAccessStatus> {
    return Promise.reject(new RemoteAccessError('server', 'the web app cannot offer remote access'))
  }
  disable() {
    return this.status()
  }
  pairingKey(): Promise<PairingKey> {
    return Promise.reject(new RemoteAccessError('server', 'the web app cannot offer remote access'))
  }
  forget() {
    return this.status()
  }

  async computers(): Promise<RemoteComputer[]> {
    let res: Response
    try {
      res = await fetch(new URL('/v1/remote/hosts', this.opts.relay), {
        headers: { authorization: `Bearer ${this.opts.session.token}` },
      })
    } catch {
      throw new RemoteAccessError('network')
    }
    if (res.status === 401) throw new RemoteAccessError('unauthorized')
    if (res.status === 403) throw new RemoteAccessError('proRequired')
    if (!res.ok) throw new RemoteAccessError('server', `The sync server answered ${res.status}.`)
    const body = (await res.json().catch(() => null)) as { hosts?: unknown } | null
    const hosts = Array.isArray(body?.hosts) ? (body.hosts as Partial<RemoteComputer>[]) : []
    const { known } = await this.load()
    return hosts
      .filter(
        (h): h is Omit<RemoteComputer, 'paired'> =>
          [h.nodeId, h.name, h.fingerprint, h.workspaceId, h.personId].every((x) => typeof x === 'string') &&
          /^[0-9a-f]{64}$/i.test(h.fingerprint ?? ''),
      )
      .map((h) => ({
        nodeId: h.nodeId,
        name: h.name,
        fingerprint: h.fingerprint.toLowerCase(),
        workspaceId: h.workspaceId,
        personId: h.personId,
        since: typeof h.since === 'string' ? h.since : '',
        // Paired only with the key this browser pinned: a relay cannot stand in another computer.
        paired: known.some((k) => sameComputer(k, h)),
      }))
  }

  /** The connection for the sync client showing `computer`. */
  dial(computer: KnownComputer): SyncDial {
    const inner = tunnelDial({
      relay: this.opts.relay,
      token: () => this.opts.session.token,
      nodeId: computer.nodeId,
      fingerprint: computer.fingerprint,
      key: this.key,
    })
    return (events) => {
      let opened = false
      return inner({
        open: () => {
          opened = true
          events.open()
        },
        frame: events.frame,
        close: (fatal) => {
          if (opened || fatal) return events.close(fatal)
          // Refused before it opened. A browser is not told why, so ask the relay: an ended session will not
          // come back by retrying; a computer that is off will.
          this.computers().then(
            () => events.close(),
            (e: unknown) =>
              events.close(
                e instanceof RemoteAccessError && e.code === 'unauthorized' ? 'sessionExpired' : undefined,
              ),
          )
        },
      })
    }
  }

  /** One short session with the computer: its key must match, and it must accept this browser. */
  private probe(computer: KnownComputer, token: string | null): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      const done = (error?: RemoteAccessError) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        wire.close()
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => done(new RemoteAccessError('offline')), this.opts.timeoutMs ?? 20_000)
      const wire = tunnelDial({
        relay: this.opts.relay,
        token: () => this.opts.session.token,
        nodeId: computer.nodeId,
        fingerprint: computer.fingerprint,
        key: this.key,
      })({
        open: () =>
          wire.send({
            t: 'hello',
            workspaceId: computer.workspaceId,
            nodeId: this.opts.nodeId,
            // Nothing to catch up on here: the sync client that opens next reads the log.
            cursor: Number.MAX_SAFE_INTEGER,
            token,
          }),
        frame: (f) => {
          if (f.t === 'welcome') done()
          else if (f.t === 'error')
            done(new RemoteAccessError(f.message === 'unauthorized' ? 'keyRefused' : 'server', f.message))
        },
        close: (fatal) => {
          if (settled) return
          if (fatal === 'keyMismatch') return done(new RemoteAccessError('keyMismatch'))
          if (fatal === 'unauthorized') return done(new RemoteAccessError('keyRefused'))
          // Closed without a reason: an ended session, a plan without remote access, or the computer is off.
          this.computers().then(
            () => done(new RemoteAccessError('offline')),
            (e: unknown) => done(e instanceof RemoteAccessError ? e : new RemoteAccessError('offline')),
          )
        },
      })
    })
  }

  async connect(computer: RemoteComputer, pairingKey: string | null): Promise<void> {
    if (!/^[0-9a-f]{64}$/i.test(computer.fingerprint)) throw new RemoteAccessError('server')
    const stored = await this.load()
    const paired = stored.known.some((k) => sameComputer(k, computer))
    let token: string | null = null
    if (pairingKey?.trim()) {
      const parsed = parsePairingKey(pairingKey)
      if (!parsed) throw new RemoteAccessError('badKey')
      // The key was read off the computer's own screen: the listed fingerprint must begin with it.
      if (!computer.fingerprint.toLowerCase().startsWith(parsed.fingerprint))
        throw new RemoteAccessError('keyMismatch')
      token = `pair:${parsed.code}`
    } else if (!paired) {
      throw new RemoteAccessError('badKey')
    }
    const entry: KnownComputer = {
      nodeId: computer.nodeId,
      name: computer.name,
      fingerprint: computer.fingerprint.toLowerCase(),
      workspaceId: computer.workspaceId,
      personId: computer.personId,
    }
    try {
      await this.probe(entry, token)
    } catch (e) {
      // The computer forgot this browser: it needs a new key, so stop calling it paired.
      if (paired && !token && e instanceof RemoteAccessError && e.code === 'keyRefused')
        await this.unpair(computer.nodeId)
      throw e
    }
    await this.save({ ...stored, known: [...stored.known.filter((k) => k.nodeId !== entry.nodeId), entry] })
    saveViewing(this.opts.relay, this.opts.session.person.id, entry)
    this.opts.open(entry)
  }

  async disconnect(): Promise<void> {
    saveViewing(this.opts.relay, this.opts.session.person.id, null)
    this.opts.open(null)
  }

  /** Stops treating a computer as paired (it refused this browser). */
  async unpair(nodeId: string): Promise<void> {
    const stored = await this.load()
    await this.save({ ...stored, known: stored.known.filter((k) => k.nodeId !== nodeId) })
  }

  /** Forgets this browser's key and every pairing (sign out). */
  async reset(): Promise<void> {
    this.state = null
    saveViewing(this.opts.relay, this.opts.session.person.id, null)
    await this.storage.clear().catch(() => {})
  }
}
