import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/noise-conformance.json'
import {
  fromHex,
  generateNoiseKey,
  MAX_CHUNK,
  NOISE_PATTERN,
  NoiseError,
  NoiseInitiator,
  NoiseResponder,
  noiseFingerprint,
  noiseKeyFrom,
  toHex,
} from '../src/noise'
import { decodeFrame, encodeFrame } from '../src/tunnel'

/** The fixture's session up to transport, as the browser (initiator) runs it. */
function session() {
  const key = noiseKeyFrom(fromHex(fixture.initiator.static))
  const hs = new NoiseInitiator(key, fromHex(fixture.initiator.ephemeral))
  const first = hs.writeFirst()
  const theirs = hs.readSecond(fromHex(fixture.handshake[1] as string))
  const third = hs.writeThird()
  return { key, first, theirs, third, cipher: hs.cipher() }
}

const large = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251)

async function sha256Hex(parts: Uint8Array[]): Promise<string> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', all)))
}

describe('the browser speaks Noise exactly as the computer does (fixtures/noise-conformance.json)', () => {
  it('uses the same protocol and derives the same keys', () => {
    expect(NOISE_PATTERN).toBe(fixture.pattern)
    const key = noiseKeyFrom(fromHex(fixture.initiator.static))
    expect(toHex(key.publicKey)).toBe(fixture.initiator.public)
    expect(noiseFingerprint(key.publicKey)).toBe(fixture.initiator.fingerprint)
  })

  it('writes the handshake byte for byte, and learns the computer`s key', () => {
    const s = session()
    expect(toHex(s.first)).toBe(fixture.handshake[0])
    expect(toHex(s.third)).toBe(fixture.handshake[2])
    expect(toHex(s.theirs)).toBe(fixture.responder.public)
    expect(noiseFingerprint(s.theirs)).toBe(fixture.responder.fingerprint)
  })

  it('seals what it sends and opens what it receives, in order', () => {
    const { cipher } = session()
    for (const step of fixture.transport) {
      const bytes = fromHex(step.msgpack)
      if (step.from === 'initiator') {
        expect(cipher.seal(bytes).map(toHex)).toEqual(step.messages)
      } else {
        let frame: Uint8Array | null = null
        for (const m of step.messages) frame = cipher.open(fromHex(m))
        expect(frame && toHex(frame)).toBe(step.msgpack)
      }
    }
  })

  it('splits a frame longer than one message the same way', async () => {
    const { cipher } = session()
    for (const step of fixture.transport)
      if (step.from === 'initiator') cipher.seal(fromHex(step.msgpack))
      else for (const m of step.messages) cipher.open(fromHex(m))
    // The fixture seals the computer's large frame first, then the browser's.
    const [, mine] = fixture.large
    const sealed = cipher.seal(large(mine?.length ?? 0))
    expect(sealed.map((m) => m.length)).toEqual(mine?.messageLengths)
    expect(await sha256Hex(sealed)).toBe(mine?.sha256)
    expect(MAX_CHUNK).toBe(65_535 - 16 - 1)
  })

  it('encodes and decodes sync frames as the computer`s codec does', () => {
    for (const step of fixture.transport) {
      const bytes = fromHex(step.msgpack)
      expect(decodeFrame(bytes)).toEqual(step.frame)
      // What the browser writes reads back the same.
      expect(decodeFrame(encodeFrame(step.frame as never))).toEqual(step.frame)
    }
    // With the fields in the order the client writes them, a hello is the same bytes too.
    const hello = fixture.transport[0]
    expect(
      toHex(
        encodeFrame({
          t: 'hello',
          workspaceId: 'ws-local-mark',
          nodeId: 'n-web-1',
          cursor: 41,
          token: 'pair:K7QM2XRD',
        }),
      ),
    ).toBe(hello?.msgpack)
  })
})

describe('the responder side (the test peer) matches the computer too', () => {
  it('answers the handshake byte for byte and reads the browser`s messages', () => {
    const r = new NoiseResponder(
      noiseKeyFrom(fromHex(fixture.responder.static)),
      fromHex(fixture.responder.ephemeral),
    )
    r.readFirst(fromHex(fixture.handshake[0] as string))
    expect(toHex(r.writeSecond())).toBe(fixture.handshake[1])
    expect(toHex(r.readThird(fromHex(fixture.handshake[2] as string)))).toBe(fixture.initiator.public)
    const cipher = r.cipher()
    for (const step of fixture.transport) {
      const bytes = fromHex(step.msgpack)
      if (step.from === 'responder') {
        expect(cipher.seal(bytes).map(toHex)).toEqual(step.messages)
      } else {
        let frame: Uint8Array | null = null
        for (const m of step.messages) frame = cipher.open(fromHex(m))
        expect(frame && toHex(frame)).toBe(step.msgpack)
      }
    }
  })
})

describe('a session that is not the computer`s is refused', () => {
  it('rejects a changed handshake message', () => {
    const hs = new NoiseInitiator(generateNoiseKey())
    hs.writeFirst()
    // A second message made for another session does not verify against this one's ephemeral key.
    expect(() => hs.readSecond(fromHex(fixture.handshake[1] as string))).toThrow(NoiseError)
    const short = new NoiseInitiator(generateNoiseKey())
    short.writeFirst()
    expect(() => short.readSecond(new Uint8Array(40))).toThrow(NoiseError)
  })

  it('rejects a changed, repeated or reordered message', () => {
    const { cipher } = session()
    const welcome = fixture.transport[1]?.messages[0] as string
    const flipped = fromHex(welcome)
    flipped[3] = (flipped[3] ?? 0) ^ 1
    expect(() => cipher.open(flipped)).toThrow(NoiseError)

    const again = session().cipher
    expect(again.open(fromHex(welcome))).not.toBeNull()
    expect(() => again.open(fromHex(welcome))).toThrow(NoiseError)
  })

  it('keeps the steps in order', () => {
    const hs = new NoiseInitiator(generateNoiseKey())
    expect(() => hs.writeThird()).toThrow(NoiseError)
    expect(() => hs.cipher()).toThrow(NoiseError)
  })

  it('makes a fresh key each time', () => {
    const [a, b] = [generateNoiseKey(), generateNoiseKey()]
    expect(toHex(a.privateKey)).not.toBe(toHex(b.privateKey))
    expect(noiseFingerprint(a.publicKey)).toMatch(/^[0-9a-f]{64}$/)
  })
})
