import WebSocket from 'ws'
import type { EndpointResult } from '../../shared/bridge'
import { askWarning, type BorrowAnswer, type BorrowAsk, visible } from '../../shared/borrow'
import { isObject, str } from '../bridge/files'
import type { Lender } from './lender'

type Json = Record<string, unknown>
type Asked = Omit<BorrowAsk, 'id'>

export interface Computer {
  id: string
  name: string
  trusted: boolean
}

export interface DeskOptions {
  homes: () => string[]
  computers: () => Computer[]
  local: (home: string) => Promise<EndpointResult>
  endpoint: (host: string) => Promise<EndpointResult>
  lender: Lender
  retryMs?: number
}

export class Desk {
  private readonly brokers = new Map<string, Broker>()

  constructor(private readonly options: DeskOptions) {}

  refresh(): void {
    const homes = this.options.homes()
    for (const [home, broker] of this.brokers) {
      if (homes.includes(home)) continue
      broker.stop()
      this.brokers.delete(home)
    }
    const needed = this.options.computers().length > 0
    for (const home of homes) {
      const known = this.brokers.get(home)
      if (known) known.serve()
      else if (needed || this.options.lender.workersIn(home).length) {
        const broker = new Broker(home, this.options)
        this.brokers.set(home, broker)
        broker.serve()
      }
    }
  }

  stop(): void {
    for (const broker of this.brokers.values()) broker.stop()
    this.brokers.clear()
  }

  ask(home: string, ask: Asked, signal: AbortSignal): Promise<BorrowAnswer> {
    return this.brokers.get(home)?.ask(ask, signal) ?? Promise.resolve('no')
  }
}

class Broker {
  private ws: WebSocket | null = null
  private dialing = false
  private stopped = false
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private next = 1
  private readonly waiting = new Map<string, (said: Json | null) => void>()
  private readonly running = new Map<string, Promise<unknown>>()

  constructor(
    private readonly home: string,
    private readonly options: DeskOptions,
  ) {}

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.ws?.terminate()
    this.ended()
  }

  serve(): void {
    if (this.stopped) return
    if (!this.ws) return void this.dial()
    const places = this.options.lender.workersIn(this.home)
    void this.request({ type: 'peers/serve', computers: this.options.computers(), places }).then((said) => {
      for (const id of Array.isArray(said?.gone) ? said.gone : []) {
        if (places.some((place) => place.id === id)) this.options.lender.close(String(id))
      }
    })
  }

  ask(ask: Asked, signal: AbortSignal): Promise<BorrowAnswer> {
    if (signal.aborted || !this.ws) return Promise.resolve('no')
    const askId = String(this.next++)
    const { place, text, ...rest } = ask
    const what = { ...rest, text: visible(text), warning: askWarning(ask) }
    return new Promise((resolve) => {
      const gone = () => {
        this.send({ type: 'peers/unask', askId })
        resolve('no')
      }
      signal.addEventListener('abort', gone, { once: true })
      void this.request({ type: 'peers/ask', place, askId, ask: what }).then((said) => {
        signal.removeEventListener('abort', gone)
        const answer = said?.answer
        resolve(answer === 'once' || answer === 'always' ? answer : 'no')
      })
    })
  }

  private send(message: Json): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify({ type: 'session', message }))
    return true
  }

  private request(message: Json): Promise<Json | null> {
    const requestId = `d${this.next++}`
    return new Promise((resolve) => {
      this.waiting.set(requestId, resolve)
      if (this.send({ ...message, requestId })) return
      this.waiting.delete(requestId)
      resolve(null)
    })
  }

  private ended(): void {
    this.ws = null
    for (const resolve of this.waiting.values()) resolve(null)
    this.waiting.clear()
  }

  private again(): void {
    if (this.stopped || this.timer) return
    const wait = Math.min(this.options.retryMs ?? 30_000, 1000 * 2 ** this.failures++)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.dial()
    }, wait)
  }

  private async dial(): Promise<void> {
    if (this.dialing || this.ws || this.stopped) return
    this.dialing = true
    const at = await this.options.local(this.home).catch(() => null)
    this.dialing = false
    if (this.stopped || this.ws) return
    if (!at?.ok) return this.again()
    const ws = new WebSocket(at.endpoint.url, { handshakeTimeout: 15_000, perMessageDeflate: false })
    this.dialing = true
    ws.on('open', () => {
      const auth = { kind: 'localCredential', token: at.endpoint.token }
      ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, auth, capabilities: { events: false } }))
    })
    ws.on('message', (data, binary) => {
      if (binary) return
      let frame: unknown
      try {
        frame = JSON.parse(String(data))
      } catch {
        return
      }
      const message = isObject(frame) && isObject(frame.message) ? frame.message : null
      const payload = isObject(message?.payload) ? message.payload : null
      if (!message || !payload) return
      if (payload.status === 'server_info' && !this.ws) {
        this.dialing = false
        if (this.stopped) return ws.terminate()
        this.ws = ws
        this.failures = 0
        this.serve()
        return
      }
      if (message.type === 'peers.call') return void this.answer(ws, payload)
      const id = str(payload.requestId)
      const resolve = id ? this.waiting.get(id) : undefined
      if (!id || !resolve) return
      this.waiting.delete(id)
      resolve(message.type === 'rpc_error' ? null : payload)
    })
    ws.on('error', () => {})
    ws.on('close', () => {
      this.dialing = false
      if (this.ws === ws) this.ended()
      this.again()
    })
  }

  private async answer(ws: WebSocket, call: Json): Promise<void> {
    const worker = str(call.worker) ?? str(call.place) ?? String(call.callId)
    const before = this.running.get(worker) ?? Promise.resolve()
    const own = before.then(() => this.done(call))
    const settled = own.catch(() => {})
    this.running.set(worker, settled)
    let said: Json
    try {
      said = { result: await own }
    } catch (error) {
      said = { error: (error as Error).message }
    }
    if (this.running.get(worker) === settled) this.running.delete(worker)
    if (ws.readyState === WebSocket.OPEN)
      ws.send(
        JSON.stringify({ type: 'session', message: { type: 'peers/result', callId: String(call.callId), ...said } }),
      )
  }

  private async done(call: Json): Promise<Json> {
    const { lender } = this.options
    const host = str(call.host)
    if (!host || !this.options.computers().some((c) => c.id === host))
      throw new Error('That computer is no longer paired for its agents')
    const place = str(call.place)
    switch (call.op) {
      case 'endpoint': {
        const at = await this.options.endpoint(host)
        if (!at.ok) throw new Error(at.error)
        return { url: at.endpoint.url, token: at.endpoint.token }
      }
      case 'open': {
        const [folder, id] = [str(call.folder), str(call.worker)]
        if (!folder || !id) throw new Error('The folder is missing')
        return lender.openFor(host, folder, { id, home: this.home, readOnly: call.readOnly !== false }, place)
      }
      case 'unasked':
      case 'close': {
        if (!place || lender.workerOf(place)?.home !== this.home) return {}
        if (call.op === 'close') lender.close(place)
        else lender.setUnasked(place, str(call.agentId) ?? '', call.on === true)
        return {}
      }
      default:
        throw new Error('Unknown request')
    }
  }
}
