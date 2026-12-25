import WebSocket from 'ws'
import type { Frame } from '@aries/bridge/channel'

export class TimeoutError extends Error {}

export const MAX_QUEUE_FRAMES = 256
export const HIGH_WATER_BYTES = 4 * 1024 * 1024
export const LOW_WATER_BYTES = 1 * 1024 * 1024
export const MAX_BUFFERED_BYTES = 16 * 1024 * 1024

interface RawSocket {
  pause(): void
  resume(): void
  once?(event: 'drain', listener: () => void): void
  off?(event: 'drain', listener: () => void): void
  removeListener?(event: 'drain', listener: () => void): void
}

interface InternalSocket {
  _socket?: RawSocket
}

export class Socket {
  private queue: Frame[] = []
  private waiting: { resolve: (f: Frame | null) => void; timer?: ReturnType<typeof setTimeout> } | null = null
  private ended = false
  private listener: ((f: Frame) => void) | null = null
  private drainWaiters: (() => void)[] = []
  private drainSocket: RawSocket | null = null
  private drainListener: (() => void) | null = null
  readonly closed: Promise<void>

  constructor(readonly ws: WebSocket) {
    ws.binaryType = 'nodebuffer'
    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
      this.push(isBinary ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : buf.toString('utf8'))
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
        this.flushDrain()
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
      if (this.queue.length >= MAX_QUEUE_FRAMES) {
        this.queue = []
        this.close(1008, 'Queue overflow')
        return
      }
      this.queue.push(frame)
    }
  }

  private clearDrainListener(): void {
    if (this.drainSocket && this.drainListener) {
      if (this.drainSocket.off) this.drainSocket.off('drain', this.drainListener)
      else this.drainSocket.removeListener?.('drain', this.drainListener)
    }
    this.drainSocket = null
    this.drainListener = null
  }

  private armDrain(): void {
    if (this.ended || this.drainWaiters.length === 0 || this.drainListener) return
    const raw = (this.ws as WebSocket & InternalSocket)._socket
    if (!raw?.once) return
    const onSocketDrain = () => {
      this.drainSocket = null
      this.drainListener = null
      if (this.ended || this.ws.bufferedAmount <= LOW_WATER_BYTES) {
        this.flushDrain()
        return
      }
      if (this.drainWaiters.length > 0) this.armDrain()
    }
    this.drainSocket = raw
    this.drainListener = onSocketDrain
    raw.once('drain', onSocketDrain)
  }

  private flushDrain(): void {
    this.clearDrainListener()
    if (this.drainWaiters.length === 0) return
    const list = this.drainWaiters.splice(0)
    for (const cb of list) cb()
  }

  get isClosed(): boolean {
    return this.ended
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount
  }

  pause(): void {
    ;(this.ws as WebSocket & InternalSocket)._socket?.pause()
  }

  resume(): void {
    ;(this.ws as WebSocket & InternalSocket)._socket?.resume()
  }

  onDrain(cb: () => void): void {
    if (this.ended || this.ws.readyState === WebSocket.CLOSED || this.ws.bufferedAmount <= LOW_WATER_BYTES) {
      cb()
      return
    }
    this.drainWaiters.push(cb)
    this.armDrain()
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
    if (this.ws.readyState !== WebSocket.OPEN) return
    if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.close(1008, 'Slow consumer')
      return
    }
    if (this.drainWaiters.length > 0 || this.ws.bufferedAmount > HIGH_WATER_BYTES) {
      this.ws.send(frame, () => {
        if (this.ws.bufferedAmount <= LOW_WATER_BYTES) this.flushDrain()
      })
    } else {
      this.ws.send(frame)
    }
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
