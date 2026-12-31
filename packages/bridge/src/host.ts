import { b64, type Channel, type ChannelOptions, type Frame, Handshake } from './channel'
import { type LinkUse, offerUrl, parsePairingLink, parseRelayOffer, type RelayOffer } from './links'
import { firstUpstream } from './race'
import { Socket, type WebSocketFactory } from './socket'

export type Via = 'lan' | 'p2p' | 'relay' | 'direct'

export interface Upstream {
  via: Via
  send(frame: Frame): void
  onFrame(listener: (frame: Frame) => void): void
  close(): void
  closed: Promise<void>
}

export interface HostEnv {
  webSocket: WebSocketFactory
  deviceName(): string
  reachable(addr: string, ms: number): Promise<boolean>
  find?(keyB64: string, ms: number): Promise<string | null>
  p2p?(id: string, relay: string | null, ms: number): Promise<string>
  p2pWarm?(relay: string | null): void
  p2pFailed?(id: string): void
  p2pResting?(id: string): boolean
}

export const P2P_MS = 8000
export const PATH_HEAD_START_MS = 2500

export function wsUrl(url: string): string {
  const u = url.trim()
  if (u.startsWith('ws://') || u.startsWith('wss://')) return u
  if (u.startsWith('https://')) return `wss://${u.slice(8).replace(/\/+$/, '')}/ws`
  if (u.startsWith('http://')) return `ws://${u.slice(7).replace(/\/+$/, '')}/ws`
  return `ws://${u.replace(/\/+$/, '')}/ws`
}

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

const isP2pWord = (text: string) => text.length < 512 && text.includes('_bridge_p2p"')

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
        if (typeof plain === 'string' && isP2pWord(plain) && told(plain, onP2p)) return
        listener(plain)
      }),
    close: () => socket.close(),
    closed: socket.closed,
  }
}

export type OnP2p = (id: string, relay: string | null, offer?: string | null) => void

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
  onSocket?: (socket: Socket) => void,
): Promise<Shaken> {
  const socket = await Socket.connect(env.webSocket, url, connectMs, onSocket)
  try {
    return { socket, channel: await handshake(socket, key, handshakeMs, options) }
  } catch (error) {
    socket.close()
    throw error
  }
}

function session(env: HostEnv, { socket, channel }: Shaken, token: string | null, via: Via, onP2p?: OnP2p): Upstream {
  if (token) {
    const auth: Record<string, unknown> = { type: 'aries_bridge_auth', token, device: env.deviceName() }
    if (env.p2p) auth.p2p = true
    socket.send(channel.sender.seal(JSON.stringify(auth)))
  }
  return sealed(socket, channel, via, onP2p)
}

async function viaBridge(
  env: HostEnv,
  url: string,
  key: Uint8Array,
  token: string | null,
  via: 'p2p' | 'relay',
  connectMs: number,
  onP2p?: OnP2p,
): Promise<Upstream> {
  const deflate = token !== null
  const shaken = await shake(env, url, key, connectMs, via === 'relay' ? 20_000 : 10_000, { deflate })
  return session(env, shaken, token, via, onP2p)
}

function lanBridge(env: HostEnv, addrs: string, key: Uint8Array): Promise<Shaken | null> {
  const list = [...new Set(addrs.split(',').filter(Boolean))]
  const asked = new Set<string>()
  const active = new Set<Socket>()
  return new Promise((resolve) => {
    let settled = false
    const settle = (found: Shaken | null) => {
      if (settled) {
        found?.socket.close()
        return
      }
      settled = true
      for (const s of active) {
        if (s !== found?.socket) s.close()
      }
      active.clear()
      resolve(found)
    }
    const track = (s: Socket) => {
      if (settled) {
        s.close()
        return
      }
      active.add(s)
      void s.closed.then(() => active.delete(s))
    }
    const ask = async (addr: string | null) => {
      if (!addr || settled || asked.has(addr)) return
      asked.add(addr)
      const shaken = await shake(env, `ws://${addr}/ws`, key, 2000, 3000, {}, track)
      if (settled) shaken.socket.close()
      else settle(shaken)
    }
    const tries = list.map((a) => env.reachable(a, 400).then((ok) => ask(ok ? a : null)))
    if (env.find) tries.push(env.find(b64(key), 500).then(ask))
    void Promise.allSettled(tries).then(() => settled || settle(null))
  })
}

export async function onLan(env: HostEnv, addrs: string, key: Uint8Array): Promise<boolean> {
  const found = await lanBridge(env, addrs, key)
  found?.socket.close()
  return found !== null
}

export type PathPreference = 'p2p' | 'relay'

export const PATH_PREFERENCES: readonly PathPreference[] = ['p2p', 'relay']

export interface ConnectOptions {
  skipLan?: boolean
  skipP2p?: boolean
  onP2p?: OnP2p
  prefer?: PathPreference
}

export async function connectHost(env: HostEnv, url: string, options: ConnectOptions = {}): Promise<Upstream> {
  const link = parsePairingLink(url)
  if (link) {
    const errors: string[] = []
    const lan = link.lan
    const p2p = lan && link.p2p && env.p2p && !options.skipP2p ? { id: link.p2p, relay: link.p2pRelay } : null
    if (p2p) env.p2pWarm?.(p2p.relay)
    if (lan && !options.skipLan) {
      const found = await lanBridge(env, lan.addrs, lan.key)
      if (found) return session(env, found, lan.token, 'lan', options.onP2p)
    }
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
    const resting = p2p !== null && env.p2pResting?.(p2p.id) === true
    const order = options.prefer === 'relay' || resting ? [viaRelay, viaP2p] : [viaP2p, viaRelay]
    const upstream = await firstUpstream(order, PATH_HEAD_START_MS)
    if (upstream) return upstream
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

export type PairFailure = { kind: 'refused' } | { kind: 'busy' } | { kind: 'failed'; error: string }

export class PairError extends Error {
  constructor(readonly failure: PairFailure) {
    super(failure.kind === 'failed' ? failure.error : failure.kind)
  }
}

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
    for (;;) {
      const frame = await socket.recv(200_000).catch(() => null)
      if (frame === null || signal?.aborted) throw new PairError({ kind: 'refused' })
      const plain = channel.receiver.open(frame)
      if (typeof plain !== 'string') continue
      const answer = JSON.parse(plain) as Record<string, unknown>
      if (answer.type === 'aries_pair_ok' && typeof answer.link === 'string') {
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
