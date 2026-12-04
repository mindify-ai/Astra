/**
 * The Noise session a browser opens to one of your computers for remote access (docs/PROTOCOL.md "Remote
 * access"): `Noise_XX_25519_ChaChaPoly_BLAKE2s`, initiator side, as `crates/astra-node/src/noise.rs` speaks it
 * with `snow`. One binary WebSocket message per handshake message (→ `e`; ← `e, ee, s, es`; → `s, se`), then
 * each sync frame is split into chunks of at most `MAX_CHUNK` bytes, each `[more: u8][data]` sealed as one
 * Noise message.
 *
 * `fixtures/noise-conformance.json` pins every byte of a session; this file and the Rust side are both tested
 * against it. The primitives come from the audited `@noble` libraries; nothing here is new cryptography.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { blake2s } from '@noble/hashes/blake2.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'

export const NOISE_PATTERN = 'Noise_XX_25519_ChaChaPoly_BLAKE2s'
const NOISE_MAX = 65_535
const TAG = 16
const DH = 32
/** Largest plaintext chunk per Noise message (without the flag byte). */
export const MAX_CHUNK = NOISE_MAX - TAG - 1
/** A frame larger than this is refused (as the computer does). */
const MAX_FRAME = 64 * 1024 * 1024

/** A static X25519 key pair: this browser's identity to the computers it pairs with. */
export interface NoiseKey {
  privateKey: Uint8Array
  publicKey: Uint8Array
}

export class NoiseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoiseError'
  }
}

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new NoiseError('not hex')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** A key pair from 32 secret bytes. */
export function noiseKeyFrom(privateKey: Uint8Array): NoiseKey {
  if (privateKey.length !== DH) throw new NoiseError('a key is 32 bytes')
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) }
}

export function generateNoiseKey(): NoiseKey {
  return noiseKeyFrom(crypto.getRandomValues(new Uint8Array(DH)))
}

/** Hex SHA-256 of a public key: what a pairing key carries the start of, and what this app pins. */
export function noiseFingerprint(publicKey: Uint8Array): string {
  return toHex(sha256(publicKey))
}

/** The 96-bit nonce of message `n`: four zero bytes, then `n` little-endian. */
function nonce(n: number): Uint8Array {
  const out = new Uint8Array(12)
  new DataView(out.buffer).setBigUint64(4, BigInt(n), true)
  return out
}

/** Noise HKDF with HMAC-BLAKE2s: two 32-byte outputs. */
function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(blake2s, chainingKey, input)
  const one = hmac(blake2s, temp, Uint8Array.of(1))
  const two = hmac(blake2s, temp, concat(one, Uint8Array.of(2)))
  return [one, two]
}

function dh(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  try {
    return x25519.getSharedSecret(privateKey, publicKey)
  } catch {
    // A low-order point: no honest computer sends one.
    throw new NoiseError('bad public key')
  }
}

/** The handshake's running hash, chaining key and (once there is one) cipher key. */
class Symmetric {
  h: Uint8Array
  ck: Uint8Array
  private k: Uint8Array | null = null
  private n = 0

  constructor() {
    // The name is longer than a hash, so it is hashed; the prologue is empty.
    this.h = blake2s(new TextEncoder().encode(NOISE_PATTERN))
    this.ck = this.h
    this.mixHash(new Uint8Array(0))
  }

  mixHash(data: Uint8Array) {
    this.h = blake2s(concat(this.h, data))
  }

  mixKey(input: Uint8Array) {
    const [ck, k] = hkdf(this.ck, input)
    this.ck = ck
    this.k = k
    this.n = 0
  }

  encryptAndHash(plain: Uint8Array): Uint8Array {
    const out = this.k ? chacha20poly1305(this.k, nonce(this.n++), this.h).encrypt(plain) : plain
    this.mixHash(out)
    return out
  }

  decryptAndHash(sealed: Uint8Array): Uint8Array {
    let out = sealed
    if (this.k) {
      try {
        out = chacha20poly1305(this.k, nonce(this.n++), this.h).decrypt(sealed)
      } catch {
        throw new NoiseError('handshake message does not verify')
      }
    }
    this.mixHash(sealed)
    return out
  }

  /** The two transport keys: the initiator sends with the first and receives with the second. */
  split(): [Uint8Array, Uint8Array] {
    return hkdf(this.ck, new Uint8Array(0))
  }
}

/**
 * The initiator's handshake, one call per message:
 * `writeFirst()` → `readSecond(msg)` (returns the computer's public key: check its fingerprint before going
 * on) → `writeThird()` → `cipher()`.
 */
export class NoiseInitiator {
  private readonly sym = new Symmetric()
  private readonly e: NoiseKey
  private re: Uint8Array | null = null
  private step = 0

  /** `ephemeral` fixes the one-time key (conformance tests only). */
  constructor(
    private readonly key: NoiseKey,
    ephemeral?: Uint8Array,
  ) {
    this.e = ephemeral ? noiseKeyFrom(ephemeral) : generateNoiseKey()
  }

  private at(step: number) {
    if (this.step !== step) throw new NoiseError('handshake out of order')
    this.step++
  }

