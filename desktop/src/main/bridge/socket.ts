import WebSocket from 'ws'
import type { Frame } from '@aries/bridge/channel'

export class TimeoutError extends Error {}

export class Socket {
  private queue: Frame[] = []
  private waiting: { resolve: (f: Frame | null) => void; timer?: ReturnType<typeof setTimeout> } | null = null
  private ended = false
  private listener: ((f: Frame) => void) | null = null
  readonly closed: Promise<void>

  constructor(readonly ws: WebSocket) {
    ws.binaryType = 'nodebuffer'
    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)
      this.push(isBinary ? new Uint8Array(buf) : buf.toString('utf8'))
    })
    this.closed = new Promise((resolve) => {
      const end = () => {
        if (this.ended) return
        this.ended = true
        const w = this.waiting
        this.waiting = null
        if (w) {
          clearTimeout(w.timer)
          w.resolve(null)
        }
        resolve()
      }
      ws.on('close', end)
      ws.on('error', end)
    })
  }

  static connect(url: string, ms: number, options: WebSocket.ClientOptions = {}): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: ms, perMessageDeflate: false, ...options })
      const socket = new Socket(ws)
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new TimeoutError('Timed out connecting'))
      }, ms)
      ws.once('open', () => {
        clearTimeout(timer)
        resolve(socket)
      })
      ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer)
        ws.terminate()
        reject(new Error(`Refused (${res.statusCode})`))
      })
      ws.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  private push(frame: Frame): void {
    if (this.listener) {
      this.listener(frame)
      return
    }
    const w = this.waiting
    if (w) {
      this.waiting = null
      clearTimeout(w.timer)
      w.resolve(frame)
    } else {
      this.queue.push(frame)
    }
  }

  get isClosed(): boolean {
    return this.ended
  }

  recv(ms?: number): Promise<Frame | null> {
    const next = this.queue.shift()
    if (next !== undefined) return Promise.resolve(next)
    if (this.ended) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const waiting: { resolve: (f: Frame | null) => void; timer?: ReturnType<typeof setTimeout> } = { resolve }
      if (ms !== undefined) {
        waiting.timer = setTimeout(() => {
          if (this.waiting === waiting) this.waiting = null
          reject(new TimeoutError('No answer'))
        }, ms)
      }
      this.waiting = waiting
    })
  }

  onFrame(listener: (f: Frame) => void): void {
    this.listener = listener
    const queued = this.queue
    this.queue = []
    for (const f of queued) listener(f)
  }

  send(frame: Frame): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(frame)
  }

  close(code?: number, reason?: string): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      try {
        this.ws.close(code, reason)
      } catch {
        this.ws.terminate()
      }
    }
    setTimeout(() => this.ws.terminate(), 3000).unref?.()
  }
}
