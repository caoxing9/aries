import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import WebSocket, { WebSocketServer } from 'ws'
import * as host from '@aries/bridge/host'
import type { WebSocketLike } from '@aries/bridge/socket'
import { find } from './bonjour'
import { isObject } from './files'
import { type LinkUse, parsePairingLink } from '@aries/bridge/links'
import { deviceName, reachable } from './net'
import type { P2pDialer } from './p2p'
import { Socket } from './socket'

export { handshake, PairError, type PairFailure, type Upstream, type Via, wsUrl } from '@aries/bridge/host'
type Upstream = host.Upstream
type Via = host.Via

export interface ConnectOptions {
  bonjour?: boolean
  dialer?: P2pDialer | null
  prefer?: () => host.PathPreference
}

function env(options: ConnectOptions = {}): host.HostEnv {
  const dialer = options.dialer
  return {
    webSocket: (url) => new WebSocket(url, { perMessageDeflate: false }) as unknown as WebSocketLike,
    deviceName,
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

export const connectHost = (url: string, options: ConnectOptions = {}): Promise<Upstream> =>
  host.connectHost(env(options), url, { prefer: options.prefer?.() })

export const requestPair = (
  addr: string,
  key: Uint8Array,
  device: string,
  onCode: (code: string) => void,
  signal?: AbortSignal,
  use?: LinkUse,
): Promise<string> => host.requestPair(env(), addr, key, device, onCode, signal, use)

export interface ProxyStatus {
  via: Via | null
  error: string | null
}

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
      delete hello.auth
      if (this.password) hello.auth = { kind: 'password', password: this.password }
      let heard = Date.now()
      upstream.onFrame((frame) => {
        heard = Date.now()
        page.send(frame)
      })
      upstream.send(JSON.stringify(hello))
      page.onFrame((frame) => upstream.send(frame))
      const ping = setInterval(() => {
        if (Date.now() - heard > 25_000) upstream.close()
        else upstream.send(JSON.stringify({ type: 'ping' }))
      }, 10_000)
      const link = upstream.via === 'relay' ? parsePairingLink(this.url) : null
      const lanCheck = link?.lan
        ? setInterval(() => {
            void host.onLan(env(this.options), link.lan!.addrs, link.lan!.key).then((here) => {
              if (here) upstream.close()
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
