import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKey } from '@aries/bridge/channel'
import { formatPairingLink } from '@aries/bridge/links'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'

const { resetBrowsingMock, resolveDeviceNameMock } = vi.hoisted(() => ({
  resetBrowsingMock: vi.fn(),
  resolveDeviceNameMock: vi.fn(async () => 'Resolved Studio Mac'),
}))

vi.mock('./bonjour', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bonjour')>()
  return {
    ...actual,
    find: vi.fn().mockResolvedValue(null),
    resetBrowsing: resetBrowsingMock,
  }
})

vi.mock('./net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./net')>()
  return {
    ...actual,
    deviceName: () => 'raw-fallback-host',
    resolveDeviceName: resolveDeviceNameMock,
  }
})

import { Bridge } from './bridge'
import { connectHost, LAN_CHECK_MAX_MS, RemoteProxy } from './remote'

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

  it('caps LAN reconnect backoff at 45s and awaits resolveDeviceName() before authenticating', async () => {
    expect(LAN_CHECK_MAX_MS).toBe(45_000)

    const root = mkdtempSync(join(tmpdir(), 'aries-remote-name-'))
    const prevData = process.env.ARIES_DATA_DIR
    const prevService = process.env.ARIES_SERVICE_HOME
    process.env.ARIES_DATA_DIR = join(root, 'data')
    process.env.ARIES_SERVICE_HOME = join(root, 'service')
    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    const connected: string[] = []
    bridge.on('event', (e) => {
      if (e.type === 'connected') connected.push(e.device)
    })
    try {
      await bridge.start()
      const link = await bridge.pairingLink()
      expect(link).not.toBeNull()
      resolveDeviceNameMock.mockImplementationOnce(
        () => new Promise<string>((resolve) => setTimeout(() => resolve('Studio Mac'), 20)),
      )
      const upstream = await connectHost(link!, { bonjour: false })
      await vi.waitFor(() => expect(connected).toContain('Studio Mac'))
      upstream.close()
    } finally {
      await bridge.stop()
      if (prevData === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prevData
      if (prevService === undefined) delete process.env.ARIES_SERVICE_HOME
      else process.env.ARIES_SERVICE_HOME = prevService
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('wakes parked relayLoop when service config.json adds a relay endpoint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aries-relay-wake-'))
    const serviceHome = join(root, 'service')
    const dataDir = join(root, 'data')
    const prevData = process.env.ARIES_DATA_DIR
    const prevService = process.env.ARIES_SERVICE_HOME
    process.env.ARIES_DATA_DIR = dataDir
    process.env.ARIES_SERVICE_HOME = serviceHome

    const relayServer = createServer()
    const relayWss = new WebSocketServer({ server: relayServer, perMessageDeflate: false })
    let sawServer = false
    relayWss.on('connection', (ws, req) => {
      if (req.url?.includes('role=server')) sawServer = true
      ws.close()
    })
    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = relayServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const { mkdirSync } = await import('node:fs')
    mkdirSync(serviceHome, { recursive: true })
    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    try {
      await bridge.start()
      await new Promise((r) => setTimeout(r, 30))
      expect(sawServer).toBe(false)

      writeFileSync(
        join(serviceHome, 'config.json'),
        JSON.stringify({ daemon: { relay: { endpoint: `127.0.0.1:${port}`, useTls: false } } }),
      )
      await vi.waitFor(() => expect(sawServer).toBe(true), { timeout: 3000 })
    } finally {
      await bridge.stop()
      relayWss.close()
      await new Promise<void>((resolve) => relayServer.close(() => resolve()))
      if (prevData === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prevData
      if (prevService === undefined) delete process.env.ARIES_SERVICE_HOME
      else process.env.ARIES_SERVICE_HOME = prevService
      rmSync(root, { recursive: true, force: true })
    }
  })
})
