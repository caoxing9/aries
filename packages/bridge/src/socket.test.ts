import { describe, expect, it } from 'vitest'
import type { Frame } from './channel'
import { MAX_QUEUED_FRAMES, Socket, type WebSocketLike } from './socket'

function fakeWs() {
  const closes: { code?: number; reason?: string }[] = []
  const ws: { -readonly [K in keyof WebSocketLike]: WebSocketLike[K] } = {
    binaryType: '',
    readyState: 1,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send() {},
    close(code?: number, reason?: string) {
      closes.push({ code, reason })
      ws.readyState = 3
      ws.onclose?.({})
    },
  }
  return { ws, closes }
}

describe('Socket drain before EOF', () => {
  it('drains queued frames via recv after immediate close', async () => {
    const { ws } = fakeWs()
    const sock = new Socket(ws)
    ws.onmessage?.({ data: JSON.stringify({ type: 'aries_pair_ok', link: 'aries://ok' }) })
    ws.onmessage?.({ data: 'second' })
    ws.onclose?.({})

    expect(sock.isClosed).toBe(true)
    expect(await sock.recv()).toBe(JSON.stringify({ type: 'aries_pair_ok', link: 'aries://ok' }))
    expect(await sock.recv()).toBe('second')
    expect(await sock.recv()).toBeNull()
  })

  it('drains remaining queued frames via recv after partial consumption and close', async () => {
    const { ws } = fakeWs()
    const sock = new Socket(ws)
    ws.onmessage?.({ data: 'f1' })
    ws.onmessage?.({ data: 'f2' })
    ws.onmessage?.({ data: 'f3' })

    expect(await sock.recv()).toBe('f1')
    ws.onerror?.({})

    expect(sock.isClosed).toBe(true)
    expect(await sock.recv()).toBe('f2')
    expect(await sock.recv()).toBe('f3')
    expect(await sock.recv()).toBeNull()
  })

  it('drains queued frames via onFrame after immediate close without retaining the listener', async () => {
    const { ws } = fakeWs()
    const sock = new Socket(ws)
    ws.onmessage?.({ data: JSON.stringify({ type: 'aries_pair_denied' }) })
    ws.onmessage?.({ data: new Uint8Array([1, 2, 3]) })
    ws.onclose?.({})

    expect(sock.isClosed).toBe(true)
    const received: Frame[] = []
    sock.onFrame((f) => received.push(f))
    expect(received).toEqual([JSON.stringify({ type: 'aries_pair_denied' }), new Uint8Array([1, 2, 3])])
    expect(await sock.recv()).toBeNull()

    ws.onmessage?.({ data: 'late-after-close' })
    expect(received).toHaveLength(2)

    const again: Frame[] = []
    sock.onFrame((f) => again.push(f))
    expect(again).toEqual([])
  })

  it('still discards the buffer and closes with 1008 on receive queue overflow', async () => {
    const { ws, closes } = fakeWs()
    const sock = new Socket(ws)
    for (let i = 0; i <= MAX_QUEUED_FRAMES; i++) ws.onmessage?.({ data: `f${i}` })

    expect(closes).toEqual([{ code: 1008, reason: 'Receive queue overflow' }])
    expect(sock.isClosed).toBe(true)
    expect(await sock.recv()).toBeNull()
  })

  it('drops post-overflow frames arriving before an asynchronous close event', async () => {
    const closes: { code?: number; reason?: string }[] = []
    const ws: { -readonly [K in keyof WebSocketLike]: WebSocketLike[K] } = {
      binaryType: '',
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send() {},
      close(code?: number, reason?: string) {
        closes.push({ code, reason })
        ws.readyState = 2
      },
    }
    const sock = new Socket(ws)
    for (let i = 0; i <= MAX_QUEUED_FRAMES; i++) ws.onmessage?.({ data: `f${i}` })
    ws.onmessage?.({ data: 'post-overflow-1' })
    ws.onmessage?.({ data: 'post-overflow-2' })
    ws.readyState = 3
    ws.onclose?.({})

    expect(closes).toEqual([{ code: 1008, reason: 'Receive queue overflow' }])
    expect(sock.isClosed).toBe(true)
    expect(await sock.recv()).toBeNull()
    const received: Frame[] = []
    sock.onFrame((f) => received.push(f))
    expect(received).toEqual([])
  })
})

describe('Socket closed by this end', () => {
  it('ends at once, though a dead network never answers the close', async () => {
    const { ws } = fakeWs()
    ws.close = () => {
      ws.readyState = 2
    }
    const sock = new Socket(ws)
    let ended = false
    void sock.closed.then(() => (ended = true))
    sock.close()
    await Promise.resolve()
    expect(ended).toBe(true)
    expect(sock.isClosed).toBe(true)
  })
})
