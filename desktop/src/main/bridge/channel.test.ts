import { describe, expect, it } from 'vitest'
import { generateKey, Handshake, respond } from '@aries/bridge/channel'
import { deflate, inflate } from '@aries/bridge/deflate'
import { inside, refuse, scope } from './folderScope'
import {
  formatPairingLink,
  formatRelayOffer,
  offerUrl,
  parsePairingLink,
  parseRelayOffer,
  percentDecode,
} from '@aries/bridge/links'

describe('the channel', () => {
  it('runs the handshake both ways and carries text and binary, a large frame in chunks', () => {
    const [privateKey, publicKey] = generateKey()
    const hs = new Handshake(publicKey)
    const bridge = respond(privateKey, hs.hello)
    const phone = hs.finish(bridge.ready)!
    expect(phone.sender.protected).toBe(true)
    expect(phone.sender.pairingCode()).toMatch(/^\d{3} \d{3}$/)
    expect(phone.sender.pairingCode()).toBe(bridge.sender.pairingCode())

    const big = 'x'.repeat(150_000)
    const sealed = phone.sender.seal(big)
    expect(typeof sealed).toBe('string')
    expect(bridge.receiver.open(sealed)).toBe(big)
    expect(bridge.receiver.open(phone.sender.seal('second'))).toBe('second')
    const back = bridge.sender.seal(Uint8Array.of(1, 2, 3))
    expect(back).toBeInstanceOf(Uint8Array)
    expect(phone.receiver.open(back)).toEqual(Uint8Array.of(1, 2, 3))
    expect(phone.receiver.open(bridge.ready)).toBeNull()
  })

  it('refuses a replayed or altered record', () => {
    const [privateKey, publicKey] = generateKey()
    const hs = new Handshake(publicKey)
    const bridge = respond(privateKey, hs.hello)
    const phone = hs.finish(bridge.ready)!
    const one = phone.sender.seal('one')
    expect(bridge.receiver.open(one)).toBe('one')
    expect(() => bridge.receiver.open(one)).toThrow(/authentication/)
  })

  it('deflates long text when both ends ask, and sends every record as binary', () => {
    const [privateKey, publicKey] = generateKey()
    const hs = new Handshake(publicKey, { deflate: true })
    const bridge = respond(privateKey, hs.hello, { deflate: true })
    const phone = hs.finish(bridge.ready)!
    const rows = Array.from({ length: 4000 }, (_, i) => ({
      id: `item-${i}`,
      kind: i % 3 ? 'assistant' : 'tool',
      text: `Reading src/features/chat/store.ts, line ${i * 7}: 把结果写回去 ${(i * 2654435761) % 9973}`,
    }))
    const long = JSON.stringify({ type: 'session', message: { type: 'timeline', rows } })
    const sealed = bridge.sender.seal(long)
    expect(sealed).toBeInstanceOf(Uint8Array)
    expect((sealed as Uint8Array).length).toBeLessThan(long.length / 3)
    expect(phone.receiver.open(sealed)).toBe(long)
    expect(bridge.receiver.open(phone.sender.seal(long))).toBe(long)
    expect(phone.receiver.open(bridge.sender.seal(long))).toBe(long)

    const short = JSON.stringify({ type: 'ping' })
    const small = phone.sender.seal(short)
    expect(small).toBeInstanceOf(Uint8Array)
    expect((small as Uint8Array).length).toBe(2 + 6 + short.length + 16)
    expect(bridge.receiver.open(small)).toBe(short)

    let seed = 7
    const noise = Array.from({ length: 6000 }, () =>
      String.fromCharCode(33 + ((seed = (seed * 1103515245 + 12345) >>> 0) % 94)),
    ).join('')
    const plain = phone.sender.seal(noise) as Uint8Array
    expect(plain.length).toBeLessThanOrEqual(2 + 6 + noise.length + 16)
    expect(bridge.receiver.open(plain)).toBe(noise)

    const bytes = new Uint8Array(5000).fill(9)
    const packed = bridge.sender.seal(bytes) as Uint8Array
    expect(packed.length).toBe(2 + 6 + bytes.length + 16)
    expect(phone.receiver.open(packed)).toEqual(bytes)
  })

  it('deflates nothing unless both ends ask', () => {
    const [privateKey, publicKey] = generateKey()
    const long = JSON.stringify({ words: 'the same words again and again. '.repeat(200) })
    const pairs: [boolean, boolean][] = [
      [false, true],
      [true, false],
      [false, false],
    ]
    for (const [phoneAsks, bridgeAsks] of pairs) {
      const hs = new Handshake(publicKey, phoneAsks ? { deflate: true } : {})
      const bridge = respond(privateKey, hs.hello, bridgeAsks ? { deflate: true } : {})
      const phone = hs.finish(bridge.ready)!
      for (const [from, to] of [
        [phone, bridge],
        [bridge, phone],
      ]) {
        const sealed = from.sender.seal(long)
        expect(typeof sealed).toBe('string')
        expect((sealed as string).length).toBeGreaterThan(long.length)
        expect(to.receiver.open(sealed)).toBe(long)
      }
    }
  })

  it('inflates no further than its limit, and nothing that is not deflated', () => {
    const million = deflate(new Uint8Array(1_000_000))
    expect(million.length).toBeLessThan(2000)
    expect(inflate(million, 1_000_000)).toHaveLength(1_000_000)
    expect(() => inflate(million, 999_999)).toThrow(/limit/)
    expect(() => inflate(Uint8Array.of(0xff, 0xff, 0xff, 0xff), 100)).toThrow()
    expect(() => inflate(million.subarray(0, million.length - 4), 1_000_000)).toThrow()
  })

  it('refuses a hello for another key', () => {
    const [, publicKey] = generateKey()
    const [otherPrivate] = generateKey()
    expect(() => respond(otherPrivate, new Handshake(publicKey).hello)).toThrow()
    expect(() => respond(otherPrivate, JSON.stringify({ type: 'e2ee_hello', key: 'x' }))).toThrow(/protected/)
  })
})

