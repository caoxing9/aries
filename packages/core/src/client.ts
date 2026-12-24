// The connection to `aries-service`, whichever way it is reached (the Mac
// app's loopback WebSocket, the phone's encrypted channel through a LAN
// bridge or the relay; an `Opener` makes it): a hello first, then
// `{type: "session", message}` frames both ways. A request carries a
// `requestId`; its answer (`…_response` / `….response`, or `rpc_error`)
// carries it back. Everything else that comes is an event.

import { t, tf } from './i18n'

type Json = Record<string, unknown>

/** An open connection to the service, past any handshake of its way there. */
export interface Link {
  send(frame: string | Uint8Array): void
  onFrame(listener: (frame: string | Uint8Array) => void): void
  close(): void
  /** Settles when the connection ends, for whatever reason. */
  closed: Promise<void>
}

/** A connection opened, and the hello to say on it. `via`: how it was reached (`lan`, `relay`, `direct`, `local`). */
export interface Opened {
  link: Link
  hello: Json
  url: string
  via?: string
}

/** Opens a connection to the service; throws with why it could not. */
export type Opener = () => Promise<Opened>

export interface ClientOptions {
  /** A ping every so many ms, and the connection dropped after `deadMs` of silence (a relay that lost it, sleep). */
  pingMs?: number
  deadMs?: number
  /** The longest wait between attempts. */
  maxRetryMs?: number
  /**
   * How long an outage may last before it is shown as one: within it a
   * failed attempt still reads `connecting` (a network change, the switch
   * from the LAN to the relay), past it `closed`. `Infinity`: an outage that
   * retries is never `closed`; only a refusal is.
   */
  graceMs?: number
  /**
   * How long a session must have lasted for its loss to start the backoff
   * over (one quick retry, then from the shortest wait). A host that keeps
   * dropping sessions sooner backs off instead of being retried at once.
   */
  stableMs?: number
  /** How long a request made while connecting waits for the connection before it fails. */
  waitOpenMs?: number
}

