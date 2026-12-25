import type { Frame } from './channel'

export class TimeoutError extends Error {}

export interface WebSocketLike {
  binaryType: string
  readonly readyState: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: unknown) => void) | null
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

export type WebSocketFactory = (url: string) => WebSocketLike

const OPEN = 1
const CONNECTING = 0
export const MAX_QUEUED_FRAMES = 4096

function frameOf(data: unknown): Frame | null {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return null
}

export class Socket {
  private queue: (Frame | undefined)[] = []
  private queueHead = 0
  private waiting: { resolve: (f: Frame | null) => void; timer?: ReturnType<typeof setTimeout> } | null = null
  private ended = false
  private listener: ((f: Frame) => void) | null = null
  private finish!: () => void
  readonly closed: Promise<void>

  constructor(readonly ws: WebSocketLike) {
    ws.binaryType = 'arraybuffer'
    ws.onmessage = (event) => {
      const frame = frameOf(event.data)
      if (frame !== null) this.push(frame)
    }
    this.closed = new Promise((resolve) => {
      const end = () => {
        if (this.ended) return
        this.ended = true
        this.listener = null
        const w = this.waiting
        this.waiting = null
        if (w) {
          clearTimeout(w.timer)
          w.resolve(null)
        }
        resolve()
      }
      this.finish = end
      ws.onclose = end
      ws.onerror = end
    })
  }

  static connect(
    open: WebSocketFactory,
    url: string,
    ms: number,
    onSocket?: (socket: Socket) => void,
  ): Promise<Socket> {
    return new Promise((resolve, reject) => {
      let ws: WebSocketLike
      try {
        ws = open(url)
      } catch (error) {
        reject(error)
        return
      }
      const socket = new Socket(ws)
      onSocket?.(socket)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.close()
        reject(new TimeoutError('Timed out connecting'))
      }, ms)
      ws.onopen = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(socket)
      }
      void socket.closed.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error('Could not connect'))
      })
    })
  }

  private push(frame: Frame): void {
    if (this.ended) return
    if (this.listener) {
      this.listener(frame)
      return
    }
    const w = this.waiting
    if (w) {
      this.waiting = null
      clearTimeout(w.timer)
      w.resolve(frame)
      return
    }
    if (this.queue.length - this.queueHead >= MAX_QUEUED_FRAMES) {
      this.queue = []
      this.queueHead = 0
      this.finish()
      this.close(1008, 'Receive queue overflow')
      return
    }
    this.queue.push(frame)
  }

  private dequeue(): Frame | undefined {
    if (this.queueHead >= this.queue.length) return undefined
    const next = this.queue[this.queueHead]
    this.queue[this.queueHead++] = undefined
    if (this.queueHead === this.queue.length) {
      this.queue.length = 0
      this.queueHead = 0
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead)
      this.queueHead = 0
    }
    return next
  }

  get isClosed(): boolean {
    return this.ended
  }

  recv(ms?: number): Promise<Frame | null> {
    const next = this.dequeue()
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
    if (!this.ended) this.listener = listener
    const queued = this.queue
    const start = this.queueHead
    this.queue = []
    this.queueHead = 0
    for (let i = start; i < queued.length; i++) {
      const f = queued[i]
      if (f !== undefined) listener(f)
    }
  }

  send(frame: Frame): void {
    if (this.ws.readyState === OPEN) this.ws.send(frame)
  }

  close(code?: number, reason?: string): void {
    if (this.ws.readyState === OPEN || this.ws.readyState === CONNECTING) {
      try {
        this.ws.close(code, reason)
      } catch {}
    }
  }
}
