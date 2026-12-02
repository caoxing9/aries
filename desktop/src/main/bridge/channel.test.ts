import { describe, expect, it } from 'vitest'
import { generateKey, Handshake, respond } from '@aries/bridge/channel'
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
    // Both ends show one code.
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
    // A repeated ready is not a record.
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
  })
})
