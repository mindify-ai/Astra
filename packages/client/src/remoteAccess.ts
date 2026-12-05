/**
 * Remote access and monitoring (Astra Member): open a computer's workspace from your phone, anywhere (docs/PROTOCOL.md "Remote
 * access"). The computer offers its workspace through the sync server; the phone pairs once with a key the
 * computer shows, then syncs it through the relay inside a Noise session, so the relay never sees the work.
 *
 * In the native apps the Rust shell does the networking and keeps the session token (`tauriRemoteAccess`). The
 * web app can open a computer too (`webRemoteAccess.ts`), with the same pairing key and Noise session, but
 * cannot offer one. Pairing keys are checked here too, so a typo is caught before the app reopens.
 */

import type { Session } from './auth'
import type { Person } from './types'

/** This computer's offer to your phone (`RemoteHostStatus` in `astra-node`, plus `off`). */
export type RemoteHostState =
  | { state: 'off' }
  | { state: 'connecting' }
  | { state: 'online'; devices: number }
  | { state: 'offline'; reason: string }
  | { state: 'proRequired' }
  | { state: 'unauthorized' }
  | { state: 'stopped' }

/** A phone paired with this computer. */
export interface PairedDevice {
  /** Its Noise public key (hex): what forgetting it names. */
  publicKey: string
  nodeId: string
  pairedAt: string
}

/** One of your computers offering remote access now, as the sync server lists it. */
export interface RemoteComputer {
  nodeId: string
  name: string
  /** Hex SHA-256 of the computer's key; a pairing key carries its first 20 digits. */
  fingerprint: string
  workspaceId: string
  personId: string
  /** When it came online. */
  since: string
  /** This app has paired with it: no key needed. */
  paired: boolean
}

/** The computer this app is viewing, set when the app opened on it. */
export interface RemoteViewing {
  nodeId: string
  name: string
}

export interface RemoteAccessStatus {
  host: RemoteHostState
  /** The sync server remote access uses; null until signed in. */
  server: string | null
  /** Who remote access is signed in as. */
  person: Person | null
  /** The name your phone lists this computer under. */
  name: string
  devices: PairedDevice[]
  viewing: RemoteViewing | null
  /** There is an Astra session to use (its own, or the sync server's). */
  signedIn: boolean
}

export interface PairingKey {
  /** `K7QM-2XRD · 9F3A 81C2 77E0 4B1D A9C3` */
  key: string
  expiresInSecs: number
}

export type RemoteAccessErrorCode =
  | 'notSignedIn'
  | 'unauthorized'
  | 'proRequired'
  /** The key does not parse. */
  | 'badKey'
  /** The key belongs to another computer, or the sync server listed a different one. */
  | 'keyMismatch'
  | 'badName'
  | 'viewingRemote'
  /** The computer refused the pairing key (used, expired or mistyped), or no longer knows this device. */
  | 'keyRefused'
  /** The computer went offline or did not answer. */
  | 'offline'
  | 'network'
  | 'server'

const CODES: RemoteAccessErrorCode[] = [
  'notSignedIn',
  'unauthorized',
  'proRequired',
  'badKey',
  'keyMismatch',
  'badName',
  'viewingRemote',
  'keyRefused',
  'offline',
  'network',
  'server',
]

export class RemoteAccessError extends Error {
  constructor(
    readonly code: RemoteAccessErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'RemoteAccessError'
  }
}

/** What a phone, a browser or a computer can do with remote access (the Tauri shell, or the web app). */
export interface RemoteAccessHost {
  /** The computer this app opened on, if it is viewing one (fixed for the app's lifetime). */
  readonly viewing: RemoteViewing | null
  /**
   * This app can open your computers but cannot offer one (the web app: it runs no agents and holds no
   * workspace of its own to share). The computer-side calls below are then refused.
   */
  readonly viewerOnly?: boolean
  status(): Promise<RemoteAccessStatus>
  /** Calls `listener` when this computer's offer changes; returns an unsubscribe function. */
  subscribe(listener: (host: RemoteHostState) => void): () => void
  /** Signs remote access in to `server` without changing this app's workspace. */
  signIn(server: string, session: Session): Promise<RemoteAccessStatus>

  // ── On the computer ──
  /** Offers this computer's workspace to your phone, listed under `name`. */
  enable(name?: string): Promise<RemoteAccessStatus>
  disable(): Promise<RemoteAccessStatus>
  /** A new pairing key for a phone, valid for ten minutes. */
  pairingKey(): Promise<PairingKey>
  /** Forgets a paired phone; it is cut off and must pair again. */
  forget(publicKey: string): Promise<RemoteAccessStatus>

  // ── On the phone ──
  /** Your computers offering remote access now. */
  computers(): Promise<RemoteComputer[]>
  /** Reopens the app on `computer`'s workspace. The pairing key is needed until the computer is paired. */
  connect(computer: RemoteComputer, pairingKey: string | null): Promise<void>
  /** Reopens the app on its own workspace. */
  disconnect(): Promise<void>
}

