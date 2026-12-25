import { createServer } from 'node:http'
import { generateKey } from '@aries/bridge/channel'
import { formatPairingLink } from '@aries/bridge/links'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'

const { resetBrowsingMock } = vi.hoisted(() => ({
  resetBrowsingMock: vi.fn(),
}))

vi.mock('./bonjour', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bonjour')>()
  return {
    ...actual,
    find: vi.fn().mockResolvedValue(null),
    resetBrowsing: resetBrowsingMock,
  }
})

import { connectHost, RemoteProxy } from './remote'

describe('RemoteProxy activeSessions and LAN failure bonjour reset', () => {
  afterEach(() => {
    resetBrowsingMock.mockClear()
  })

  it('tracks activeSessions across client connect and disconnect', async () => {
    const upstreamServer = createServer()
    const upstreamWss = new WebSocketServer({ server: upstreamServer, perMessageDeflate: false })
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (data) => ws.send(data))
    })
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = upstreamServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const proxy = new RemoteProxy(`ws://127.0.0.1:${port}/ws`, null, () => {}, { bonjour: false })
    expect(proxy.activeSessions).toBe(0)
    const proxyUrl = await proxy.start()

    const client = new WebSocket(proxyUrl)
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('open', () => resolve())
        client.once('error', reject)
      })
      client.send(JSON.stringify({ type: 'hello', auth: { token: proxy.token } }))
      await new Promise<void>((resolve, reject) => {
        client.once('message', () => resolve())
        client.once('error', reject)
      })
      expect(proxy.activeSessions).toBe(1)

      const closed = new Promise<void>((resolve) => client.once('close', () => resolve()))
      client.close()
      await closed
      await vi.waitFor(() => expect(proxy.activeSessions).toBe(0))
    } finally {
      proxy.stop()
      upstreamWss.close()
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    }
  })

  it('resets bonjour browsing when a LAN pairing connection fails', async () => {
    const [, pub] = generateKey()
    const link = formatPairingLink({ addrs: '127.0.0.1:1', key: pub, token: 'tok' }, null, 'Offline')
    await expect(connectHost(link, { bonjour: true })).rejects.toThrow()
    expect(resetBrowsingMock).toHaveBeenCalledTimes(1)
  })
})
