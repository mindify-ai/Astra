import { describe, expect, it } from 'vitest'
import {
  demoComputers,
  explainRemoteAccessError,
  formatPairingKey,
  MockRemoteAccess,
  pairingKeyMatches,
  parsePairingKey,
  RemoteAccessError,
} from '../src'

const FP = '9f3a81c277e04b1da9c3ffeeddccbbaa99887766554433221100aabbccddeeff'

describe('pairing keys', () => {
  it('formats and reads back the way astra-node does', () => {
    // Same case as `pairing_keys_round_trip` in crates/astra-node/src/pairing.rs.
    const key = formatPairingKey('K7QM2XRD', FP)
    expect(key).toBe('K7QM-2XRD · 9F3A 81C2 77E0 4B1D A9C3')
    expect(parsePairingKey(key)).toEqual({ code: 'K7QM2XRD', fingerprint: '9f3a81c277e04b1da9c3' })
    expect(parsePairingKey('k7qm2xrd9f3a81c277e04b1da9c3')).toEqual({
      code: 'K7QM2XRD',
      fingerprint: '9f3a81c277e04b1da9c3',
    })
  })

  it('refuses what is not a key', () => {
    expect(parsePairingKey('K7QM2XRD9F3A')).toBeNull()
    // 0 is not in the code alphabet; Z is not hex.
    expect(parsePairingKey('K7QM2XR09f3a81c277e04b1da9c3')).toBeNull()
    expect(parsePairingKey('K7QM2XRD9f3a81c277e04b1da9cZ')).toBeNull()
  })

  it('matches only the computer whose fingerprint starts with the key', () => {
    const key = formatPairingKey('K7QM2XRD', FP)
    expect(pairingKeyMatches(key, { fingerprint: FP })).toBe(true)
    expect(pairingKeyMatches(key, { fingerprint: `0${FP.slice(1)}` })).toBe(false)
    expect(pairingKeyMatches('nonsense', { fingerprint: FP })).toBe(false)
  })
})

describe('MockRemoteAccess', () => {
  it('turns the offer on and off, and forgets phones', async () => {
    const ra = new MockRemoteAccess()
    const seen: string[] = []
    ra.subscribe((h) => seen.push(h.state))
    expect((await ra.enable('Studio')).host).toEqual({ state: 'online', devices: 0 })
    expect((await ra.status()).name).toBe('Studio')
    const [device] = (await ra.status()).devices
    expect((await ra.forget(device!.publicKey)).devices).toEqual([])
    await ra.disable()
    expect(seen).toEqual(['online', 'off'])
    expect(parsePairingKey((await ra.pairingKey()).key)).not.toBeNull()
  })

  it('needs Astra Member and a session', async () => {
    const free = new MockRemoteAccess({ pro: false })
    expect((await free.enable()).host).toEqual({ state: 'proRequired' })
    await expect(free.computers()).rejects.toMatchObject({ code: 'proRequired' })
    await expect(new MockRemoteAccess({ signedIn: false }).enable()).rejects.toMatchObject({
      code: 'notSignedIn',
    })
  })

  it('opens a paired computer without a key, and an unpaired one only with its own key', async () => {
    const ra = new MockRemoteAccess()
    const [paired, unpaired] = await ra.computers()
    await ra.connect(paired!, null)
    await expect(ra.connect(unpaired!, null)).rejects.toMatchObject({ code: 'badKey' })
    const wrong = formatPairingKey('K7QM2XRD', paired!.fingerprint)
    await expect(ra.connect(unpaired!, wrong)).rejects.toMatchObject({ code: 'keyMismatch' })
    await ra.connect(unpaired!, formatPairingKey('ABCD2345', unpaired!.fingerprint))
    expect(ra.calls).toContain('connect n-studio with key')
    expect(demoComputers).toHaveLength(2)
  })

  it('explains every error in plain words', () => {
    for (const code of ['proRequired', 'badKey', 'keyMismatch', 'network'] as const)
      expect(explainRemoteAccessError(new RemoteAccessError(code))).toMatch(/\w/)
    expect(explainRemoteAccessError(new RemoteAccessError('proRequired'))).toContain('Astra Member')
  })
})