/** Characters of a one-time code (as `astra-node`): no 0/O, 1/I/L or U. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE_LEN = 8
const KEY_FP_LEN = 20

/** Reads a typed pairing key into its code and fingerprint prefix (lower-case hex); null when it isn't one. */
export function parsePairingKey(key: string): { code: string; fingerprint: string } | null {
  const clean = key.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  if (clean.length !== CODE_LEN + KEY_FP_LEN) return null
  const code = clean.slice(0, CODE_LEN)
  const fp = clean.slice(CODE_LEN)
  if (![...code].every((c) => CODE_ALPHABET.includes(c))) return null
  if (!/^[0-9A-F]+$/.test(fp)) return null
  return { code, fingerprint: fp.toLowerCase() }
}

/** Formats a code and full fingerprint the way the computer shows them. */
export function formatPairingKey(code: string, fingerprint: string): string {
  const c = code.toUpperCase()
  const fp = fingerprint.slice(0, KEY_FP_LEN).toUpperCase()
  const groups = fp.match(/.{1,4}/g) ?? []
  return `${c.slice(0, 4)}-${c.slice(4)} · ${groups.join(' ')}`
}

/** Whether a typed pairing key belongs to `computer` (its fingerprint starts with the key's 80 bits). */
export function pairingKeyMatches(key: string, computer: Pick<RemoteComputer, 'fingerprint'>): boolean {
  const parsed = parsePairingKey(key)
  return !!parsed && computer.fingerprint.toLowerCase().startsWith(parsed.fingerprint)
}

/** A plain-language reason for a failed remote access step. */
export function explainRemoteAccessError(e: unknown): string {
  const code = e instanceof RemoteAccessError ? e.code : 'server'
  switch (code) {
    case 'notSignedIn':
      return 'Sign in to your Astra account first.'
    case 'unauthorized':
      return 'Your session has ended. Sign in again, then try again.'
    case 'proRequired':
      return 'Remote access is part of Astra Member ($10 a month). Join to reach and monitor your computers from anywhere.'
    case 'badKey':
      return 'That is not a pairing key. It has eight letters and digits, then twenty more after the dot.'
    case 'keyMismatch':
      return 'That pairing key belongs to another computer. Check the key it shows and try again.'
    case 'badName':
      return 'Use a shorter name, on one line.'
    case 'viewingRemote':
      return 'This app is showing another computer. Go back to its own workspace first.'
    case 'keyRefused':
      return 'The computer did not accept that key. A key works once, for ten minutes: make a new one there and try again.'
    case 'offline':
      return 'That computer did not answer. Check that it is on, with Astra open and remote access turned on.'
    case 'network':
      return 'Could not reach the sync server. Check your connection and try again.'
    default:
      return 'Something went wrong with remote access. Try again in a moment.'
  }
}

function asError(e: unknown): RemoteAccessError {
  const text = typeof e === 'string' ? e : e instanceof Error ? e.message : String(e)
  const code = CODES.find((c) => c === text)
  return code ? new RemoteAccessError(code) : new RemoteAccessError('server', text)
}

/** Remote access through the Tauri shell. `viewing` comes from the node info the app started with. */
export function tauriRemoteAccess(viewing: RemoteViewing | null): RemoteAccessHost {
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const core = await import('@tauri-apps/api/core')
    try {
      return await core.invoke<T>(cmd, args)
    } catch (e) {
      throw asError(e)
    }
  }
  return {
    viewing,
    status: () => invoke<RemoteAccessStatus>('remote_status'),
    subscribe(listener) {
      let stop: (() => void) | null = null
      let cancelled = false
      void import('@tauri-apps/api/event').then(({ listen }) =>
        listen<{ host: RemoteHostState }>('astra://remote', (e) => listener(e.payload.host)).then((un) => {
          if (cancelled) un()
          else stop = un
        }),
      )
      return () => {
        cancelled = true
        stop?.()
      }
    },
    signIn: (server, session) => invoke<RemoteAccessStatus>('remote_sign_in', { server, session }),
    enable: (name) => invoke<RemoteAccessStatus>('remote_enable', { name: name ?? null }),
    disable: () => invoke<RemoteAccessStatus>('remote_disable'),
    pairingKey: () => invoke<PairingKey>('remote_pairing_key'),
    forget: (publicKey) => invoke<RemoteAccessStatus>('remote_forget', { publicKey }),
    computers: () => invoke<RemoteComputer[]>('remote_computers'),
    connect: (computer, pairingKey) =>
      invoke<void>('remote_connect', {
        computer: {
          nodeId: computer.nodeId,
          name: computer.name,
          fingerprint: computer.fingerprint,
          workspaceId: computer.workspaceId,
          personId: computer.personId,
        },
        pairingKey,
      }),
    disconnect: () => invoke<void>('remote_disconnect'),
  }
}