  /** → `e` */
  writeFirst(): Uint8Array {
    this.at(0)
    this.sym.mixHash(this.e.publicKey)
    return concat(this.e.publicKey, this.sym.encryptAndHash(new Uint8Array(0)))
  }

  /** ← `e, ee, s, es`. Returns the computer's static public key. */
  readSecond(msg: Uint8Array): Uint8Array {
    this.at(1)
    if (msg.length !== DH + DH + TAG + TAG) throw new NoiseError('unexpected handshake message')
    const re = msg.subarray(0, DH)
    this.re = re
    this.sym.mixHash(re)
    this.sym.mixKey(dh(this.e.privateKey, re))
    const rs = this.sym.decryptAndHash(msg.subarray(DH, DH + DH + TAG))
    this.sym.mixKey(dh(this.e.privateKey, rs))
    this.sym.decryptAndHash(msg.subarray(DH + DH + TAG))
    return rs
  }

  /** → `s, se` */
  writeThird(): Uint8Array {
    this.at(2)
    const s = this.sym.encryptAndHash(this.key.publicKey)
    this.sym.mixKey(dh(this.key.privateKey, this.re as Uint8Array))
    return concat(s, this.sym.encryptAndHash(new Uint8Array(0)))
  }

  /** The transport cipher, once all three messages are done. */
  cipher(): NoiseCipher {
    this.at(3)
    const [send, receive] = this.sym.split()
    return new NoiseCipher(send, receive)
  }
}

/**
 * The responder's handshake (what a computer runs; here for tests of the browser side against a real peer):
 * `readFirst(msg)` → `writeSecond()` → `readThird(msg)` (returns the initiator's public key) → `cipher()`.
 */
export class NoiseResponder {
  private readonly sym = new Symmetric()
  private readonly e: NoiseKey
  private re: Uint8Array | null = null
  private step = 0

  constructor(
    private readonly key: NoiseKey,
    ephemeral?: Uint8Array,
  ) {
    this.e = ephemeral ? noiseKeyFrom(ephemeral) : generateNoiseKey()
  }

  private at(step: number) {
    if (this.step !== step) throw new NoiseError('handshake out of order')
    this.step++
  }

  /** → `e` */
  readFirst(msg: Uint8Array) {
    this.at(0)
    if (msg.length !== DH) throw new NoiseError('unexpected handshake message')
    this.re = msg.subarray(0, DH)
    this.sym.mixHash(this.re)
    this.sym.decryptAndHash(msg.subarray(DH))
  }

  /** ← `e, ee, s, es` */
  writeSecond(): Uint8Array {
    this.at(1)
    const re = this.re as Uint8Array
    this.sym.mixHash(this.e.publicKey)
    this.sym.mixKey(dh(this.e.privateKey, re))
    const s = this.sym.encryptAndHash(this.key.publicKey)
    this.sym.mixKey(dh(this.key.privateKey, re))
    return concat(this.e.publicKey, s, this.sym.encryptAndHash(new Uint8Array(0)))
  }

  /** → `s, se`. Returns the initiator's static public key. */
  readThird(msg: Uint8Array): Uint8Array {
    this.at(2)
    if (msg.length !== DH + TAG + TAG) throw new NoiseError('unexpected handshake message')
    const rs = this.sym.decryptAndHash(msg.subarray(0, DH + TAG))
    this.sym.mixKey(dh(this.e.privateKey, rs))
    this.sym.decryptAndHash(msg.subarray(DH + TAG))
    return rs
  }

  cipher(): NoiseCipher {
    this.at(3)
    const [theirs, mine] = this.sym.split()
    return new NoiseCipher(mine, theirs)
  }
}

/** Seals and opens sync frames after the handshake. Messages must be opened in the order they were sent. */
export class NoiseCipher {
  private sent = 0
  private received = 0
  private pending: Uint8Array[] = []
  private pendingSize = 0

  constructor(
    private readonly sendKey: Uint8Array,
    private readonly receiveKey: Uint8Array,
  ) {}

  /** One frame as one or more messages. */
  seal(frame: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = []
    const count = Math.max(1, Math.ceil(frame.length / MAX_CHUNK))
    for (let i = 0; i < count; i++) {
      const chunk = frame.subarray(i * MAX_CHUNK, (i + 1) * MAX_CHUNK)
      const plain = concat(Uint8Array.of(i === count - 1 ? 0 : 1), chunk)
      out.push(chacha20poly1305(this.sendKey, nonce(this.sent++)).encrypt(plain))
    }
    return out
  }

  /** Opens one message; returns the frame when its last chunk arrives, else null. */
  open(msg: Uint8Array): Uint8Array | null {
    let plain: Uint8Array
    try {
      plain = chacha20poly1305(this.receiveKey, nonce(this.received++)).decrypt(msg)
    } catch {
      throw new NoiseError('message does not verify')
    }
    if (plain.length === 0) throw new NoiseError('empty chunk')
    this.pending.push(plain.subarray(1))
    this.pendingSize += plain.length - 1
    if (this.pendingSize > MAX_FRAME) throw new NoiseError('frame too large')
    if (plain[0] !== 0) return null
    const frame = concat(...this.pending)
    this.pending = []
    this.pendingSize = 0
    return frame
  }
}
