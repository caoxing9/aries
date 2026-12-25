import { describe, expect, it } from 'vitest'
import {
  b64,
  b64Fallback,
  fromUtf8,
  fromUtf8Fallback,
  strictUnb64,
  strictUnb64Fallback,
  unb64,
  unb64Fallback,
  utf8,
} from './bytes'
import { generateKey, Handshake, respond } from './channel'
import { MAX_QUEUED_FRAMES, Socket, type WebSocketLike } from './socket'

function makeBytes(len: number, seed = 1): Uint8Array {
  const out = new Uint8Array(len)
  let s = seed >>> 0
  for (let i = 0; i < len; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    out[i] = (s >>> 24) & 0xff
  }
  return out
}

describe('bytes native and pure-JS fallback parity', () => {
  it('matches b64 and unb64 across boundary lengths, subarrays, and base64url inputs', () => {
    const lengths = [0, 1, 2, 3, 4, 5, 63, 64, 65, 3071, 3072, 3073, 6144, 10000]
    for (const len of lengths) {
      const data = makeBytes(len, len + 7)
      const nativeEncoded = b64(data)
      const jsEncoded = b64Fallback(data)
      expect(jsEncoded).toBe(nativeEncoded)

      const nativeDecoded = unb64(nativeEncoded)
      const jsDecoded = unb64Fallback(nativeEncoded)
      expect(nativeDecoded.constructor).toBe(Uint8Array)
      expect(jsDecoded.constructor).toBe(Uint8Array)
      expect(nativeDecoded).toEqual(data)
      expect(jsDecoded).toEqual(data)

      const nativeStrict = strictUnb64(nativeEncoded)
      const jsStrict = strictUnb64Fallback(nativeEncoded)
      expect(nativeStrict).toEqual(data)
      expect(jsStrict).toEqual(data)
    }

    const paddedBuf = makeBytes(200, 99)
    const slice = paddedBuf.subarray(17, 131)
    expect(b64(slice)).toBe(b64Fallback(slice))
    expect(unb64(b64(slice))).toEqual(slice)

    const messyCases = [
      '',
      'Zg==',
      'Zm8=',
      'Zm9v',
      'ab-_',
      'ab-_CD',
      '  Zm9v\nYmFy  ',
      'AA==extra',
      '!!Zg==',
      'A',
      'AB',
      'ABC',
    ]
    for (const input of messyCases) {
      expect(unb64Fallback(input)).toEqual(unb64(input))
    }
  })

  it('validates strict base64 identically in native and pure-JS paths', () => {
    const valid = ['', '   ', 'Zg==', ' Zm8= \n', 'Zm9v', 'Zm9vYg==', 'Zm9vYmE=', 'Zm9vYmFy', '\u00a0Zg==\u00a0']
    for (const input of valid) {
      const a = strictUnb64(input)
      const b = strictUnb64Fallback(input)
      expect(a).not.toBeNull()
      expect(b).toEqual(a)
    }

    const invalid = ['Z', 'Zg', 'Zg=', '===', '====', 'A===', 'AA=A', 'ab-_', 'Zm 9v', 'Zm!v', 'éZg=', 'Zm9é']
    for (const input of invalid) {
      expect(strictUnb64(input)).toBeNull()
      expect(strictUnb64Fallback(input)).toBeNull()
    }
  })

  it('matches fromUtf8 and fromUtf8Fallback on ASCII, multi-byte, emoji, BOM, and invalid sequences', () => {
    const samples = [
      '',
      'hello world',
      'a'.repeat(12000),
      '中文 日本語 한국어 café naïve résumé',
      '🚀🎉🧪'.repeat(2000),
      `${'x'.repeat(4093)}🚀${'y'.repeat(4095)}中文`,
      '\ufeffleading bom stays intact',
    ]
    for (const text of samples) {
      const encoded = utf8(text)
      expect(fromUtf8(encoded, true)).toBe(text)
      expect(fromUtf8Fallback(encoded, true)).toBe(text)
      expect(fromUtf8(encoded, false)).toBe(text)
      expect(fromUtf8Fallback(encoded, false)).toBe(text)
    }

    const invalidUtf8 = [
      new Uint8Array([0xff]),
      new Uint8Array([0x80]),
      new Uint8Array([0xc0, 0xaf]),
      new Uint8Array([0xc1, 0xbf]),
      new Uint8Array([0xe0, 0x80, 0x80]),
      new Uint8Array([0xed, 0xa0, 0x80]),
      new Uint8Array([0xed, 0xbf, 0xbf]),
      new Uint8Array([0xf0, 0x80, 0x80, 0x80]),
      new Uint8Array([0xf4, 0x90, 0x80, 0x80]),
      new Uint8Array([0xc2]),
      new Uint8Array([0xe2, 0x82]),
      new Uint8Array([0xf0, 0x9f, 0x9a]),
    ]
    for (const bad of invalidUtf8) {
      expect(() => fromUtf8(bad, true)).toThrow()
      expect(() => fromUtf8Fallback(bad, true)).toThrow()
      expect(fromUtf8Fallback(bad, false)).toContain('\ufffd')
      expect(fromUtf8(bad, false)).toContain('\ufffd')
    }
  })

  it('reuses Sender scratch cleanly across small, multi-chunk, and empty frames', () => {
    const [priv, pub] = generateKey()
    const hs = new Handshake(pub, { deflate: false })
    const server = respond(priv, hs.hello, { deflate: false })
    const client = hs.finish(server.ready)!

    const frames: (string | Uint8Array)[] = [
      '',
      'tiny',
      makeBytes(150_000, 11),
      'small again',
      makeBytes(65_513, 12),
      makeBytes(65_514, 13),
      new Uint8Array(0),
      'x'.repeat(140_000),
    ]
    for (const f of frames) {
      const wire = client.sender.seal(f)
      expect(server.receiver.open(wire)).toEqual(f)
    }
  })
})

describe('Socket queue cursor, bounds, and cleanup', () => {
  function fakeWs() {
    let closeCalls = 0
    const ws: { -readonly [K in keyof WebSocketLike]: WebSocketLike[K] } = {
      binaryType: '',
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send() {},
      close() {
        closeCalls++
        ws.readyState = 3
        ws.onclose?.({})
      },
    }
    return { ws, getCloseCalls: () => closeCalls }
  }

  it('drains queued frames in FIFO order via recv and onFrame without quadratic shift', async () => {
    const { ws } = fakeWs()
    const sock = new Socket(ws)
    for (let i = 0; i < 300; i++) ws.onmessage?.({ data: `m${i}` })
    for (let i = 0; i < 200; i++) expect(await sock.recv()).toBe(`m${i}`)
    const rest: string[] = []
    sock.onFrame((f) => rest.push(f as string))
    expect(rest).toHaveLength(100)
    expect(rest[0]).toBe('m200')
    expect(rest[99]).toBe('m299')
  })

  it('closes on receive queue overflow and clears state on end', async () => {
    const { ws, getCloseCalls } = fakeWs()
    const sock = new Socket(ws)
    for (let i = 0; i <= MAX_QUEUED_FRAMES; i++) ws.onmessage?.({ data: `f${i}` })
    expect(getCloseCalls()).toBe(1)
    expect(sock.isClosed).toBe(true)
    expect(await sock.recv()).toBeNull()
  })
})
