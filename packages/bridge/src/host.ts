// Reaching a computer's service, as a phone does: a pairing link's LAN
// bridge when it answers here (found by Bonjour or at an address pairing
// gave), else its place at the relay when the link has one, else the
// bridge peer to peer (when the platform can), all end to end encrypted
// with the pairing token as the first frame; or an address reached directly (LAN, Tailscale, a
// tunnel) with the service's password. The Mac app uses it to reach another
// computer, the phone app to reach every one.

import { b64, type Channel, type ChannelOptions, type Frame, Handshake } from './channel'
import { type LinkUse, offerUrl, parsePairingLink, parseRelayOffer, type RelayOffer } from './links'
import { Socket, type WebSocketFactory } from './socket'

export type Via = 'lan' | 'p2p' | 'relay' | 'direct'

/** A session with the host's service, past its handshake and token. */
export interface Upstream {
  via: Via
  send(frame: Frame): void
  onFrame(listener: (frame: Frame) => void): void
  close(): void
  closed: Promise<void>
}

/** What reaching a host takes of the platform. */
export interface HostEnv {
  /** Opens a WebSocket. */
  webSocket: WebSocketFactory
  /** This device's name, as the computer lists it. */
  deviceName(): string
  /** Whether `addr` (`host:port`) takes a connection within `ms`. */
  reachable(addr: string, ms: number): Promise<boolean>
  /** Where Bonjour finds the bridge whose key is `keyB64`, if it does within `ms`. */
  find?(keyB64: string, ms: number): Promise<string | null>
  /**
   * A loopback `host:port` whose connections reach, peer to peer, the
   * computer whose endpoint is `id` (found through `relay`): throws when it
   * is not reached within `ms`. Missing: no peer to peer on this platform.
   */
  p2p?(id: string, relay: string | null, ms: number): Promise<string>
  /** The endpoint on `relay` made now, while the LAN is looked at. */
  p2pWarm?(relay: string | null): void
  /** Peer to peer to `id` came to nothing (not reached, or no handshake over it). */
  p2pFailed?(id: string): void
  /**
   * Whether peer to peer to `id` failed a moment ago: the relay is tried
   * before it then, and it after the relay, never left out.
   */
  p2pResting?(id: string): boolean
}

/** How long the computer is given to answer peer to peer. */
export const P2P_MS = 8000

/** A saved host's address as a WebSocket URL: a bare `host:port` gets `ws://…/ws`. */
export function wsUrl(url: string): string {
  const u = url.trim()
  if (u.startsWith('ws://') || u.startsWith('wss://')) return u
  if (u.startsWith('https://')) return `wss://${u.slice(8).replace(/\/+$/, '')}/ws`
  if (u.startsWith('http://')) return `ws://${u.slice(7).replace(/\/+$/, '')}/ws`
  return `ws://${u.replace(/\/+$/, '')}/ws`
}

/**
 * The end-to-end handshake as a phone runs it: the hello every second
 * until the other end is ready (the relay may not have it yet).
 */
export async function handshake(
  socket: Socket,
  daemonKey: Uint8Array,
  ms = 20_000,
  options: ChannelOptions = {},
): Promise<Channel> {
  const hs = new Handshake(daemonKey, options)
  const deadline = Date.now() + ms
  socket.send(hs.hello)
  let lastHello = Date.now()
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error('The computer did not answer through the relay; is Aries running there?')
    let frame: Frame | null
    try {
      frame = await socket.recv(Math.min(left, Math.max(1, 1000 - (Date.now() - lastHello))))
    } catch {
      socket.send(hs.hello)
      lastHello = Date.now()
      continue
    }
    if (frame === null) throw new Error('The connection closed during the handshake')
    if (typeof frame !== 'string') continue
    const done = hs.finish(frame)
    if (done) return done
  }
}

/**
 * Whether a frame is a bridge's word on peer to peer (asked with the
 * token): Aries's (`aries_bridge_p2p`), or a Sophon Mac's
 * (`sophon_bridge_p2p`, whose endpoint takes another protocol: dropped).
 * Short frames only: the service's are not looked through.
 */
