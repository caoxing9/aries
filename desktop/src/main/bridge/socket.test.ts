import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { HIGH_WATER_BYTES, LOW_WATER_BYTES, Socket } from './socket'

class FakeRawSocket extends EventEmitter {
  paused = false
  pause(): void {
    this.paused = true
  }
  resume(): void {
    this.paused = false
  }
}

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  binaryType = 'nodebuffer'
  bufferedAmount = 0
  readonly _socket = new FakeRawSocket()
  sendCalls: { frame: unknown; hasCallback: boolean }[] = []
  lastCallback: (() => void) | null = null

  send(frame: unknown, cb?: () => void): void {
    this.sendCalls.push({ frame, hasCallback: typeof cb === 'function' })
    this.lastCallback = cb ?? null
  }

  close(): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }
}

describe('Socket backpressure drain', () => {
  it('resolves onDrain via _socket drain even when the frame pushing past high water had no send callback', () => {
    const ws = new FakeWebSocket()
    const socket = new Socket(ws as unknown as WebSocket)

    socket.send('crossing-frame')
    expect(ws.sendCalls).toEqual([{ frame: 'crossing-frame', hasCallback: false }])

    ws.bufferedAmount = HIGH_WATER_BYTES + 1024
    const resumed = vi.fn()
    socket.onDrain(resumed)
    expect(resumed).not.toHaveBeenCalled()
    expect(ws._socket.listenerCount('drain')).toBe(1)

    ws.bufferedAmount = LOW_WATER_BYTES
    ws._socket.emit('drain')
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(ws._socket.listenerCount('drain')).toBe(0)
  })

  it('re-arms _socket drain when bufferedAmount is still above LOW_WATER_BYTES', () => {
    const ws = new FakeWebSocket()
    const socket = new Socket(ws as unknown as WebSocket)

    ws.bufferedAmount = HIGH_WATER_BYTES + 1024
    const resumed = vi.fn()
    socket.onDrain(resumed)
    expect(ws._socket.listenerCount('drain')).toBe(1)

    ws.bufferedAmount = LOW_WATER_BYTES + 512
    ws._socket.emit('drain')
    expect(resumed).not.toHaveBeenCalled()
    expect(ws._socket.listenerCount('drain')).toBe(1)

    ws.bufferedAmount = 0
    ws._socket.emit('drain')
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(ws._socket.listenerCount('drain')).toBe(0)
  })

  it('cleans up _socket drain listener and flushes waiters on close', () => {
    const ws = new FakeWebSocket()
    const socket = new Socket(ws as unknown as WebSocket)

    ws.bufferedAmount = HIGH_WATER_BYTES + 1
    const resumed = vi.fn()
    socket.onDrain(resumed)
    expect(ws._socket.listenerCount('drain')).toBe(1)

    ws.close()
    expect(ws._socket.listenerCount('drain')).toBe(0)
    expect(resumed).toHaveBeenCalledTimes(1)
  })

  it('removes _socket drain listener when send completion callback drains first', () => {
    const ws = new FakeWebSocket()
    const socket = new Socket(ws as unknown as WebSocket)

    ws.bufferedAmount = HIGH_WATER_BYTES + 10
    const resumed = vi.fn()
    socket.onDrain(resumed)
    expect(ws._socket.listenerCount('drain')).toBe(1)

    socket.send('follow-up')
    expect(ws.sendCalls.at(-1)?.hasCallback).toBe(true)

    ws.bufferedAmount = 0
    ws.lastCallback?.()
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(ws._socket.listenerCount('drain')).toBe(0)

    ws._socket.emit('drain')
    expect(resumed).toHaveBeenCalledTimes(1)
  })

  it('drains over a real local WebSocket after a single large frame crosses high water', async () => {
    const server = createServer()
    const wss = new WebSocketServer({ server, perMessageDeflate: false })
    const serverReady = new Promise<Socket>((resolve) => {
      wss.on('connection', (ws) => {
        resolve(new Socket(ws))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const client = await Socket.connect(`ws://127.0.0.1:${port}`, 5000)
    const peer = await serverReady
    try {
      peer.pause()
      const chunk = new Uint8Array(HIGH_WATER_BYTES + 2 * 1024 * 1024)
      let sent = 0
      while (client.bufferedAmount <= HIGH_WATER_BYTES && sent < 8) {
        client.send(chunk)
        sent += 1
      }
      const drained = new Promise<void>((resolve) => client.onDrain(resolve))
      peer.onFrame(() => {})
      peer.resume()
      await Promise.race([
        drained,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('onDrain timed out')), 5000)),
      ])
    } finally {
      client.close()
      peer.close()
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
