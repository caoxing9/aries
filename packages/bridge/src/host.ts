// Reaching a computer's service, as a phone does: a pairing link's LAN
// bridge when it answers here (found by Bonjour or at an address pairing
// gave), else its place at the relay, both end to end encrypted with the
// pairing token as the first frame; or an address reached directly (LAN,
// Tailscale, a tunnel) with the service's password. The Mac app uses it to
// reach another computer, the phone app to reach every one.

import { b64, type Channel, type ChannelOptions, type Frame, Handshake } from './channel'
import { offerUrl, parsePairingLink, type RelayOffer } from './links'
import { Socket, type WebSocketFactory } from './socket'

export type Via = 'lan' | 'relay' | 'direct'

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
}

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

/** An end-to-end session: every frame sealed for the other end and opened from it. */
function sealed(socket: Socket, channel: Channel, via: Via): Upstream {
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
        if (plain !== null) listener(plain)
      }),
    close: () => socket.close(),
    closed: socket.closed,
  }
}

/** Through a bridge (on the LAN, or at the relay): the handshake, then its pairing token. */
async function viaBridge(
  env: HostEnv,
  url: string,
  key: Uint8Array,
  token: string | null,
  via: Via,
  connectMs: number,
): Promise<Upstream> {
  const socket = await Socket.connect(env.webSocket, url, connectMs)
  try {
    // Through the relay, where bytes are what is short, records are deflated.
    // Offered to Aries's own bridge alone (the one a token is for): how
    // another daemon takes a flag it does not know is not ours to say.
    const deflate = via === 'relay' && token !== null
    const channel = await handshake(socket, key, via === 'lan' ? 10_000 : 20_000, { deflate })
    if (token)
      socket.send(channel.sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token, device: env.deviceName() })))
    return sealed(socket, channel, via)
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
}

/** Opens a session with the host at `url` (a pairing link, or an address). */
export async function connectHost(env: HostEnv, url: string, options: ConnectOptions = {}): Promise<Upstream> {
  const link = parsePairingLink(url)
  if (link) {
    const errors: string[] = []
    if (link.lan && !options.skipLan) {
      const found = await lanNow(env, link.lan.addrs, link.lan.key)
      if (found) {
        try {
          return await viaBridge(env, `ws://${found}/ws`, link.lan.key, link.lan.token, 'lan', 3000)
        } catch (error) {
          errors.push((error as Error).message)
        }
      }
    }
    // Away from its LAN: its place at the relay.
    if (link.relay) {
      const offer: RelayOffer = link.relay
      // Aries's own place at the relay (the LAN bridge's key): the device
      // authenticates to it as on the LAN.
      const token = link.lan && b64(link.lan.key) === b64(offer.daemonKey) ? link.lan.token : null
      return viaBridge(env, offerUrl(offer), offer.daemonKey, token, 'relay', 10_000)
    }
    throw new Error(errors[0] ?? 'The computer is not on this network, and its pairing has no relay')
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
