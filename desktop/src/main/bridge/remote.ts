// Reaching another computer's service, as the NSH app's connection does
// (`src/daemon/connection.rs`: `endpoint_for`, `session`,
// `relay_handshake`): a pairing link's LAN bridge when it answers here (found
// by Bonjour or at an address pairing gave), else its place at the relay,
// both end to end encrypted with the pairing token as the first frame; or an
// address reached directly (LAN, Tailscale, a tunnel) with the service's
// password.
//
// The renderer talks to the service the same way whichever host it is: a
// WebSocket on loopback and a hello with a credential. For another host
// that socket is this proxy's, which holds the keys and the password, so
// they never reach the page.

import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import { find } from './bonjour'
import { b64, type Channel, type Frame, Handshake } from '@sophon/bridge/channel'
import { isObject } from './files'
import { offerUrl, parsePairingLink, type RelayOffer } from '@sophon/bridge/links'
import { deviceName, reachable } from './net'
import { Socket } from './socket'

export type Via = 'lan' | 'relay' | 'direct'

/** A session with the host's service, past its handshake and token. */
export interface Upstream {
  via: Via
  send(frame: Frame): void
  onFrame(listener: (frame: Frame) => void): void
  close(): void
  closed: Promise<void>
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
export async function handshake(socket: Socket, daemonKey: Uint8Array, ms = 20_000): Promise<Channel> {
  const hs = new Handshake(daemonKey)
  const deadline = Date.now() + ms
  socket.send(hs.hello)
  let lastHello = Date.now()
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error('The computer did not answer through the relay; is Sophon running there?')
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
async function viaBridge(url: string, key: Uint8Array, token: string | null, via: Via, connectMs: number): Promise<Upstream> {
  const socket = await Socket.connect(url, connectMs)
  try {
    const channel = await handshake(socket, key, via === 'lan' ? 10_000 : 20_000)
    if (token) socket.send(channel.sender.seal(JSON.stringify({ type: 'sophon_bridge_auth', token, device: deviceName() })))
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
export async function lanNow(addrs: string, key: Uint8Array, bonjour = true): Promise<string | null> {
  const list = addrs.split(',').filter(Boolean)
  const probes = list.map((a) => reachable(a, 800).then((ok) => (ok ? a : null)))
  const named = bonjour ? find(b64(key), 900).catch(() => null) : Promise.resolve(null)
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
  /** Look for a bridge with Bonjour (off in tests). */
  bonjour?: boolean
}

/** Opens a session with the host at `url` (a pairing link, or an address). */
export async function connectHost(url: string, options: ConnectOptions = {}): Promise<Upstream> {
  const link = parsePairingLink(url)
  if (link) {
    const errors: string[] = []
    if (link.lan) {
      const found = await lanNow(link.lan.addrs, link.lan.key, options.bonjour !== false)
      if (found) {
        try {
          return await viaBridge(`ws://${found}/ws`, link.lan.key, link.lan.token, 'lan', 3000)
        } catch (error) {
          errors.push((error as Error).message)
        }
      }
    }
    // Away from its LAN: its place at the relay. Peer to peer (iroh) is not
    // tried: this app has none.
    if (link.relay) {
      const offer: RelayOffer = link.relay
      // Sophon's own place at the relay (the LAN bridge's key): the device
      // authenticates to it as on the LAN.
      const token = link.lan && b64(link.lan.key) === b64(offer.daemonKey) ? link.lan.token : null
      return viaBridge(offerUrl(offer), offer.daemonKey, token, 'relay', 10_000)
    }
    throw new Error(errors[0] ?? 'The computer is not on this network, and its pairing has no relay')
  }
  const socket = await Socket.connect(wsUrl(url), 10_000)
  return {
    via: 'direct',
    send: (frame) => socket.send(frame),
    onFrame: (listener) => socket.onFrame(listener),
    close: () => socket.close(),
    closed: socket.closed,
  }
}

export interface ProxyStatus {
  via: Via | null
  error: string | null
}

/**
 * A loopback WebSocket the renderer connects to as to its own service; each
 * connection opens a session with the remote host and passes frames both
 * ways. Its token is the credential the renderer says hello with.
 */
export class RemoteProxy {
  readonly token = randomBytes(24).toString('hex')
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private sessions = new Set<{ close: () => void }>()
  status: ProxyStatus = { via: null, error: null }

  constructor(
    readonly url: string,
    private readonly password: string | null,
    private readonly onStatus: (status: ProxyStatus) => void = () => {},
    private readonly options: ConnectOptions = {},
  ) {}

  async start(): Promise<string> {
    if (!this.server) {
      this.server = createServer((_req, res) => res.writeHead(426).end())
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject)
        this.server!.listen(0, '127.0.0.1', () => resolve())
      })
      this.wss = new WebSocketServer({ server: this.server, perMessageDeflate: false })
      this.wss.on('connection', (ws) => void this.serve(new Socket(ws)))
    }
    const address = this.server.address()
    return `ws://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/ws`
  }

  stop(): void {
    for (const s of this.sessions) s.close()
    this.wss?.close()
    this.server?.close()
    this.server = null
  }

  private setStatus(status: ProxyStatus): void {
    this.status = status
    this.onStatus(status)
  }

  private async serve(page: Socket): Promise<void> {
    const entry = { close: () => page.close() }
    this.sessions.add(entry)
    try {
      const first = await page.recv(15_000).catch(() => null)
      let hello: Record<string, unknown> | null = null
      try {
        const v = typeof first === 'string' ? (JSON.parse(first) as unknown) : null
        if (isObject(v) && v.type === 'hello') hello = v
      } catch {}
      const auth = isObject(hello?.auth) ? hello.auth : null
      if (!hello || auth?.token !== this.token) {
        page.send(JSON.stringify({ type: 'hello.rejected', reason: 'Not this app' }))
        return
      }
      let upstream: Upstream
      try {
        upstream = await connectHost(this.url, this.options)
      } catch (error) {
        const reason = (error as Error).message || 'Cannot reach the computer'
        this.setStatus({ via: null, error: reason })
        page.send(JSON.stringify({ type: 'hello.rejected', reason }))
        return
      }
      this.setStatus({ via: upstream.via, error: null })
      // The page's credential is this proxy's own: the host gets its
      // password, or nothing (a bridge adds its machine's credential).
      delete hello.auth
      if (this.password) hello.auth = { kind: 'password', password: this.password }
      let heard = Date.now()
      upstream.onFrame((frame) => {
        heard = Date.now()
        page.send(frame)
      })
      page.onFrame((frame) => upstream.send(frame))
      upstream.send(JSON.stringify(hello))
      // A ping every 10 s, which the service answers: a connection silent
      // for longer than 25 s is dead (a relay that dropped it, sleep).
      const ping = setInterval(() => {
        if (Date.now() - heard > 25_000) upstream.close()
        else upstream.send(JSON.stringify({ type: 'ping' }))
      }, 10_000)
      // Through the relay with a LAN bridge to find: looked for now and
      // then; when it answers, the page reconnects, and comes over the LAN.
      const link = upstream.via === 'relay' ? parsePairingLink(this.url) : null
      const lanCheck = link?.lan
        ? setInterval(() => {
            void lanNow(link.lan!.addrs, link.lan!.key, this.options.bonjour !== false).then((found) => {
              if (found) upstream.close()
            })
          }, 15_000)
        : null
      await Promise.race([upstream.closed, page.closed])
      clearInterval(ping)
      if (lanCheck) clearInterval(lanCheck)
      upstream.close()
    } finally {
      page.close()
      this.sessions.delete(entry)
    }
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
 * Asks the bridge at `addr` (whose key is `key`) to pair this computer, as
 * a phone does (`bridge.rs`'s `request_pair`): `onCode` gets the session's
 * code as soon as it is known, for the person to compare with the other
 * Mac's. The answer is a pairing link with a token of this device's own.
 * `signal` withdraws the request (the other Mac's prompt closes).
 */
export async function requestPair(addr: string, key: Uint8Array, device: string, onCode: (code: string) => void, signal?: AbortSignal): Promise<string> {
  const fail = (error: string) => new PairError({ kind: 'failed', error })
  let socket: Socket
  try {
    socket = await Socket.connect(`ws://${addr}/ws`, 5000)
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
    if (!code) throw fail("The computer's Sophon is too old to pair this way")
    onCode(code)
    socket.send(channel.sender.seal(JSON.stringify({ type: 'sophon_pair_request', device })))
    // As long as the other Mac's own wait, and a little more.
    for (;;) {
      const frame = await socket.recv(200_000).catch(() => null)
      if (frame === null || signal?.aborted) throw new PairError({ kind: 'refused' })
      const plain = channel.receiver.open(frame)
      if (typeof plain !== 'string') continue
      const answer = JSON.parse(plain) as Record<string, unknown>
      if (answer.type === 'sophon_pair_ok' && typeof answer.link === 'string') return answer.link
      throw new PairError(answer.busy === true ? { kind: 'busy' } : { kind: 'refused' })
    }
  } finally {
    signal?.removeEventListener('abort', withdraw)
    socket.close()
  }
}
