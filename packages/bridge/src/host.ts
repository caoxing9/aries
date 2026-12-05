// Reaching a computer's service, as a phone does: a pairing link's LAN
// bridge when it answers here (found by Bonjour or at an address pairing
// gave), else its place at the relay when the link has one, else the
// bridge peer to peer (when the platform can), all end to end encrypted
// with the pairing token as the first frame; or an address reached directly (LAN, Tailscale, a
// tunnel) with the service's password. The Mac app uses it to reach another
// computer, the phone app to reach every one.

import { b64, type Channel, type ChannelOptions, type Frame, Handshake } from './channel'
import { offerUrl, parsePairingLink, type RelayOffer } from './links'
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

/** Told how the bridge is reached peer to peer: its endpoint's id and relay. */
export type OnP2p = (id: string, relay: string | null) => void

/** Whether `text` was the bridge's word on peer to peer (taken here, not the app's). */
function told(text: string, onP2p?: OnP2p): boolean {
  let v: { type?: unknown; id?: unknown; relay?: unknown }
  try {
    v = JSON.parse(text) as typeof v
  } catch {
    return false
  }
  if (v.type === 'sophon_bridge_p2p') return true
  if (v.type !== 'aries_bridge_p2p') return false
  if (typeof v.id === 'string' && /^[A-Za-z0-9]+$/.test(v.id))
    onP2p?.(v.id, typeof v.relay === 'string' && v.relay.startsWith('https://') ? v.relay : null)
  return true
}

/** Through a bridge (on the LAN, peer to peer, or at the relay): the handshake, then its pairing token. */
async function viaBridge(
  env: HostEnv,
  url: string,
  key: Uint8Array,
  token: string | null,
  via: Via,
  connectMs: number,
  onP2p?: OnP2p,
): Promise<Upstream> {
  const socket = await Socket.connect(env.webSocket, url, connectMs)
  try {
    // Away from the LAN, where bytes are what is short, records are deflated.
    // Offered to Aries's own bridge alone (the one a token is for): how
    // another daemon takes a flag it does not know is not ours to say.
    const deflate = via !== 'lan' && token !== null
    const channel = await handshake(socket, key, via === 'relay' ? 20_000 : 10_000, { deflate })
    if (token) {
      const auth: Record<string, unknown> = { type: 'aries_bridge_auth', token, device: env.deviceName() }
      // What this device can use, it asks for: how the bridge is reached peer to peer.
      if (env.p2p) auth.p2p = true
      socket.send(channel.sender.seal(JSON.stringify(auth)))
    }
    return sealed(socket, channel, via, onP2p)
  } catch (error) {
    socket.close()
    throw error
  }
}

/**
 * Where a paired host's bridge answers on this network now, if it is here:
 * where Bonjour finds it, else the first of pairing's addresses that takes
 * a connection. All asked at once, for under a second.
 */
export async function lanNow(env: HostEnv, addrs: string, key: Uint8Array): Promise<string | null> {
  const list = addrs.split(',').filter(Boolean)
  const probes = list.map((a) => env.reachable(a, 800).then((ok) => (ok ? a : null)))
  const named = env.find ? env.find(b64(key), 900).catch(() => null) : Promise.resolve(null)
  return new Promise((resolve) => {
    let left = probes.length + 1
    const one = (found: string | null) => {
      if (found) resolve(found)
      else if (--left === 0) resolve(null)
    }
    named.then(one)
    for (const p of probes) p.then(one)
  })
}

export interface ConnectOptions {
  /** Skip the LAN (on cellular, nothing there answers). */
  skipLan?: boolean
  /** Skip peer to peer (it failed a moment ago). */
  skipP2p?: boolean
  /** The bridge says how it is reached peer to peer: worth keeping with the pairing link. */
  onP2p?: OnP2p
}

/** Opens a session with the host at `url` (a pairing link, or an address). */
export async function connectHost(env: HostEnv, url: string, options: ConnectOptions = {}): Promise<Upstream> {
  const link = parsePairingLink(url)
  if (link) {
    const errors: string[] = []
    const lan = link.lan
    const p2p = lan && link.p2p && env.p2p && !options.skipP2p ? { id: link.p2p, relay: link.p2pRelay } : null
    // Joining the relay for peer to peer takes a moment: better spent while
    // the LAN is looked at, when peer to peer is what comes next.
    if (p2p && !link.relay) env.p2pWarm?.(p2p.relay)
    if (lan && !options.skipLan) {
      const found = await lanNow(env, lan.addrs, lan.key)
      if (found) {
        try {
          return await viaBridge(env, `ws://${found}/ws`, lan.key, lan.token, 'lan', 3000, options.onP2p)
        } catch (error) {
          errors.push((error as Error).message)
        }
      }
    }
    // Away from its LAN: its place at the relay, when one is set (the
    // relay comes first: it is what the person set up).
    if (link.relay) {
      const offer: RelayOffer = link.relay
      // Aries's own place at the relay (the LAN bridge's key): the device
      // authenticates to it as on the LAN.
      const token = lan && b64(lan.key) === b64(offer.daemonKey) ? lan.token : null
      const relayed = viaBridge(env, offerUrl(offer), offer.daemonKey, token, 'relay', 10_000, options.onP2p)
      // Nothing after it: its error is the one to say, as it always was.
      if (!p2p) return relayed
      try {
        return await relayed
      } catch (error) {
        errors.push((error as Error).message)
      }
    }
    // The relay not set, or not reaching it: the bridge peer to peer,
    // directly when the two punch through, else through the relay for peer
    // to peer.
    if (lan && p2p && env.p2p) {
      try {
        const at = await env.p2p(p2p.id, p2p.relay, P2P_MS)
        return await viaBridge(env, `ws://${at}/ws`, lan.key, lan.token, 'p2p', 3000, options.onP2p)
      } catch (error) {
        env.p2pFailed?.(p2p.id)
        errors.push((error as Error).message)
      }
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
 * computer's prompt closes).
 */
export async function requestPair(
  env: HostEnv,
  addr: string,
  key: Uint8Array,
  device: string,
  onCode: (code: string) => void,
  signal?: AbortSignal,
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
    socket.send(channel.sender.seal(JSON.stringify({ type: 'aries_pair_request', device })))
    // As long as the computer's own wait, and a little more.
    for (;;) {
      const frame = await socket.recv(200_000).catch(() => null)
      if (frame === null || signal?.aborted) throw new PairError({ kind: 'refused' })
      const plain = channel.receiver.open(frame)
      if (typeof plain !== 'string') continue
      const answer = JSON.parse(plain) as Record<string, unknown>
      if (answer.type === 'aries_pair_ok' && typeof answer.link === 'string') return answer.link
      throw new PairError(answer.busy === true ? { kind: 'busy' } : { kind: 'refused' })
    }
  } finally {
    signal?.removeEventListener('abort', withdraw)
    socket.close()
  }
}