describe('pairing links', () => {
  const key = new Uint8Array(32).fill(5)
  it('round-trip, naming the computer', () => {
    const relay = formatRelayOffer('srv_aries_1', key, 'relay.example:443', true)
    const link = formatPairingLink(
      { addrs: '10.0.0.2:61034,100.64.0.9:61034', key, token: 'tok' },
      relay,
      'MacBook Pro · 林',
    )
    const parsed = parsePairingLink(link)!
    expect(parsed.name).toBe('MacBook Pro · 林')
    expect(parsed.lan?.addrs).toBe('10.0.0.2:61034,100.64.0.9:61034')
    expect(parsed.lan?.token).toBe('tok')
    expect(parsed.relay?.serverId).toBe('srv_aries_1')
    expect(offerUrl(parsed.relay!)).toBe('wss://relay.example:443/ws?serverId=srv_aries_1&role=client&v=2')
  })

  it('reads a link kept from before the name, its LAN part (the token) too', () => {
    const relay = formatRelayOffer('srv_sophon_1', key, 'relay.example:8443', false)
    const link = formatPairingLink({ addrs: '10.0.0.2:61034', key, token: 'tok' }, relay, 'Mac').replace(
      'aries://',
      'sophon://',
    )
    const parsed = parsePairingLink(link)!
    expect(parsed.lan?.token).toBe('tok')
    expect(parsed.relay?.serverId).toBe('srv_sophon_1')
    expect(parsed.name).toBe('Mac')
  })

  it('reads relay:// offers and percent escapes as the Rust side does', () => {
    const k = Buffer.from(new Uint8Array(32).fill(3)).toString('base64')
    const r = parseRelayOffer(`relay://relay.example.com:443/srv_2?key=${encodeURIComponent(k)}&ssl=true&password=pw`)!
    expect([r.serverId, r.password, r.useTls]).toEqual(['srv_2', 'pw', true])
    expect(percentDecode('a%20b+c%zz')).toBe('a b c%zz')
    expect(parsePairingLink('https://example.com')).toBeNull()
  })
})

describe('a device kept to a folder', () => {
  const F = '/Users/me/app'
  it('is inside the folder and below it, with no climbing', () => {
    expect(inside('/Users/me/app/src/main.rs', F)).toBe(true)
    expect(inside('/Users/me/apple', F)).toBe(false)
    expect(inside('/Users/me/app/../secrets', F)).toBe(false)
    expect(inside('/anything', '/')).toBe(true)
  })

  it('has requests outside refused by their id, and lists kept to it', () => {
    const req = (message: unknown) => JSON.stringify({ type: 'session', message })
    const answer = JSON.parse(
      refuse(req({ type: 'create_agent_request', requestId: 'r1', config: { cwd: '/Users/me/other' } }), F)!,
    )
    expect(answer.message.payload).toEqual({ requestId: 'r1', error: `This device can only use ${F}` })
    expect(refuse(req({ type: 'read_file_request', cwd: F, path: 'src/a.rs' }), F)).toBeNull()
    expect(refuse(req({ type: 'read_file_request', cwd: F, path: '../../.ssh/id_rsa' }), F)).not.toBeNull()
    expect(refuse(JSON.stringify({ type: 'aries_pictures_request', cwd: '/etc' }), F)).not.toBeNull()
    const inboxRefusal = JSON.parse(
      refuse(
        req({
          type: 'github.run.request',
          requestId: 'gh-1',
          op: 'inbox',
          roots: [F, '/Users/me/other'],
          state: 'open',
          limit: 80,
        }),
        F,
      )!,
    )
    expect(inboxRefusal.message.payload).toEqual({ requestId: 'gh-1', error: `This device can only use ${F}` })
    expect(
      refuse(
        req({
          type: 'github.run.request',
          requestId: 'gh-2',
          op: 'inbox',
          roots: [F, `${F}/sub`],
          state: 'open',
          limit: 80,
        }),
        F,
      ),
    ).toBeNull()
    expect(
      refuse(
        JSON.stringify({
          type: 'aries_github_request',
          key: 'inbox:open',
          request: { op: 'inbox', roots: ['/Users/me/other'], state: 'open', limit: 80 },
        }),
        F,
      ),
    ).not.toBeNull()
    const frame = (type: string, payload: unknown) => JSON.stringify({ type: 'session', message: { type, payload } })
    const agents = JSON.parse(
      scope(
        frame('fetch_agents_response', {
          entries: [{ agent: { id: 'a', cwd: F } }, { agent: { id: 'b', cwd: '/Users/me/other' } }],
        }),
        F,
      )!,
    )
    expect(agents.message.payload.entries.map((e: { agent: { id: string } }) => e.agent.id)).toEqual(['a'])
    expect(scope(frame('agent_update', { agent: { id: 'b', cwd: '/Users/me/other' } }), F)).toBeNull()
    expect(scope(frame('pong', {}), F)).not.toBeNull()
    expect(scope(frame('agent_stream', { delta: 'hello world streaming text' }), F)).toBe(
      frame('agent_stream', { delta: 'hello world streaming text' }),
    )
    expect(refuse('{"type":"session","message":{"\\u0063wd":"/etc"}}', F)).not.toBeNull()
  })
})