const isP2pWord = (text: string) => text.length < 512 && text.includes('_bridge_p2p"')

/** An end-to-end session: every frame sealed for the other end and opened from it. */
function sealed(socket: Socket, channel: Channel, via: Via, onP2p?: OnP2p): Upstream {
  return {
    via,
    send: (frame) => socket.send(channel.sender.seal(frame)),
    onFrame: (listener) =>
      socket.onFrame((frame) => {
        let plain: Frame | null
        try {
          plain = channel.receiver.open(frame)
        } catch {
          socket.close()
          return
        }
        if (plain === null) return
        // The bridge's own word, not the service's.
        if (typeof plain === 'string' && isP2pWord(plain) && told(plain, onP2p)) return
        listener(plain)
      }),
    close: () => socket.close(),
    closed: socket.closed,
  }
}

/**
 * Told how the bridge is reached peer to peer (its endpoint's id and
 * relay) and, by a bridge new enough to say, its place at the relay now
 * (`offer`: a relay offer, `null` for none; `undefined`: not said).
 */
export type OnP2p = (id: string, relay: string | null, offer?: string | null) => void

/** Whether `text` was the bridge's word on peer to peer (taken here, not the app's). */
function told(text: string, onP2p?: OnP2p): boolean {
  let v: { type?: unknown; id?: unknown; relay?: unknown; offer?: unknown }
  try {
    v = JSON.parse(text) as typeof v
  } catch {
    return false
  }
  if (v.type === 'sophon_bridge_p2p') return true
  if (v.type !== 'aries_bridge_p2p') return false
  if (typeof v.id === 'string' && /^[A-Za-z0-9]+$/.test(v.id)) {
    const relay = typeof v.relay === 'string' && v.relay.startsWith('https://') ? v.relay : null
    const offer =
      v.offer === null ? null : typeof v.offer === 'string' && parseRelayOffer(v.offer) ? v.offer : undefined
    onP2p?.(v.id, relay, offer)
  }
  return true
}

/** A socket to a bridge past its handshake: the other end holds the key. Nothing said over it yet. */
interface Shaken {
  socket: Socket
  channel: Channel
}

async function shake(
  env: HostEnv,
  url: string,
  key: Uint8Array,
  connectMs: number,
  handshakeMs: number,
  options: ChannelOptions = {},
): Promise<Shaken> {
  const socket = await Socket.connect(env.webSocket, url, connectMs)
  try {
    return { socket, channel: await handshake(socket, key, handshakeMs, options) }
  } catch (error) {
    socket.close()
    throw error
  }
}

/** The session over a bridge's socket: its pairing token is the first frame. */
function session(env: HostEnv, { socket, channel }: Shaken, token: string | null, via: Via, onP2p?: OnP2p): Upstream {
  if (token) {
    const auth: Record<string, unknown> = { type: 'aries_bridge_auth', token, device: env.deviceName() }
    // What this device can use, it asks for: how the bridge is reached peer to peer.
    if (env.p2p) auth.p2p = true
    socket.send(channel.sender.seal(JSON.stringify(auth)))
  }
  return sealed(socket, channel, via, onP2p)
}

/** Through a bridge away from the LAN (peer to peer, or at the relay): the handshake, then its pairing token. */
async function viaBridge(
  env: HostEnv,
  url: string,
  key: Uint8Array,
  token: string | null,
  via: 'p2p' | 'relay',
  connectMs: number,
  onP2p?: OnP2p,
): Promise<Upstream> {
  // Away from the LAN, where bytes are what is short, records are deflated.
  // Offered to Aries's own bridge alone (the one a token is for): how
  // another daemon takes a flag it does not know is not ours to say.
  const deflate = token !== null
  const shaken = await shake(env, url, key, connectMs, via === 'relay' ? 20_000 : 10_000, { deflate })
  return session(env, shaken, token, via, onP2p)
}

