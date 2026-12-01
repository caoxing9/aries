// A WebSocket read one frame at a time: `recv` waits for the next frame
// (or the end), so a handshake reads like the steps it is. Written against
// the standard WebSocket interface, which the phone's React Native and the
// `ws` package in Electron's main process both offer.

import type { Frame } from './channel'

export class TimeoutError extends Error {}

/** What a WebSocket offers (the standard interface's part this uses). */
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

/** Opens a WebSocket to `url` (the platform's, or `ws`'s). */
export type WebSocketFactory = (url: string) => WebSocketLike

const OPEN = 1
const CONNECTING = 0

function frameOf(data: unknown): Frame | null {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return null
}

export class Socket {
  private queue: Frame[] = []
  private waiting: { resolve: (f: Frame | null) => void; timer?: ReturnType<typeof setTimeout> } | null = null
  private ended = false
  /** Called with each frame instead of queueing it, once set. */
  private listener: ((f: Frame) => void) | null = null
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
        const w = this.waiting
        this.waiting = null
        if (w) {
          clearTimeout(w.timer)
          w.resolve(null)
        }
        resolve()
      }
      ws.onclose = end
      ws.onerror = end
    })
  }

  /** Opens a socket to `url` with `open`, within `ms`. */
  static connect(open: WebSocketFactory, url: string, ms: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      let ws: WebSocketLike
      try {
        ws = open(url)
      } catch (error) {
        reject(error)
        return
      }
      const socket = new Socket(ws)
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

  /** The next frame; `null` once the socket ended. Throws `TimeoutError` after `ms`. */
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

  /** From now on each frame goes to `listener` (those queued first). */
  onFrame(listener: (f: Frame) => void): void {
    this.listener = listener
    const queued = this.queue
    this.queue = []
    for (const f of queued) listener(f)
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
