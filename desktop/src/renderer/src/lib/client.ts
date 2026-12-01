// The connection to `sophon-service`: its WebSocket on the loopback
// address, opened with a hello that carries the local credential, then
// `{type: "session", message}` frames both ways. A request carries a
// `requestId`; its answer (`…_response` / `….response`, or `rpc_error`)
// carries it back. Everything else that comes is an event.

import { t, tf } from '@/i18n'
import type { EndpointResult } from '../../../shared/bridge'

type Json = Record<string, unknown>

export type ConnState =
  | { status: 'connecting'; attempt: number; error?: string }
  | { status: 'open'; hostname: string; version: string }
  | { status: 'closed'; error: string; retryInMs: number }

export type EventListener = (type: string, payload: Json) => void

interface Pending {
  resolve: (payload: Json) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ServiceError extends Error {}

const newId = (): string => crypto.randomUUID()

export class ServiceClient {
  private socket: WebSocket | null = null
  private pending = new Map<string, Pending>()
  private listeners = new Set<EventListener>()
  private binaryListeners = new Set<(data: Uint8Array) => void>()
  private stateListeners = new Set<(state: ConnState) => void>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private attempt = 0
  private stopped = false
  state: ConnState = { status: 'connecting', attempt: 0 }
  /** The address last connected to (Settings › Connections shows it). */
  url = ''

  constructor(private readonly endpoint: () => Promise<EndpointResult>) {}

  start(): void {
    this.stopped = false
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.socket?.close()
  }

  /** Connects again now, without waiting out the backoff. */
  reconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.attempt = 0
    if (this.socket) this.socket.close()
    else void this.connect()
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

  /** Sends a binary frame (uploads). */
  sendBinary(data: Uint8Array<ArrayBuffer>): void {
    if (this.isOpen()) this.socket?.send(data)
  }

  onState(listener: (state: ConnState) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => this.stateListeners.delete(listener)
  }

  /** Sends a request and waits for its answer's payload. */
  request<T extends Json = Json>(type: string, body: Json = {}, timeoutMs = 30_000): Promise<T> {
    const requestId = newId()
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

  private isOpen(): boolean {
    return this.state.status === 'open' && this.socket?.readyState === WebSocket.OPEN
  }

  private sendMessage(message: Json): void {
    this.socket?.send(JSON.stringify({ type: 'session', message }))
  }

  private setState(state: ConnState): void {
    this.state = state
    for (const listener of this.stateListeners) listener(state)
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    this.setState({ status: 'connecting', attempt: this.attempt })
    const found = await this.endpoint().catch((error: Error) => ({ ok: false as const, error: error.message }))
    if (this.stopped) return
    if (!found.ok) {
      this.retry(found.error)
      return
    }
    let socket: WebSocket
    try {
      this.url = found.endpoint.url
      socket = new WebSocket(found.endpoint.url)
    } catch (error) {
      this.retry((error as Error).message)
      return
    }
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    let said: string | undefined
    socket.onopen = () => {
      socket.send(
        JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token: found.endpoint.token } }),
      )
    }
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        const data = new Uint8Array(event.data)
        for (const listener of this.binaryListeners) listener(data)
        return
      }
      if (typeof event.data !== 'string') return
      let frame: Json
      try {
        frame = JSON.parse(event.data) as Json
      } catch {
        return
      }
      if (frame.type === 'hello.rejected') {
        said = typeof frame.reason === 'string' ? frame.reason : t('The service refused this client')
        socket.close()
        return
      }
      if (frame.type !== 'session') return
      const message = frame.message as Json | undefined
      const type = typeof message?.type === 'string' ? message.type : ''
      const payload = (message?.payload as Json | undefined) ?? {}
      this.dispatch(type, payload)
    }
    socket.onerror = () => {
      said ??= t('Could not reach the service')
    }
    socket.onclose = () => {
      if (this.socket === socket) this.socket = null
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new ServiceError(t('The connection to the service closed')))
        this.pending.delete(id)
      }
      if (!this.stopped) this.retry(said ?? t('The connection to the service closed'))
    }
  }

  private dispatch(type: string, payload: Json): void {
    if (type === 'status' && payload.status === 'server_info') {
      this.attempt = 0
      this.setState({
        status: 'open',
        hostname: typeof payload.hostname === 'string' ? payload.hostname : 'Sophon',
        version: typeof payload.version === 'string' ? payload.version : '',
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
        pending.reject(new ServiceError(typeof payload.error === 'string' ? payload.error : t('Could not start the agent')))
      } else {
        pending.resolve(payload)
      }
      return
    }
    for (const listener of this.listeners) listener(type, payload)
  }

  private retry(error: string): void {
    if (this.stopped) return
    this.attempt += 1
    const retryInMs = Math.min(500 * 2 ** (this.attempt - 1), 10_000)
    this.setState({ status: 'closed', error, retryInMs })
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.connect()
    }, retryInMs)
  }
}