/**
 * The paired host's bridge on this network, if it is here: where Bonjour
 * finds it, or at one of pairing's addresses, all asked at once; the first
 * past the handshake. That an address takes a connection says nothing: a
 * proxy's TUN mode takes one to any address, and another device may have
 * the computer's old one.
 */
function lanBridge(env: HostEnv, addrs: string, key: Uint8Array): Promise<Shaken | null> {
  const list = [...new Set(addrs.split(',').filter(Boolean))]
  const asked = new Set<string>()
  return new Promise((resolve) => {
    let settled = false
    const settle = (found: Shaken | null) => {
      settled = true
      resolve(found)
    }
    const ask = async (addr: string | null) => {
      if (!addr || settled || asked.has(addr)) return
      asked.add(addr)
      const shaken = await shake(env, `ws://${addr}/ws`, key, 2000, 3000)
      if (settled) shaken.socket.close()
      else settle(shaken)
    }
    // A healthy LAN answers in tens of milliseconds; the short bounds let a
    // device away from home give up on the LAN fast and move to peer to peer.
    const tries = list.map((a) => env.reachable(a, 400).then((ok) => ask(ok ? a : null)))
    if (env.find) tries.push(env.find(b64(key), 500).then(ask))
    void Promise.allSettled(tries).then(() => settled || settle(null))
  })
}

/** Whether a paired host's bridge answers on this network now, and is that host's (it holds `key`). */
export async function onLan(env: HostEnv, addrs: string, key: Uint8Array): Promise<boolean> {
  const found = await lanBridge(env, addrs, key)
  found?.socket.close()
  return found !== null
}

/**
 * Which way away from the LAN is tried first: peer to peer (directly when
 * the two punch through, else through its relay), or the computer's place
 * at the relay. The other is tried after it, never left out.
 */
export type PathPreference = 'p2p' | 'relay'

export const PATH_PREFERENCES: readonly PathPreference[] = ['p2p', 'relay']

export interface ConnectOptions {
  /** Skip the LAN (on cellular, nothing there answers). */
  skipLan?: boolean
  /** Skip peer to peer (it failed a moment ago). */
  skipP2p?: boolean
  /** The bridge says how it is reached peer to peer: worth keeping with the pairing link. */
  onP2p?: OnP2p
  /** Which way is tried first away from the LAN (`p2p` unless said). */
  prefer?: PathPreference
}

/** Opens a session with the host at `url` (a pairing link, or an address). */
export async function connectHost(env: HostEnv, url: string, options: ConnectOptions = {}): Promise<Upstream> {
  const link = parsePairingLink(url)
  if (link) {
    const errors: string[] = []
    const lan = link.lan
    const p2p = lan && link.p2p && env.p2p && !options.skipP2p ? { id: link.p2p, relay: link.p2pRelay } : null
    // Joining the relay for peer to peer takes a moment: better spent while
    // the LAN is looked at, as peer to peer is the path preferred after it.
    if (p2p) env.p2pWarm?.(p2p.relay)
    if (lan && !options.skipLan) {
      const found = await lanBridge(env, lan.addrs, lan.key)
      if (found) return session(env, found, lan.token, 'lan', options.onP2p)
    }
    // Away from its LAN peer to peer is preferred: directly when the two
    // punch through, else through the relay for peer to peer.
    const viaP2p = async (): Promise<Upstream | null> => {
      if (!lan || !p2p || !env.p2p) return null
      try {
        const at = await env.p2p(p2p.id, p2p.relay, P2P_MS)
        return await viaBridge(env, `ws://${at}/ws`, lan.key, lan.token, 'p2p', 3000, options.onP2p)
      } catch (error) {
        env.p2pFailed?.(p2p.id)
        errors.push((error as Error).message)
        return null
      }
    }
    // The relay: a fallback for when peer to peer does not come through.
    // Its place at the relay uses the LAN bridge's key, so the device
    // authenticates to it as on the LAN.
    const viaRelay = async (): Promise<Upstream | null> => {
      if (!link.relay) return null
      const offer: RelayOffer = link.relay
      const token = lan && b64(lan.key) === b64(offer.daemonKey) ? lan.token : null
      try {
        return await viaBridge(env, offerUrl(offer), offer.daemonKey, token, 'relay', 10_000, options.onP2p)
      } catch (error) {
        errors.push((error as Error).message)
        return null
      }
    }
    // The relay first when that is preferred, or when peer to peer failed a
    // moment ago; then the other all the same (the relay may be down, or
    // gone from this Mac).
    const resting = p2p !== null && env.p2pResting?.(p2p.id) === true
    const order = options.prefer === 'relay' || resting ? [viaRelay, viaP2p] : [viaP2p, viaRelay]
    for (const attempt of order) {
      const upstream = await attempt()
      if (upstream) return upstream
    }
    throw new Error(
      link.relay || p2p
        ? (errors.at(-1) ?? 'The computer did not answer')
        : (errors[0] ?? 'The computer is not on this network, and its pairing has no relay'),
    )
  }
  const socket = await Socket.connect(env.webSocket, wsUrl(url), 10_000)
  return {
    via: 'direct',
    send: (frame) => socket.send(frame),
    onFrame: (listener) => socket.onFrame(listener),
    close: () => socket.close(),
    closed: socket.closed,
  }
}

