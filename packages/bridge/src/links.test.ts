import { describe, expect, it } from 'vitest'
import { formatPairingLink, formatRelayOffer, parsePairingLink, withP2p, withRelay } from './links'

const key = new Uint8Array(32).fill(3)
const lan = { addrs: '192.168.1.9:61034,100.64.0.9:61034', key, token: 'tok' }
const offer = formatRelayOffer('srv_aries_1', key, 'relay.example:443', true)
const id = 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c'

describe('withP2p', () => {
  it('adds the endpoint to a link paired before it had one, keeping the rest', () => {
    const before = formatPairingLink(lan, offer, 'MacBook Pro · Lin')
    const after = withP2p(before, id, 'https://47.119.154.134:3443')!
    const was = parsePairingLink(before)!
    expect(parsePairingLink(after)).toEqual({ ...was, p2p: id, p2pRelay: 'https://47.119.154.134:3443' })
  })

  it('takes a new relay, and leaves a link that already says it alone', () => {
    const now = formatPairingLink(lan, offer, null, { id, relay: 'https://1.2.3.4:3443' })
    expect(withP2p(now, id, 'https://1.2.3.4:3443')).toBeNull()
    expect(parsePairingLink(withP2p(now, id, 'https://5.6.7.8:3443')!)?.p2pRelay).toBe('https://5.6.7.8:3443')
  })

  it('leaves what is not a link with a LAN part', () => {
    expect(withP2p('ws://10.0.0.2:6767/ws', id, null)).toBeNull()
    expect(withP2p(offer, id, null)).toBeNull()
  })
})

describe('withRelay', () => {
  const other = formatRelayOffer('srv_aries_1', key, '47.119.154.134:8443', false)

  it('puts the relay the bridge is at now in place of the one paired with, keeping the rest', () => {
    const before = formatPairingLink(lan, offer, 'MacBook Pro · Lin', { id, relay: 'https://1.2.3.4:3443' })
    const after = parsePairingLink(withRelay(before, other)!)!
    expect(after).toEqual({ ...parsePairingLink(before)!, relay: parsePairingLink(other)!.relay })
    expect(after.relay?.endpoint).toBe('47.119.154.134:8443')
  })

  it('drops the relay the bridge no longer has, and adds one to a link paired without', () => {
    const before = formatPairingLink(lan, offer)
    const none = withRelay(before, null)!
    expect(parsePairingLink(none)?.relay).toBeNull()
    expect(parsePairingLink(none)?.lan).toEqual(lan)
    expect(parsePairingLink(withRelay(none, other)!)?.relay?.endpoint).toBe('47.119.154.134:8443')
  })

  it('leaves a link that already says it, one without a LAN part, and an offer it cannot read', () => {
    expect(withRelay(formatPairingLink(lan, offer), offer)).toBeNull()
    expect(withRelay(formatPairingLink(lan, null), null)).toBeNull()
    expect(withRelay(offer, other)).toBeNull()
    expect(withRelay(formatPairingLink(lan, offer), 'not an offer')).toBeNull()
  })
})
