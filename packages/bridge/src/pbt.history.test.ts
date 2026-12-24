// Property-based test suite for @aries/bridge bug-fix history (P24–P26).
// Deterministic Mulberry32 PRNG, zero external dependencies.

import { describe, expect, it } from 'vitest'
import { utf8 } from './bytes'
import { b64, generateKey, Handshake, respond } from './channel'
import { deflate, inflate } from './deflate'
import { formatPairingLink, parsePairingLink, parseRelayOffer } from './links'

function makeRng(seed: number) {
  let s = seed >>> 0
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1))
    },
    bool(p = 0.5): boolean {
      return next() < p
    },
    bytes(len: number): Uint8Array {
      const out = new Uint8Array(len)
      for (let i = 0; i < len; i++) out[i] = Math.floor(next() * 256)
      return out
    },
    str(alphabet: string, minLen: number, maxLen: number): string {
      const len = minLen + Math.floor(next() * (maxLen - minLen + 1))
      let out = ''
      for (let i = 0; i < len; i++) out += alphabet[Math.floor(next() * alphabet.length)]
      return out
    },
  }
}

describe('PBT history: @aries/bridge (P24–P26)', () => {
  it('P24: deflate/inflate round-trips arbitrary buffers and enforces zip-bomb max limit', () => {
    const rng = makeRng(2024)
    for (let i = 0; i < 120; i++) {
      const len = rng.int(0, 8192)
      // Mix compressible repeated payloads with random incompressible payloads
      const data = rng.bool() ? utf8('hello-aries-stream-'.repeat(Math.ceil(len / 19)).slice(0, len)) : rng.bytes(len)
      const compressed = deflate(data)
      const restored = inflate(compressed, Math.max(data.length, 0))
      expect(restored).toEqual(data)
      if (data.length > 0) {
        const cap = rng.int(0, data.length - 1)
        expect(() => inflate(compressed, cap)).toThrow()
      }
    }
    // Zip-bomb test: 512 KiB of zeroes compresses tiny but MUST throw under 64 KiB cap
    const bomb = deflate(new Uint8Array(512 * 1024))
    expect(bomb.length).toBeLessThan(4096)
    expect(() => inflate(bomb, 64 * 1024)).toThrow()
  })

  it('P25: Noise NK channel round-trips text & binary across all 4 deflate capability pairs', () => {
    const rng = makeRng(2025)
    for (const initDeflate of [false, true]) {
      for (const respDeflate of [false, true]) {
        const [priv, pub] = generateKey()
        const hs = new Handshake(pub, { deflate: initDeflate })
        const server = respond(priv, hs.hello, { deflate: respDeflate })
        const client = hs.finish(server.ready)!
        expect(client).not.toBeNull()
        expect(client.sender.protected).toBe(true)
        expect(client.sender.pairingCode()).toBe(server.sender.pairingCode())

        const negotiatedDeflate = initDeflate && respDeflate
        // Test empty, small text, large compressible text, large random text, and binary frames
        const cases: (string | Uint8Array)[] = [
          '',
          'short hello 中文 🚀',
          'A'.repeat(4096),
          '{"type":"timeline","delta":"ok"}'.repeat(120),
          rng.str('abcdefghijklmnopqrstuvwxyz0123456789', 1500, 3000),
          new Uint8Array(0),
          rng.bytes(rng.int(1, 2048)),
          rng.bytes(70_000), // spans multiple Noise chunks
        ]
        for (const msg of cases) {
          const sealed = client.sender.seal(msg)
          // Without negotiated deflate, text stays base64 string; with deflate, text goes binary
          if (typeof msg === 'string') {
            expect(typeof sealed === 'string').toBe(!negotiatedDeflate)
          } else {
            expect(sealed instanceof Uint8Array).toBe(true)
          }
          const opened = server.receiver.open(sealed)
          expect(opened).toEqual(msg)

          // Reverse direction
          const back = server.sender.seal(msg)
          expect(client.receiver.open(back)).toEqual(msg)
        }
      }
    }
  })

  it('P26: formatPairingLink / parsePairingLink round-trips LAN, relay, name, and p2p metadata', () => {
    const rng = makeRng(2026)
    for (let i = 0; i < 120; i++) {
      const lanKey = rng.bytes(32)
      const daemonKey = rng.bytes(32)
      const addrs = `192.168.1.${rng.int(2, 250)}:${rng.int(1024, 65000)}`
      const token = rng.str('abcdefghijklmnopqrstuvwxyz0123456789', 8, 24)
      const name = rng.bool() ? `MacBook ${rng.str('abc中文', 1, 8)}` : null
      const p2p = rng.bool()
        ? {
            id: rng.str('abcdef0123456789', 16, 32),
            relay: rng.bool() ? 'https://relay.example.com' : null,
          }
        : null
      const offerPayload = JSON.stringify({
        serverId: `srv-${i}`,
        daemonPublicKeyB64: b64(daemonKey),
        relay: { endpoint: 'relay.aries.test:443', useTls: true },
      })
      const offerB64Url = b64(utf8(offerPayload)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      const relayLink = rng.bool(0.7) ? `aries://relay/#offer=${offerB64Url}` : null

      const use = rng.bool() ? 'agents' : 'all'
      const link = formatPairingLink({ addrs, key: lanKey, token }, relayLink, name, p2p, use)
      const parsed = parsePairingLink(link)
      expect(parsed).not.toBeNull()
      expect(parsed!.lan).toEqual({ addrs, key: lanKey, token })
      expect(parsed!.name).toBe(name)
      expect(parsed!.use).toBe(use)
      expect(parsed!.p2p).toBe(p2p?.id ?? null)
      expect(parsed!.p2pRelay).toBe(p2p?.relay ?? null)
      if (relayLink) {
        expect(parsed!.relay).not.toBeNull()
        expect(parsed!.relay!.serverId).toBe(`srv-${i}`)
        expect(parsed!.relay!.daemonKey).toEqual(daemonKey)
        expect(parseRelayOffer(relayLink)).toEqual(parsed!.relay)
      } else {
        expect(parsed!.relay).toBeNull()
      }
    }
  })
})
