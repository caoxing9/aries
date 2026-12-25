import { b64url, fromUtf8, unb64 as fromB64, utf8 } from './bytes'
import { b64, unb64 } from './channel'

export interface RelayOffer {
  serverId: string
  daemonKey: Uint8Array
  endpoint: string
  useTls: boolean
  password: string | null
}

export interface PairingLink {
  lan: { addrs: string; key: Uint8Array; token: string } | null
  relay: RelayOffer | null
  name: string | null
  p2p: string | null
  p2pRelay: string | null
  use: LinkUse
}

export type LinkUse = 'all' | 'agents'

function key(text: string): Uint8Array | null {
  const t = text.trim()
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t) || t.length % 4 !== 0) return null
  const bytes = unb64(t)
  return bytes.length === 32 ? bytes : null
}

export function percentDecode(s: string): string {
  const b = utf8(s)
  const out: number[] = []
  for (let i = 0; i < b.length;) {
    if (b[i] === 0x25 && i + 2 < b.length) {
      const hex = String.fromCharCode(b[i + 1], b[i + 2])
      if (/^\+?[0-9A-Fa-f]+$/.test(hex)) {
        out.push(Number.parseInt(hex, 16))
        i += 3
        continue
      }
    }
    out.push(b[i] === 0x2b ? 0x20 : b[i])
    i += 1
  }
  return fromUtf8(new Uint8Array(out))
}

export function parseRelayOffer(input: string): RelayOffer | null {
  const s = input.trim()
  const at = s.indexOf('#offer=')
  if (at >= 0) {
    const enc = s
      .slice(at + 7)
      .trim()
      .replaceAll('-', '+')
      .replaceAll('_', '/')
    const padded = enc + '='.repeat((4 - (enc.length % 4)) % 4)
    try {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) return null
      const json = JSON.parse(fromUtf8(fromB64(padded))) as Record<string, unknown>
      const relay = json.relay as { endpoint?: unknown; useTls?: unknown } | undefined
      if (typeof relay?.endpoint !== 'string' || typeof json.serverId !== 'string') return null
      const daemonKey = typeof json.daemonPublicKeyB64 === 'string' ? key(json.daemonPublicKeyB64) : null
      if (!daemonKey) return null
      return {
        serverId: json.serverId,
        daemonKey,
        endpoint: relay.endpoint,
        useTls: typeof relay.useTls === 'boolean' ? relay.useTls : relay.endpoint.endsWith(':443'),
        password: null,
      }
    } catch {
      return null
    }
  }
  if (!s.startsWith('relay://')) return null
  const rest = s.slice('relay://'.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return null
  const authority = rest.slice(0, slash)
  const tail = rest.slice(slash + 1)
  const q = tail.indexOf('?')
  const id = q >= 0 ? tail.slice(0, q) : tail
  const query = q >= 0 ? tail.slice(q + 1) : ''
  const param = (name: string): string | null => {
    for (const kv of query.split('&')) {
      const eq = kv.indexOf('=')
      if (eq >= 0 && kv.slice(0, eq) === name) return percentDecode(kv.slice(eq + 1))
    }
    return null
  }
  const k = param('key')
  const daemonKey = k === null ? null : key(k)
  if (!daemonKey) return null
  const password = param('password')
  return {
    serverId: percentDecode(id),
    daemonKey,
    endpoint: authority,
    useTls: param('ssl') === 'true' || authority.endsWith(':443'),
    password: password ? password : null,
  }
}

export function offerUrl(offer: RelayOffer): string {
  return `${offer.useTls ? 'wss' : 'ws'}://${offer.endpoint}/ws?serverId=${offer.serverId}&role=client&v=2`
}

export function parsePairingLink(input: string): PairingLink | null {
  const s = input.trim()
  const relay = parseRelayOffer(s)
  let query: string | null = null
  for (const prefix of ['aries://pair', 'sophon://pair', 'victor://pair']) {
    if (s.startsWith(prefix)) {
      const rest = s.slice(prefix.length).replace(/^\/+/, '')
      if (rest.startsWith('?')) query = rest.slice(1).split('#')[0] ?? ''
      break
    }
  }
  const param = (name: string): string | null => {
    if (query === null) return null
    for (const kv of query.split('&')) {
      const eq = kv.indexOf('=')
      if (eq >= 0 && kv.slice(0, eq) === name) return percentDecode(kv.slice(eq + 1))
    }
    return null
  }
  const addrs = param('lan')
  const lanKey = param('lanKey')
  const token = param('token')
  const k = lanKey === null ? null : key(lanKey)
  const lan = addrs !== null && k && token !== null ? { addrs, key: k, token } : null
  const name = param('name')
  const p2p = param('p2p')
  const p2pRelay = param('p2pRelay')
  if (!lan && !relay) return null
  return {
    lan,
    relay,
    name: name && name.trim() ? name : null,
    p2p: p2p && /^[A-Za-z0-9]+$/.test(p2p) ? p2p : null,
    p2pRelay: p2pRelay && /^https?:\/\//.test(p2pRelay) ? p2pRelay : null,
    use: param('use') === 'agents' ? 'agents' : 'all',
  }
}

function enc(v: string): string {
  let out = ''
  for (const b of utf8(v)) {
    const c = String.fromCharCode(b)
    out += /[A-Za-z0-9\-._~:,]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

export function formatPairingLink(
  lan: { addrs: string; key: Uint8Array; token: string } | null,
  relayLink: string | null,
  name: string | null = null,
  p2p: { id: string; relay: string | null } | null = null,
  use: LinkUse = 'all',
): string {
  let s = 'aries://pair'
  const params: string[] = []
  if (lan) {
    params.push(`lan=${lan.addrs}&lanKey=${enc(b64(lan.key))}&token=${lan.token}`)
    if (p2p && p2p.id) {
      params.push(`p2p=${enc(p2p.id)}`)
      if (p2p.relay) params.push(`p2pRelay=${enc(p2p.relay)}`)
    }
  }
  if (name && name.trim()) params.push(`name=${enc(name)}`)
  if (use === 'agents') params.push('use=agents')
  if (params.length) s += `?${params.join('&')}`
  const at = relayLink?.indexOf('#offer=') ?? -1
  if (relayLink && at >= 0) s += relayLink.slice(at)
  return s
}

export function withP2p(url: string, id: string, relay: string | null): string | null {
  const link = parsePairingLink(url)
  if (!link?.lan || (link.p2p === id && link.p2pRelay === relay)) return null
  return formatPairingLink(link.lan, url, link.name, { id, relay }, link.use)
}

export function withRelay(url: string, offer: string | null): string | null {
  const link = parsePairingLink(url)
  if (!link?.lan) return null
  const now = offer === null ? null : parseRelayOffer(offer)
  if (offer !== null && !now) return null
  const same = (a: RelayOffer | null, b: RelayOffer | null) =>
    a === b ||
    (a !== null &&
      b !== null &&
      a.serverId === b.serverId &&
      a.endpoint === b.endpoint &&
      a.useTls === b.useTls &&
      b64(a.daemonKey) === b64(b.daemonKey))
  if (same(link.relay, now)) return null
  const p2p = link.p2p ? { id: link.p2p, relay: link.p2pRelay } : null
  return formatPairingLink(link.lan, offer, link.name, p2p, link.use)
}

export function formatRelayOffer(serverId: string, publicKey: Uint8Array, endpoint: string, useTls: boolean): string {
  const offer = JSON.stringify({ v: 2, serverId, daemonPublicKeyB64: b64(publicKey), relay: { endpoint, useTls } })
  return `aries://relay/#offer=${b64url(utf8(offer))}`
}
