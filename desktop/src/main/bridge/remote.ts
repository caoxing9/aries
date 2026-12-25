import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import WebSocket, { WebSocketServer } from 'ws'
import * as host from '@aries/bridge/host'
import type { WebSocketLike } from '@aries/bridge/socket'
import { find, resetBrowsing } from './bonjour'
import { isObject } from './files'
import { type LinkUse, parsePairingLink } from '@aries/bridge/links'
import { deviceName, reachable, resolveDeviceName } from './net'
import type { P2pDialer } from './p2p'
import { Socket } from './socket'

export { handshake, PairError, type PairFailure, type Upstream, type Via, wsUrl } from '@aries/bridge/host'
type Upstream = host.Upstream
type Via = host.Via

const LAN_CHECK_MIN_MS = 15_000
export const LAN_CHECK_MAX_MS = 45_000

export interface ConnectOptions {
  bonjour?: boolean
  dialer?: P2pDialer | null
  prefer?: () => host.PathPreference
}

function env(options: ConnectOptions = {}, resolvedName?: string): host.HostEnv {
  const dialer = options.dialer
  return {
    webSocket: (url) => new WebSocket(url, { perMessageDeflate: false }) as unknown as WebSocketLike,
    deviceName: resolvedName ? () => resolvedName : deviceName,
    reachable,
    find: options.bonjour === false ? undefined : find,
    ...(dialer
      ? {
          p2p: (id: string, relay: string | null, ms: number) => dialer.forward(id, relay, ms),
          p2pWarm: (relay: string | null) => dialer.warm(relay),
          p2pFailed: (id: string) => dialer.failedFor(id),
          p2pResting: (id: string) => dialer.resting(id),
        }
      : {}),
  }
}

export async function connectHost(url: string, options: ConnectOptions = {}): Promise<Upstream> {
  const hasLan = options.bonjour !== false && !!parsePairingLink(url)?.lan
  const resolvedName = await resolveDeviceName()
  try {
    const upstream = await host.connectHost(env(options, resolvedName), url, { prefer: options.prefer?.() })
    if (hasLan && upstream.via !== 'lan') resetBrowsing()
    return upstream
  } catch (error) {
    if (hasLan) resetBrowsing()
    throw error
  }
}

export async function requestPair(
  addr: string,
  key: Uint8Array,
  device: string,
  onCode: (code: string) => void,
  signal?: AbortSignal,
  use?: LinkUse,
): Promise<string> {
  try {
    return await host.requestPair(env(), addr, key, device, onCode, signal, use)
  } catch (error) {
    if (!signal?.aborted) resetBrowsing()
    throw error
  }
}

export interface ProxyStatus {
  via: Via | null
  error: string | null
}

export class RemoteProxy {
  readonly token = randomBytes(24).toString('hex')
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private sessions = new Set<{ close: () => void; resetLan?: () => void }>()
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

  get activeSessions(): number {
    return this.sessions.size
  }

  resetLanCheck(): void {
    for (const s of this.sessions) s.resetLan?.()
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
    let ping: ReturnType<typeof setInterval> | null = null
    let lanTimer: ReturnType<typeof setTimeout> | null = null
    let upstream: Upstream | null = null
    let closed = false
    const entry: { close: () => void; resetLan?: () => void } = { close: () => page.close() }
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
      try {
        upstream = await connectHost(this.url, this.options)
      } catch (error) {
        const reason = (error as Error).message || 'Cannot reach the computer'
        this.setStatus({ via: null, error: reason })
        page.send(JSON.stringify({ type: 'hello.rejected', reason }))
        return
      }
      const active = upstream
      this.setStatus({ via: active.via, error: null })
      delete hello.auth
      if (this.password) hello.auth = { kind: 'password', password: this.password }
      let heard = Date.now()
      active.onFrame((frame) => {
        heard = Date.now()
        page.send(frame)
      })
      active.send(JSON.stringify(hello))
      page.onFrame((frame) => active.send(frame))
      ping = setInterval(() => {
        if (Date.now() - heard > 25_000) active.close()
        else active.send(JSON.stringify({ type: 'ping' }))
      }, 10_000)
      const link = active.via === 'relay' ? parsePairingLink(this.url) : null
      if (link?.lan) {
        const lan = link.lan
        let delay = LAN_CHECK_MIN_MS
        let inFlight = false
        const schedule = (ms: number) => {
          if (closed) return
          if (lanTimer) clearTimeout(lanTimer)
          lanTimer = setTimeout(() => {
            lanTimer = null
            void runCheck()
          }, ms)
        }
        const runCheck = async () => {
          if (closed || inFlight) return
          inFlight = true
          try {
            const here = await host.onLan(env(this.options), lan.addrs, lan.key)
            if (here && !closed) {
              active.close()
              return
            }
            if (!here && this.options.bonjour !== false) resetBrowsing()
          } catch {}
          inFlight = false
          delay = Math.min(delay * 2, LAN_CHECK_MAX_MS)
          schedule(delay)
        }
        entry.resetLan = () => {
          delay = LAN_CHECK_MIN_MS
          if (!inFlight) schedule(delay)
        }
        schedule(delay)
      }
      await Promise.race([active.closed, page.closed])
    } finally {
      closed = true
      if (ping) clearInterval(ping)
      if (lanTimer) clearTimeout(lanTimer)
      upstream?.close()
      page.close()
      this.sessions.delete(entry)
    }
  }
}
