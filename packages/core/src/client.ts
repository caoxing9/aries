import { t, tf } from './i18n'

type Json = Record<string, unknown>

export interface Link {
  send(frame: string | Uint8Array): void
  onFrame(listener: (frame: string | Uint8Array) => void): void
  close(): void
  closed: Promise<void>
}

export interface Opened {
  link: Link
  hello: Json
  url: string
  via?: string
}

export type Opener = () => Promise<Opened>

export interface ClientOptions {
  pingMs?: number
  deadMs?: number
  maxRetryMs?: number
  graceMs?: number
  stableMs?: number
  waitOpenMs?: number
}

export function uuid(): string {
  const b = new Uint8Array(16)
  ;(globalThis as unknown as { crypto: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export type ConnState =
  | { status: 'connecting'; attempt: number; error?: string; retryInMs?: number }
  | { status: 'open'; hostname: string; version: string; via?: string }
  | { status: 'closed'; error: string; retryInMs: number }

export type EventListener = (type: string, payload: Json) => void

interface Pending {
  resolve: (payload: Json) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ServiceError extends Error {}

export class ServiceClient {
  private link: Link | null = null
  private live = false
  private heardAt = 0
  private pending = new Map<string, Pending>()
  private listeners = new Set<EventListener>()
  private binaryListeners = new Set<(data: Uint8Array) => void>()
  private frameListeners = new Set<(frame: Json) => void>()
  private stateListeners = new Set<(state: ConnState) => void>()
  private latencyListeners = new Set<(ms: number | undefined) => void>()
  private pings: number[] = []
  private rtts: number[] = []
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private attempt = 0
  private stopped = false
  private outageSince = 0
  private openedAt = 0
  private generation = 0
  private renewing = false
  state: ConnState = { status: 'connecting', attempt: 0 }
  url = ''
  via: string | undefined
  latency: number | undefined

  constructor(
    private readonly open: Opener,
    private readonly options: ClientOptions = {},
  ) {}

  start(): void {
    this.stopped = false
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.link?.close()
  }

  reconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.attempt = 0
    if (!this.link) {
      void this.connect()
      return
    }
    this.renewing = true
    this.live = false
    this.setState({ status: 'connecting', attempt: 0 })
    this.link.close()
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onBinary(listener: (data: Uint8Array) => void): () => void {
    this.binaryListeners.add(listener)
    return () => this.binaryListeners.delete(listener)
  }

  onFrame(listener: (frame: Json) => void): () => void {
    this.frameListeners.add(listener)
    return () => this.frameListeners.delete(listener)
  }

  sendFrame(frame: Json): boolean {
    if (!this.isOpen()) return false
    this.link?.send(JSON.stringify(frame))
    return true
  }

  ask(frame: Json, answer: string, match: (reply: Json) => boolean = () => true, timeoutMs = 30_000): Promise<Json> {
    return new Promise((resolve, reject) => {
      const off = this.onFrame((reply) => {
        if (reply.type !== answer || !match(reply)) return
        off()
        clearTimeout(timer)
        resolve(reply)
      })
      const timer = setTimeout(() => {
        off()
        reject(new ServiceError(tf('{} timed out', String(frame.type))))
      }, timeoutMs)
      if (!this.sendFrame(frame)) {
        off()
        clearTimeout(timer)
        reject(new ServiceError(t('Not connected to the service')))
      }
    })
  }

  sendBinary(data: Uint8Array<ArrayBuffer>): void {
    if (this.isOpen()) this.link?.send(data)
  }

  onLatency(listener: (ms: number | undefined) => void): () => void {
    this.latencyListeners.add(listener)
    return () => this.latencyListeners.delete(listener)
  }

  onState(listener: (state: ConnState) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => this.stateListeners.delete(listener)
  }

  async request<T extends Json = Json>(type: string, body: Json = {}, timeoutMs = 30_000): Promise<T> {
    if (!this.isOpen()) await this.whenOpen(Math.min(timeoutMs, this.options.waitOpenMs ?? 0))
    const requestId = uuid()
    return new Promise<T>((resolve, reject) => {
      if (!this.isOpen()) {
        reject(new ServiceError(t('Not connected to the service')))
        return
      }
      const link = this.link
      const sentAt = Date.now()
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        if (this.options.pingMs && link && this.link === link && this.heardAt <= sentAt) this.reconnect()
        reject(new ServiceError(tf('{} timed out', type)))
      }, timeoutMs)
      this.pending.set(requestId, { resolve: resolve as (p: Json) => void, reject, timer })
      this.sendMessage({ ...body, type, requestId })
    })
  }

  send(type: string, body: Json = {}): void {
    if (this.isOpen()) this.sendMessage({ ...body, type })
  }

  private whenOpen(ms: number): Promise<void> {
    if (this.isOpen() || this.stopped || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        off()
        resolve()
      }
      const timer = setTimeout(done, ms)
      const off = this.onState((state) => {
        if (state.status === 'open' && this.isOpen()) done()
      })
    })
  }

  private isOpen(): boolean {
    return this.state.status === 'open' && this.live && this.link !== null
  }

  private sendMessage(message: Json): void {
    this.link?.send(JSON.stringify({ type: 'session', message }))
  }

  private setState(state: ConnState): void {
    this.state = state
    for (const listener of this.stateListeners) listener(state)
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    const generation = ++this.generation
    const error = this.state.status === 'open' ? undefined : this.state.error
    this.setState({ status: 'connecting', attempt: this.attempt, ...(error ? { error } : {}) })
    let opened: Opened
    try {
      opened = await this.open()
    } catch (error) {
      if (!this.stopped && generation === this.generation)
        this.retry((error as Error).message || t('Could not reach the service'))
      return
    }
    if (this.stopped || generation !== this.generation) {
      opened.link.close()
      return
    }
    const { link } = opened
    this.url = opened.url
    this.via = opened.via
    this.link = link
    this.live = false
    this.pings = []
    this.rtts = []
    let said: string | undefined
    this.heardAt = Date.now()
    link.onFrame((frame) => {
      if (this.renewing) return
      this.heardAt = Date.now()
      if (typeof frame !== 'string') {
        for (const listener of this.binaryListeners) listener(frame)
        return
      }
      let parsed: Json
      try {
        parsed = JSON.parse(frame) as Json
      } catch {
        return
      }
      if (parsed.type === 'hello.rejected') {
        said = typeof parsed.reason === 'string' ? parsed.reason : t('The service refused this client')
        link.close()
        return
      }
      if (parsed.type === 'pong') this.ponged()
      if (parsed.type !== 'session') {
        for (const listener of this.frameListeners) listener(parsed)
        return
      }
      const message = parsed.message as Json | undefined
      const type = typeof message?.type === 'string' ? message.type : ''
      const payload = (message?.payload as Json | undefined) ?? {}
      this.dispatch(type, payload)
    })
    link.send(JSON.stringify(opened.hello))
    const { pingMs, deadMs = 25_000 } = this.options
    let tickedAt = Date.now()
    const ping = pingMs
      ? setInterval(() => {
          const now = Date.now()
          const suspended = now - tickedAt > pingMs * 2
          tickedAt = now
          if (suspended && this.isOpen()) this.probe(link)
          else if (now - this.heardAt > deadMs) link.close()
          else this.ping(link)
        }, pingMs)
      : null
    await link.closed
    if (ping) clearInterval(ping)
    if (this.link === link) this.link = null
    this.live = false
    this.setLatency(undefined)
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new ServiceError(t('The connection to the service closed')))
      this.pending.delete(id)
    }
    const renewing = this.renewing
    this.renewing = false
    if (this.stopped) return
    if (renewing) void this.connect()
    else {
      const wasOpen = this.state.status === 'open'
      if (wasOpen && Date.now() - this.openedAt >= (this.options.stableMs ?? 0)) this.attempt = 0
      this.retry(
        said ?? t('The connection to the service closed'),
        wasOpen && this.attempt === 0 ? 250 : undefined,
        said !== undefined,
      )
    }
  }

  check(): void {
    if (this.link && this.isOpen()) this.probe(this.link)
    else if (this.retryTimer) this.reconnect()
  }

  pathChanged(): void {
    if (this.link && this.isOpen()) this.probe(this.link)
    else this.reconnect()
  }

  private probe(link: Link, withinMs = 2500): void {
    const sent = Date.now()
    this.ping(link)
    setTimeout(() => {
      if (this.link === link && this.heardAt < sent) link.close()
    }, withinMs)
  }

  private ping(link: Link): void {
    this.pings.push(Date.now())
    if (this.pings.length > 4) this.pings.shift()
    link.send(JSON.stringify({ type: 'ping' }))
  }

  private ponged(): void {
    const sent = this.pings.shift()
    if (sent === undefined) return
    this.rtts.push(Date.now() - sent)
    if (this.rtts.length > 5) this.rtts.shift()
    const sorted = [...this.rtts].sort((a, b) => a - b)
    this.setLatency(sorted[Math.floor(sorted.length / 2)])
  }

  private setLatency(ms: number | undefined): void {
    if (ms === this.latency) return
    this.latency = ms
    for (const listener of this.latencyListeners) listener(ms)
  }

  private dispatch(type: string, payload: Json): void {
    if (type === 'status' && payload.status === 'server_info') {
      this.outageSince = 0
      this.openedAt = Date.now()
      this.live = true
      if (this.options.pingMs && this.link) this.ping(this.link)
      this.setState({
        status: 'open',
        hostname: typeof payload.hostname === 'string' ? payload.hostname : 'Aries',
        version: typeof payload.version === 'string' ? payload.version : '',
        via: this.via,
      })
      return
    }
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined
    const pending = requestId ? this.pending.get(requestId) : undefined
    const answers =
      type === 'rpc_error' ||
      type === 'status' ||
      type.endsWith('_response') ||
      type.endsWith('.response') ||
      type.endsWith('/response')
    if (pending && requestId && answers) {
      this.pending.delete(requestId)
      clearTimeout(pending.timer)
      if (type === 'rpc_error') {
        pending.reject(new ServiceError(typeof payload.error === 'string' ? payload.error : t('The service refused')))
      } else if (typeof payload.error === 'string' || payload.status === 'agent_create_failed') {
        pending.reject(
          new ServiceError(typeof payload.error === 'string' ? payload.error : t('Could not start the agent')),
        )
      } else {
        pending.resolve(payload)
      }
      return
    }
    this.deliver(type, payload)
  }

  protected deliver(type: string, payload: Json): void {
    for (const listener of this.listeners) listener(type, payload)
  }

  private retry(error: string, now?: number, refused = false): void {
    if (this.stopped) return
    this.attempt += 1
    const base = Math.min(500 * 2 ** (this.attempt - 1), this.options.maxRetryMs ?? 10_000)
    const retryInMs = now ?? Math.round(base * (0.85 + Math.random() * 0.3))
    if (!this.outageSince) this.outageSince = Date.now()
    if (!refused && Date.now() - this.outageSince < (this.options.graceMs ?? 0))
      this.setState({ status: 'connecting', attempt: this.attempt, error, retryInMs })
    else this.setState({ status: 'closed', error, retryInMs })
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.connect()
    }, retryInMs)
  }
}
