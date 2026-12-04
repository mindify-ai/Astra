/**
 * A browser's connection to one of your computers for remote access (docs/PROTOCOL.md "Remote access"): the
 * relay's dial WebSocket, a Noise session to the computer inside it (`noise.ts`), and the sync protocol as
 * MessagePack frames inside that. The relay sees only ciphertext.
 *
 * A browser cannot set `Authorization` on a WebSocket, so the session token travels as a subprotocol
 * (`astra-remote`, `bearer.<token>`), never in the address.
 */

import { decode, encode } from '@msgpack/msgpack'
import { type NoiseCipher, NoiseInitiator, type NoiseKey, noiseFingerprint } from './noise'
import type { ClientFrame, ServerFrame, SyncDial } from './remote'

/** The subprotocol the relay selects. */
export const DIAL_PROTOCOL = 'astra-remote'
/** Close codes: the computer refused this device; the computer is gone or did not answer. */
export const CLOSE_UNAUTHORIZED = 4401
export const CLOSE_HOST_GONE = 4404

/** A sync frame as the computer's codec writes it (MessagePack maps with named fields). */
export function encodeFrame(frame: ClientFrame | ServerFrame): Uint8Array {
  return encode(frame, { ignoreUndefined: true })
}

export function decodeFrame<T extends ClientFrame | ServerFrame>(bytes: Uint8Array): T {
  return decode(bytes) as T
}

export interface TunnelOptions {
  /** Relay base URL. */
  relay: string
  /** The Astra session token (read at each connection, so a renewed one is used). */
  token: () => string
  /** The computer to reach. */
  nodeId: string
  /** The fingerprint its key must have (64 hex digits): from the pairing key, then pinned. */
  fingerprint: string
  /** This browser's key. */
  key: () => Promise<NoiseKey>
}

export function dialUrl(relay: string, nodeId: string): URL {
  const url = new URL('/v1/remote/dial', relay)
  url.protocol = url.protocol.replace('http', 'ws')
  url.searchParams.set('nodeId', nodeId)
  return url
}

/**
 * Dials the computer through the relay. Closes with `keyMismatch` when the computer's key is not the expected
 * one (someone in between, or the wrong computer): nothing is sent to it then, and reconnecting will not help.
 * `unauthorized` means the computer no longer knows this browser.
 */
export function tunnelDial(opts: TunnelOptions): SyncDial {
  const expected = opts.fingerprint.toLowerCase()
  return (events) => {
    let ws: WebSocket | null = null
    let cipher: NoiseCipher | null = null
    let fatal: string | undefined
    let done = false
    const finish = (reason?: string) => {
      if (done) return
      done = true
      events.close(reason)
    }
    opts.key().then(
      (key) => {
        if (done) return
        const hs = new NoiseInitiator(key)
        const socket = new WebSocket(dialUrl(opts.relay, opts.nodeId), [
          DIAL_PROTOCOL,
          `bearer.${opts.token()}`,
        ])
        ws = socket
        socket.binaryType = 'arraybuffer'
        socket.onopen = () => socket.send(hs.writeFirst())
        socket.onmessage = (ev) => {
          if (typeof ev.data === 'string') return
          const bytes = new Uint8Array(ev.data as ArrayBuffer)
          try {
            if (!cipher) {
              const theirs = hs.readSecond(bytes)
              if (noiseFingerprint(theirs) !== expected) {
                fatal = 'keyMismatch'
                socket.close()
                return
              }
              socket.send(hs.writeThird())
              cipher = hs.cipher()
              events.open()
              return
            }
            const frame = cipher.open(bytes)
            if (frame) events.frame(decodeFrame<ServerFrame>(frame))
          } catch {
            // A message that does not verify or decode: this session is over.
            socket.close()
          }
        }
        socket.onclose = (ev) =>
          finish(fatal ?? (ev.code === CLOSE_UNAUTHORIZED ? 'unauthorized' : undefined))
      },
      () => finish(),
    )
    return {
      send(frame) {
        if (!ws || !cipher || ws.readyState !== 1) return
        for (const message of cipher.seal(encodeFrame(frame))) ws.send(message)
      },
      close() {
        if (ws) ws.close()
        else finish()
      },
    }
  }
}