/** Why a pairing request came to nothing. */
export type PairFailure = { kind: 'refused' } | { kind: 'busy' } | { kind: 'failed'; error: string }

export class PairError extends Error {
  constructor(readonly failure: PairFailure) {
    super(failure.kind === 'failed' ? failure.error : failure.kind)
  }
}

/**
 * Asks the bridge at `addr` (whose key is `key`) to pair this device:
 * `onCode` gets the session's code as soon as it is known, for the person
 * to compare with the computer's. The answer is a pairing link with a
 * token of this device's own. `signal` withdraws the request (the
 * computer's prompt closes). `use`: what it asks for, everything there or
 * only the agents.
 */
export async function requestPair(
  env: HostEnv,
  addr: string,
  key: Uint8Array,
  device: string,
  onCode: (code: string) => void,
  signal?: AbortSignal,
  use: LinkUse = 'all',
): Promise<string> {
  const fail = (error: string) => new PairError({ kind: 'failed', error })
  let socket: Socket
  try {
    socket = await Socket.connect(env.webSocket, `ws://${addr}/ws`, 5000)
  } catch {
    throw fail('The computer did not answer')
  }
  const withdraw = () => socket.close()
  signal?.addEventListener('abort', withdraw)
  try {
    const channel = await handshake(socket, key, 10_000).catch(() => {
      throw fail('No answer to the handshake')
    })
    const code = channel.sender.pairingCode()
    if (!code) throw fail("The computer's Aries is too old to pair this way")
    onCode(code)
    socket.send(
      channel.sender.seal(JSON.stringify({ type: 'aries_pair_request', device, ...(use === 'agents' ? { use } : {}) })),
    )
    // As long as the computer's own wait, and a little more.
    for (;;) {
      const frame = await socket.recv(200_000).catch(() => null)
      if (frame === null || signal?.aborted) throw new PairError({ kind: 'refused' })
      const plain = channel.receiver.open(frame)
      if (typeof plain !== 'string') continue
      const answer = JSON.parse(plain) as Record<string, unknown>
      if (answer.type === 'aries_pair_ok' && typeof answer.link === 'string') {
        // One from before there were two kinds gave everything: not what was asked for.
        if (use === 'agents' && parsePairingLink(answer.link)?.use !== 'agents')
          throw fail('update Aries on that computer first')
        return answer.link
      }
      throw new PairError(answer.busy === true ? { kind: 'busy' } : { kind: 'refused' })
    }
  } finally {
    signal?.removeEventListener('abort', withdraw)
    socket.close()
  }
}