export interface MockRemoteAccessOptions {
  /** Signed in to a sync server already. */
  signedIn?: boolean
  /** An Astra Member (else the computer reports `proRequired` and the list is refused). */
  pro?: boolean
  /** The app is viewing this computer. */
  viewing?: RemoteViewing | null
  /** Your computers the sync server lists. */
  computers?: RemoteComputer[]
  /** Opens computers but offers none (the web app). */
  viewerOnly?: boolean
}

/** A fingerprint for the mock's computers (64 hex digits). */
const fp = (seed: string) => (seed.repeat(64).slice(0, 64) as string).toLowerCase()

/** The demo's computers: a paired laptop and a desktop not paired yet. */
export const demoComputers: RemoteComputer[] = [
  {
    nodeId: 'n-macbook',
    name: 'MacBook Pro',
    fingerprint: fp('9f3a81c277e04b1d'),
    workspaceId: 'ws-local',
    personId: 'p-me',
    since: '2026-12-03T08:12:00Z',
    paired: true,
  },
  {
    nodeId: 'n-studio',
    name: 'Studio desktop',
    fingerprint: fp('4c1e09ab'),
    workspaceId: 'ws-local',
    personId: 'p-me',
    since: '2026-12-03T07:40:00Z',
    paired: false,
  },
]

/**
 * Remote access for tests and the demo. A key for an unpaired computer is checked against its fingerprint as
 * the shell does; `connect` and `disconnect` only record the call (the real app reopens).
 */
export class MockRemoteAccess implements RemoteAccessHost {
  readonly viewing: RemoteViewing | null
  readonly viewerOnly: boolean
  /** Calls made, for assertions. */
  readonly calls: string[] = []
  private host: RemoteHostState = { state: 'off' }
  private signedIn: boolean
  private pro: boolean
  private name = 'MacBook Pro'
  private devices: PairedDevice[] = [
    { publicKey: 'a1'.repeat(32), nodeId: 'n-iphone', pairedAt: '2026-11-28T09:30:00Z' },
  ]
  private listeners = new Set<(h: RemoteHostState) => void>()
  private readonly list: RemoteComputer[]

  constructor(options: MockRemoteAccessOptions = {}) {
    this.signedIn = options.signedIn ?? true
    this.pro = options.pro ?? true
    this.viewing = options.viewing ?? null
    this.viewerOnly = options.viewerOnly ?? false
    this.list = options.computers ?? demoComputers
  }

  private set(host: RemoteHostState) {
    this.host = host
    for (const l of this.listeners) l(host)
  }

  async status(): Promise<RemoteAccessStatus> {
    return {
      host: this.host,
      server: this.signedIn ? 'https://sync.astra.dev' : null,
      person: this.signedIn ? { kind: 'person', id: 'p-me', name: 'You', initials: 'YO' } : null,
      name: this.name,
      devices: [...this.devices],
      viewing: this.viewing,
      signedIn: this.signedIn,
    }
  }

  subscribe(listener: (h: RemoteHostState) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async signIn(server: string, _session: Session) {
    this.calls.push(`signIn ${server}`)
    this.signedIn = true
    return this.status()
  }

  async enable(name?: string) {
    this.calls.push(`enable${name ? ` ${name}` : ''}`)
    if (this.viewing) throw new RemoteAccessError('viewingRemote')
    if (!this.signedIn) throw new RemoteAccessError('notSignedIn')
    if (name?.trim()) this.name = name.trim()
    this.set(this.pro ? { state: 'online', devices: 0 } : { state: 'proRequired' })
    return this.status()
  }

  async disable() {
    this.calls.push('disable')
    this.set({ state: 'off' })
    return this.status()
  }

  async pairingKey(): Promise<PairingKey> {
    this.calls.push('pairingKey')
    return { key: formatPairingKey('K7QM2XRD', fp('9f3a81c277e04b1d')), expiresInSecs: 600 }
  }

  async forget(publicKey: string) {
    this.calls.push(`forget ${publicKey.slice(0, 8)}`)
    this.devices = this.devices.filter((d) => d.publicKey !== publicKey)
    return this.status()
  }

  async computers() {
    this.calls.push('computers')
    if (!this.signedIn) throw new RemoteAccessError('notSignedIn')
    if (!this.pro) throw new RemoteAccessError('proRequired')
    return this.list.map((c) => ({ ...c }))
  }

  async connect(computer: RemoteComputer, pairingKey: string | null) {
    if (pairingKey?.trim()) {
      if (!parsePairingKey(pairingKey)) throw new RemoteAccessError('badKey')
      if (!pairingKeyMatches(pairingKey, computer)) throw new RemoteAccessError('keyMismatch')
    } else if (!computer.paired) {
      throw new RemoteAccessError('badKey')
    }
    this.calls.push(`connect ${computer.nodeId}${pairingKey ? ' with key' : ''}`)
  }

  async disconnect() {
    this.calls.push('disconnect')
  }
}