/** A random request id (RFC 4122 v4), from the platform's cryptographic source. */
function uuid(): string {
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
  /** Whether the link is open past its hello (the service answered `server_info`). */
  private live = false
  /** When a frame last came. */
  private heardAt = 0
  private pending = new Map<string, Pending>()
  private listeners = new Set<EventListener>()
  private binaryListeners = new Set<(data: Uint8Array) => void>()
  private frameListeners = new Set<(frame: Json) => void>()
  private stateListeners = new Set<(state: ConnState) => void>()
  private latencyListeners = new Set<(ms: number | undefined) => void>()
  /** When each ping not answered yet went out, oldest first (pongs come back in order). */
  private pings: number[] = []
  /** The last few round trips (ms), newest last. */
  private rtts: number[] = []
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private attempt = 0
  private stopped = false
  /** When the present outage began (0: none, the session is up or never was tried). */
  private outageSince = 0
  /** When the session last opened. */
  private openedAt = 0
  /** Counts attempts to open: one made stale by a newer (a reconnect while it ran) is let go. */
  private generation = 0
  /** The link is being closed to connect anew (`reconnect`): no outage, and what still comes on it is let go. */
  private renewing = false
  state: ConnState = { status: 'connecting', attempt: 0 }
  /** The address last connected to (Settings › Connections shows it). */
  url = ''
  /** How it was reached last (`lan`, `relay`, `direct`, `local`). */
  via: string | undefined
  /** The round trip to the service now (ms): the median of the last pings', undefined until one came back. */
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

  /** Connects again now, without waiting out the backoff. */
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

  /** Binary frames: terminal output (`[opcode][slot][bytes]`), downloads. */
  onBinary(listener: (data: Uint8Array) => void): () => void {
    this.binaryListeners.add(listener)
    return () => this.binaryListeners.delete(listener)
  }

  /** Frames that are not the service's (a bridge's answers: `aries_push_info`, `aries_usage`…). */
  onFrame(listener: (frame: Json) => void): () => void {
    this.frameListeners.add(listener)
    return () => this.frameListeners.delete(listener)
  }

  /** Sends a frame of its own, past the service (to a bridge: `aries_push_register`…). Whether it went. */
  sendFrame(frame: Json): boolean {
    if (!this.isOpen()) return false
    this.link?.send(JSON.stringify(frame))
    return true
  }

  /** Sends `frame` and waits for the first frame of type `answer` that `match` accepts. */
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

  /** Sends a binary frame (uploads). */
  sendBinary(data: Uint8Array<ArrayBuffer>): void {
    if (this.isOpen()) this.link?.send(data)
  }

  /** The round trip as it changes (each pong), and undefined when the link goes. */
  onLatency(listener: (ms: number | undefined) => void): () => void {
    this.latencyListeners.add(listener)
    return () => this.latencyListeners.delete(listener)
  }

  onState(listener: (state: ConnState) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => this.stateListeners.delete(listener)
  }

  /** Sends a request and waits for its answer's payload. */
  async request<T extends Json = Json>(type: string, body: Json = {}, timeoutMs = 30_000): Promise<T> {
    if (!this.isOpen()) await this.whenOpen(Math.min(timeoutMs, this.options.waitOpenMs ?? 0))
    const requestId = uuid()
    return new Promise<T>((resolve, reject) => {
      if (!this.isOpen()) {
        reject(new ServiceError(t('Not connected to the service')))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new ServiceError(tf('{} timed out', type)))
      }, timeoutMs)
      this.pending.set(requestId, { resolve: resolve as (p: Json) => void, reject, timer })
      this.sendMessage({ ...body, type, requestId })
    })
  }

  /** Sends a message no answer is waited for (`agent_permission_response`, `terminal_input`). */
  send(type: string, body: Json = {}): void {
    if (this.isOpen()) this.sendMessage({ ...body, type })
  }

  /** Settles once the session is open, or after `ms` (at once if it is open, stopped, or `ms` is 0). */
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
    // An attempt after a failure keeps saying why the last one failed.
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
        // The bridge's own frames (`aries_push_info`, `aries_usage`…), and pongs.
        for (const listener of this.frameListeners) listener(parsed)
        return
      }
      const message = parsed.message as Json | undefined
      const type = typeof message?.type === 'string' ? message.type : ''
      const payload = (message?.payload as Json | undefined) ?? {}
      this.dispatch(type, payload)
    })
    link.send(JSON.stringify(opened.hello))
    // A ping now and then, which the service answers: a connection silent
    // for longer than `deadMs` is dead (a relay that dropped it, sleep).
    const { pingMs, deadMs = 25_000 } = this.options
    const ping = pingMs
      ? setInterval(() => {
          if (Date.now() - this.heardAt > deadMs) link.close()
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
      // After a session that was up, again at once: a network change, the relay
      // dropping it.
      const wasOpen = this.state.status === 'open'
      if (wasOpen && Date.now() - this.openedAt >= (this.options.stableMs ?? 0)) this.attempt = 0
      // The first loss of a session that lasted: again almost at once.
      this.retry(
        said ?? t('The connection to the service closed'),
        wasOpen && this.attempt === 0 ? 250 : undefined,
        said !== undefined,
      )
    }
  }

  /** Tells the connection to check itself now (the app came back, the network changed): a ping, and a new connection if none answers soon. */
  check(withinMs = 2500): void {
    const link = this.link
    if (!link || this.state.status !== 'open') {
      this.reconnect()
      return
    }
    const sent = Date.now()
    this.ping(link)
    setTimeout(() => {
      if (this.link === link && this.heardAt < sent) link.close()
    }, withinMs)
  }

  /** A ping on `link`, timed. A service that never answers keeps only the last few waiting. */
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
      // The round trip known at once, not a ping interval later.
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
    // `create_agent_request` is answered with a `status` (`agent_created`);
    // `schedule/list` with `schedule/list/response`.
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

  /** An event, told to who listens. */
  protected deliver(type: string, payload: Json): void {
    for (const listener of this.listeners) listener(type, payload)
  }

  /** Tries again after a wait; `refused` (the service said no): shown as closed at once, whatever the grace. */
  private retry(error: string, now?: number, refused = false): void {
    if (this.stopped) return
    this.attempt += 1
    const base = Math.min(500 * 2 ** (this.attempt - 1), this.options.maxRetryMs ?? 10_000)
    // A little jitter, so that devices that lost the same relay do not all come back at once.
    const retryInMs = now ?? Math.round(base * (0.85 + Math.random() * 0.3))
    if (!this.outageSince) this.outageSince = Date.now()
    // A short outage is still connecting: only one that outlasts the grace is shown as such.
    if (!refused && Date.now() - this.outageSince < (this.options.graceMs ?? 0))
      this.setState({ status: 'connecting', attempt: this.attempt, error, retryInMs })
    else this.setState({ status: 'closed', error, retryInMs })
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.connect()
    }, retryInMs)
  }
}
