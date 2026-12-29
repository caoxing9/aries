import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { b64, Handshake } from '@aries/bridge/channel'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { Bridge, type BridgeEvent } from './bridge'
import { resetHostsCache } from './hosts'
import { Socket } from './socket'

interface RecordedRpc {
  type: string
  message: Record<string, unknown>
}

interface MockService {
  port: number
  credential: string
  hellos: Record<string, unknown>[]
  rpcs: RecordedRpc[]
  sockets: Set<WebSocket>
  forgotten: { device: string; pairing: string }[]
  legacyPictures: string[]
  legacyPicturesError: string | null
  usageReport: Record<string, unknown>
  usageError: string | null
  githubError: string | null
  nextId: string
  gateway: string
  tls: boolean
  broadcast(type: string, payload: Record<string, unknown>): void
  close(): Promise<void>
}

async function startMockService(
  home: string,
  options: { credential?: string; id?: string; relay?: { endpoint: string; useTls: boolean } } = {},
): Promise<MockService> {
  mkdirSync(home, { recursive: true })
  const server: Server = createServer((_req, res) => res.writeHead(426).end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  const credential = options.credential ?? 'mock-cred'
  const hellos: Record<string, unknown>[] = []
  const rpcs: RecordedRpc[] = []
  const sockets = new Set<WebSocket>()
  const state: MockService = {
    port,
    credential,
    hellos,
    rpcs,
    sockets,
    forgotten: [],
    legacyPictures: [],
    legacyPicturesError: null,
    usageReport: {
      today: { totals: { t: [1, 2, 3, 4], c: 0.5, u: 0, r: 1 }, models: [], days: [] },
      week: { totals: { t: [1, 2, 3, 4], c: 0.5, u: 0, r: 1 }, models: [], days: [] },
      month: { totals: { t: [1, 2, 3, 4], c: 0.5, u: 0, r: 1 }, models: [], days: [] },
      lastDay: 20_767,
      files: 2,
    },
    usageError: null,
    githubError: null,
    nextId: options.id ?? 'svc-id-1',
    gateway: options.relay?.endpoint ?? '',
    tls: options.relay?.useTls ?? false,
    broadcast(type, payload) {
      const frame = JSON.stringify({ type: 'session', message: { type, payload } })
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN) ws.send(frame)
      }
    },
    async close() {
      for (const ws of sockets) ws.close()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws) => {
    sockets.add(ws)
    let authed = false
    let bridged = false
    ws.on('close', () => sockets.delete(ws))
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Record<string, unknown>
      if (!authed) {
        const auth = frame.auth as { kind?: string; token?: string } | undefined
        if (frame.type !== 'hello' || auth?.kind !== 'localCredential' || auth.token !== state.credential) {
          ws.send(JSON.stringify({ type: 'hello.rejected', reason: 'bad credential' }))
          ws.close()
          return
        }
        authed = true
        bridged = frame.bridged === true
        hellos.push(frame)
        ws.send(
          JSON.stringify({
            type: 'session',
            message: { type: 'status', payload: { status: 'server_info', hostname: 'mock', lent: false } },
          }),
        )
        return
      }
      if (frame.type !== 'session' || typeof frame.message !== 'object' || !frame.message) return
      const msg = frame.message as Record<string, unknown>
      const type = String(msg.type ?? '')
      const requestId = msg.requestId
      rpcs.push({ type, message: msg })
      if (
        bridged &&
        (type === 'push.sync_auth.request' ||
          type === 'push.register.request' ||
          type === 'agent.pictures.find_legacy.request' ||
          type === 'usage.space_limits.request' ||
          type === 'usage.space_cap.set.request')
      ) {
        ws.send(
          JSON.stringify({
            type: 'session',
            message: {
              type: 'rpc_error',
              payload: { requestId, error: 'Local-only RPCs are not available over bridged connections' },
            },
          }),
        )
        return
      }
      if (type === 'github.run.request') {
        if (state.githubError) {
          ws.send(
            JSON.stringify({
              type: 'session',
              message: {
                type: 'rpc_error',
                payload: { requestId, error: state.githubError },
              },
            }),
          )
        } else {
          const payload =
            msg.op === 'diff'
              ? {
                  requestId,
                  files: [],
                  truncated: false,
                  ...(msg.includePatch === true ? { patch: 'diff --git a/x b/x\n' } : {}),
                }
              : { requestId, items: [], local: {} }
          ws.send(
            JSON.stringify({
              type: 'session',
              message: {
                type: 'github.run.response',
                payload,
              },
            }),
          )
        }
        return
      }
      if (type === 'usage.local.request') {
        if (state.usageError) {
          ws.send(
            JSON.stringify({
              type: 'session',
              message: {
                type: 'rpc_error',
                payload: { requestId, error: state.usageError },
              },
            }),
          )
        } else {
          ws.send(
            JSON.stringify({
              type: 'session',
              message: {
                type: 'usage.local.response',
                payload: { requestId, report: state.usageReport },
              },
            }),
          )
        }
        return
      }
      if (type === 'agent.pictures.find_legacy.request') {
        if (state.legacyPicturesError) {
          ws.send(
            JSON.stringify({
              type: 'session',
              message: {
                type: 'rpc_error',
                payload: { requestId, error: state.legacyPicturesError },
              },
            }),
          )
        } else {
          ws.send(
            JSON.stringify({
              type: 'session',
              message: {
                type: 'agent.pictures.find_legacy.response',
                payload: { requestId, pictures: state.legacyPictures },
              },
            }),
          )
        }
        return
      }
      if (type === 'push.sync_auth.request') {
        if (typeof msg.baseId === 'string' && msg.baseId && !options.id) {
          state.nextId = msg.baseId
        }
        if (typeof msg.gateway === 'string') {
          state.gateway = msg.gateway
          state.tls = msg.gateway ? msg.tls === true : false
        }
        const drained = state.forgotten.splice(0)
        ws.send(
          JSON.stringify({
            type: 'session',
            message: {
              type: 'push.sync_auth.response',
              payload: {
                requestId,
                id: state.nextId,
                gateway: state.gateway,
                tls: state.tls,
                forgotten: drained,
              },
            },
          }),
        )
        return
      }
      if (type === 'push.register.request') {
        ws.send(
          JSON.stringify({
            type: 'session',
            message: {
              type: 'push.register.response',
              payload: {
                requestId,
                id: state.nextId,
                gateway: state.gateway,
                tls: state.tls,
              },
            },
          }),
        )
      }
    })
  })
  writeFileSync(join(home, 'local-credential'), credential)
  writeFileSync(join(home, 'aries.pid'), JSON.stringify({ listen: `127.0.0.1:${port}`, pid: process.pid }))
  if (options.relay) {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ daemon: { relay: options.relay } }))
  }
  return state
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function connectPhone(port: number, publicKey: Uint8Array) {
  const socket = await Socket.connect(`ws://127.0.0.1:${port}/ws`, 3_000)
  const hs = new Handshake(publicKey)
  socket.send(hs.hello)
  const ready = await socket.recv(3_000)
  const channel = typeof ready === 'string' ? hs.finish(ready) : null
  if (!channel) {
    socket.close()
    throw new Error('handshake failed')
  }
  return { socket, ...channel }
}

describe('bridge push SSOT cutover', () => {
  const prevData = process.env.ARIES_DATA_DIR
  const prevService = process.env.ARIES_SERVICE_HOME
  const dirs: string[] = []
  const bridges: Bridge[] = []
  const services: MockService[] = []

  afterEach(async () => {
    for (const b of bridges.splice(0)) await b.stop()
    for (const s of services.splice(0)) await s.close()
    resetHostsCache()
    if (prevData === undefined) delete process.env.ARIES_DATA_DIR
    else process.env.ARIES_DATA_DIR = prevData
    if (prevService === undefined) delete process.env.ARIES_SERVICE_HOME
    else process.env.ARIES_SERVICE_HOME = prevService
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function setupDirs(): { dir: string; serviceHome: string } {
    const dir = mkdtempSync(join(tmpdir(), 'aries-bridge-push-'))
    const serviceHome = join(dir, 'service')
    mkdirSync(serviceHome, { recursive: true })
    dirs.push(dir)
    process.env.ARIES_DATA_DIR = dir
    process.env.ARIES_SERVICE_HOME = serviceHome
    resetHostsCache()
    return { dir, serviceHome }
  }

  it('syncs push auth on start with legacy baseId read-only and never writes push.json', async () => {
    const { dir, serviceHome } = setupDirs()
    const legacyPath = join(dir, 'push.json')
    const legacyContent = JSON.stringify({ id: 'legacy-mac-id', devices: {} })
    writeFileSync(legacyPath, legacyContent)

    const svc = await startMockService(serviceHome, {
      relay: { endpoint: 'relay.example.com:443', useTls: true },
    })
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    await until(() => svc.rpcs.some((r) => r.type === 'push.sync_auth.request'))
    const sync = svc.rpcs.find((r) => r.type === 'push.sync_auth.request')!
    const state = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8')) as { private: string; token: string }
    expect(sync.message).toMatchObject({
      type: 'push.sync_auth.request',
      baseId: 'legacy-mac-id',
      space: null,
      secret: state.private,
      tokens: [state.token],
      gateway: 'relay.example.com:443',
      tls: true,
    })
    expect(readFileSync(legacyPath, 'utf8')).toBe(legacyContent)
    expect(existsSync(join(serviceHome, 'push.json'))).toBe(false)
  })

  it('forwards aries_push_register with injected pairing to push.register.request and replies aries_push_info', async () => {
    const { dir, serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome, {
      id: 'computer-42',
      relay: { endpoint: '127.0.0.1:9443', useTls: false },
    })
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    const info = (await bridge.info())!
    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: info.token, device: 'Test iPhone' })))
      phone.send(sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      const serverInfo = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(serverInfo.message.payload.status).toBe('server_info')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_push_register',
            device: 'dev-1',
            token: 'deadbeef',
            env: 'development',
            app: 'dev.aries.app',
            lang: 'zh',
            icon: 'not-a-valid-icon',
            hide: true,
            events: { finished: false, permission: true, attention: true, usage: false, workers: true },
            activity: { start: 'aa11', live: 'bb22' },
          }),
        ),
      )

      const pushInfo = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(pushInfo).toEqual({
        type: 'aries_push_info',
        gateway: '127.0.0.1:9443',
        tls: false,
        id: 'computer-42',
      })
    } finally {
      phone.close()
    }

    const reg = svc.rpcs.find((r) => r.type === 'push.register.request')!
    expect(reg.message).toMatchObject({
      pairing: info.token,
      device: 'dev-1',
      token: 'deadbeef',
      env: 'development',
      app: 'dev.aries.app',
      lang: 'zh',
      icon: '',
      hide: true,
      events: { finished: false, permission: true, attention: true, usage: false, workers: true },
      activity: { start: 'aa11', live: 'bb22' },
      space: null,
      baseId: null,
    })
    expect(existsSync(join(dir, 'push.json'))).toBe(false)
    expect(existsSync(join(serviceHome, 'push.json'))).toBe(false)
  })

  it('reactively revokes device on push.forgotten, deduplicates drained response, and drops event before forwarded phones', async () => {
    const { dir, serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome, {
      id: 'computer-99',
      relay: { endpoint: '127.0.0.1:8443', useTls: false },
    })
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    const events: BridgeEvent[] = []
    bridge.on('event', (e) => events.push(e))
    await bridge.start()
    await until(() => svc.rpcs.some((r) => r.type === 'push.sync_auth.request'))

    const bridgeJson = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8')) as Record<string, unknown>
    const pairedToken = 'paired-tok-1'
    bridgeJson.devices = [{ id: 'dev-id-1', name: 'Phone A', token: pairedToken, space: null, folder: null }]
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify(bridgeJson))

    const bridge2 = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge2)
    const events2: BridgeEvent[] = []
    bridge2.on('event', (e) => events2.push(e))
    await bridge2.start()
    await until(() => svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length >= 2)

    const qr = (await bridge2.info())!.token
    const bystander = await connectPhone(bridge2.port, bridge2.publicKey)
    const victim = await connectPhone(bridge2.port, bridge2.publicKey)
    try {
      bystander.socket.send(
        bystander.sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: qr, device: 'Phone B' })),
      )
      bystander.socket.send(bystander.sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(
        JSON.parse(String(bystander.receiver.open((await bystander.socket.recv(3_000))!))).message.payload.status,
      ).toBe('server_info')

      victim.socket.send(
        victim.sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: pairedToken, device: 'Phone A' })),
      )
      victim.socket.send(victim.sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(JSON.parse(String(victim.receiver.open((await victim.socket.recv(3_000))!))).message.payload.status).toBe(
        'server_info',
      )

      svc.forgotten.push({ device: 'phone-a-uuid', pairing: pairedToken })
      const syncsBefore = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length
      svc.broadcast('push.forgotten', { device: 'phone-a-uuid', pairing: pairedToken })

      await until(() => bridge2.devices().length === 0)
      await until(() => svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length > syncsBefore)
      expect(events2.filter((e) => e.type === 'forgotten')).toEqual([{ type: 'forgotten', device: 'phone-a-uuid' }])
      const latestSync = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').at(-1)!
      expect(latestSync.message.tokens).not.toContain(pairedToken)

      svc.broadcast('agent_update', { agentId: 'after-forgotten' })
      const nextForBystander = JSON.parse(String(bystander.receiver.open((await bystander.socket.recv(3_000))!)))
      expect(nextForBystander.message.type).toBe('agent_update')
    } finally {
      bystander.socket.close()
      victim.socket.close()
    }
  })

  it('revokes pairings drained from push.sync_auth.response and syncs on relayChanged and revokeAll', async () => {
    const { dir, serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome, {
      id: 'computer-drain',
      relay: { endpoint: '127.0.0.1:7443', useTls: false },
    })
    services.push(svc)

    const initial = new Bridge({ host: '127.0.0.1', bonjour: false })
    await initial.start()
    const info = (await initial.info())!
    await initial.stop()
    const raw = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8')) as Record<string, unknown>
    raw.devices = [
      { id: 'd-gone', name: 'Old Phone', token: 'tok-gone', space: null, folder: null },
      { id: 'd-keep', name: 'New Phone', token: 'tok-keep', space: null, folder: null },
    ]
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify(raw))
    svc.forgotten.push({ device: 'old-phone-uuid', pairing: 'tok-gone' })

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    const events: BridgeEvent[] = []
    bridge.on('event', (e) => events.push(e))
    await bridge.start()

    await until(
      () =>
        bridge
          .devices()
          .map((d) => d.id)
          .join(',') === 'd-keep',
    )
    expect(events.filter((e) => e.type === 'forgotten')).toEqual([{ type: 'forgotten', device: 'old-phone-uuid' }])
    await until(() => {
      const last = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').at(-1)
      return Array.isArray(last?.message.tokens) && !last.message.tokens.includes('tok-gone')
    })

    writeFileSync(
      join(serviceHome, 'config.json'),
      JSON.stringify({ daemon: { relay: { endpoint: 'relay.paseo.sh:443', useTls: true } } }),
    )
    const countBeforeRelay = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length
    bridge.relayChanged()
    await until(() => svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length > countBeforeRelay)
    const relaySync = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').at(-1)!
    expect(relaySync.message.gateway).toBe('')
    expect(relaySync.message.tls).toBe(false)

    const countBeforeRevokeAll = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length
    bridge.revokeAll()
    await until(() => svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length > countBeforeRevokeAll)
    const revokeSync = svc.rpcs.filter((r) => r.type === 'push.sync_auth.request').at(-1)!
    expect(revokeSync.message.tokens).not.toContain(info.token)
    expect(revokeSync.message.tokens).not.toContain('tok-keep')
    expect(revokeSync.message.secret).toBe(b64(new Uint8Array(Buffer.from(String(raw.private), 'base64'))))
  })

  it('connects when service starts after bridge and syncs auth on pair() and service restart', async () => {
    const { serviceHome } = setupDirs()
    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    const pairEvents: BridgeEvent[] = []
    bridge.on('event', (e) => {
      if (e.type === 'pairRequest') pairEvents.push(e)
    })
    await bridge.start()

    const svc1 = await startMockService(serviceHome, {
      credential: 'cred-1',
      id: 'late-svc',
      relay: { endpoint: '127.0.0.1:6443', useTls: false },
    })
    services.push(svc1)
    await until(() => svc1.rpcs.some((r) => r.type === 'push.sync_auth.request'))

    const syncsBeforePair = svc1.rpcs.filter((r) => r.type === 'push.sync_auth.request').length
    const asking = await connectPhone(bridge.port, bridge.publicKey)
    try {
      asking.socket.send(asking.sender.seal(JSON.stringify({ type: 'aries_pair_request', device: 'Fresh Phone' })))
      await until(() => pairEvents.length === 1)
      const req = pairEvents[0] as Extract<BridgeEvent, { type: 'pairRequest' }>
      bridge.answerPairing(req.id, { relay: null, space: null, name: 'Test Mac' })
      const answer = JSON.parse(String(asking.receiver.open((await asking.socket.recv(3_000))!))) as { type: string }
      expect(answer.type).toBe('aries_pair_ok')
    } finally {
      asking.socket.close()
    }
    const newToken = bridge.devices()[0]!.token
    await until(() => {
      const list = svc1.rpcs.filter((r) => r.type === 'push.sync_auth.request')
      return (
        list.length > syncsBeforePair &&
        Array.isArray(list.at(-1)?.message.tokens) &&
        (list.at(-1)!.message.tokens as string[]).includes(newToken)
      )
    })

    await svc1.close()
    services.splice(services.indexOf(svc1), 1)
    const svc2 = await startMockService(serviceHome, {
      credential: 'cred-2',
      id: 'late-svc',
      relay: { endpoint: '127.0.0.1:6443', useTls: false },
    })
    services.push(svc2)
    await until(() => svc2.rpcs.some((r) => r.type === 'push.sync_auth.request'))
    expect(svc2.rpcs[0]!.message.tokens).toContain(newToken)
  })

  it('runs push.sync_auth.request before push.register.request on a cold secondary space link with legacy baseId', async () => {
    const { dir, serviceHome } = setupDirs()
    const spaceHome = join(dir, 'spaces', 'work')
    writeFileSync(join(dir, 'push.json'), JSON.stringify({ id: 'legacy-root-id', devices: {} }))
    const mainSvc = await startMockService(serviceHome, {
      id: 'legacy-root-id',
      relay: { endpoint: '127.0.0.1:5443', useTls: false },
    })
    const spaceSvc = await startMockService(spaceHome, {
      id: 'legacy-root-id-space',
    })
    services.push(mainSvc, spaceSvc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    const spaceInfo = (await bridge.info(spaceHome))!
    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(
        sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: spaceInfo.token, device: 'Space Phone' })),
      )
      phone.send(sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(JSON.parse(String(receiver.open((await phone.recv(3_000))!))).message.payload.status).toBe('server_info')
      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_push_register',
            device: 'space-dev',
            token: 'cafebabe',
            env: 'production',
            lang: 'en',
            hide: false,
          }),
        ),
      )
      const pushInfo = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(pushInfo).toEqual({
        type: 'aries_push_info',
        gateway: '127.0.0.1:5443',
        tls: false,
        id: 'legacy-root-id-space',
      })
    } finally {
      phone.close()
    }

    const types = spaceSvc.rpcs.map((r) => r.type)
    expect(types.indexOf('push.sync_auth.request')).toBe(0)
    expect(types.indexOf('push.register.request')).toBeGreaterThan(0)
    const reg = spaceSvc.rpcs.find((r) => r.type === 'push.register.request')!
    expect(reg.message).toMatchObject({
      pairing: spaceInfo.token,
      device: 'space-dev',
      token: 'cafebabe',
      space: spaceHome,
      baseId: 'legacy-root-id',
    })
  })

  it('tags forwarded phone hello with bridged: true while SpaceLink stays local', async () => {
    const { serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome, {
      relay: { endpoint: '127.0.0.1:4443', useTls: false },
    })
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()
    await until(() => svc.hellos.length >= 1)
    expect(svc.hellos[0]?.bridged).toBeUndefined()

    const info = (await bridge.info())!
    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: info.token, device: 'Phone' })))
      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'hello',
            protocolVersion: 1,
            bridged: false,
            lent: 'spoof',
            capabilities: { todo_interactive: true },
          }),
        ),
      )
      expect(JSON.parse(String(receiver.open((await phone.recv(3_000))!))).message.payload.status).toBe('server_info')
      const phoneHello = svc.hellos.at(-1)!
      expect(phoneHello.bridged).toBe(true)
      expect(phoneHello.lent).toBeUndefined()
      expect((phoneHello.capabilities as Record<string, unknown>).todo_interactive).toBeUndefined()

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'session',
            message: { type: 'push.sync_auth.request', requestId: 'evil-1', tokens: ['x'] },
          }),
        ),
      )
      const err = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(err.message.type).toBe('rpc_error')
      expect(err.message.payload.requestId).toBe('evil-1')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'session',
            message: { type: 'agent.pictures.find_legacy.request', requestId: 'evil-pic', cwd: '/etc' },
          }),
        ),
      )
      const picErr = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(picErr.message.type).toBe('rpc_error')
      expect(picErr.message.payload.requestId).toBe('evil-pic')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'session',
            message: { type: 'usage.space_limits.request', requestId: 'evil-limits' },
          }),
        ),
      )
      const limitsErr = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(limitsErr.message.type).toBe('rpc_error')
      expect(limitsErr.message.payload.requestId).toBe('evil-limits')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'session',
            message: { type: 'usage.space_cap.set.request', requestId: 'evil-cap', home: '/tmp', cap: 10 },
          }),
        ),
      )
      const capErr = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(capErr.message.type).toBe('rpc_error')
      expect(capErr.message.payload.requestId).toBe('evil-cap')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'session',
            message: { type: 'usage.local.request', requestId: 'ok-usage' },
          }),
        ),
      )
      const usageOk = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(usageOk.message.type).toBe('usage.local.response')
      expect(usageOk.message.payload.requestId).toBe('ok-usage')
      expect(usageOk.message.payload.report).toEqual(svc.usageReport)

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'session',
            message: {
              type: 'github.run.request',
              requestId: 'ok-gh',
              op: 'inbox',
              roots: [],
              state: 'open',
              limit: 80,
            },
          }),
        ),
      )
      const ghOk = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(ghOk.message.type).toBe('github.run.response')
      expect(ghOk.message.payload).toEqual({ requestId: 'ok-gh', items: [], local: {} })
    } finally {
      phone.close()
    }
  })

  it('proxies aries_usage_request to usage.local.request via SpaceLink and returns aries_usage', async () => {
    const { serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome)
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    const info = (await bridge.info())!
    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: info.token, device: 'Phone' })))
      phone.send(sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(JSON.parse(String(receiver.open((await phone.recv(3_000))!))).message.payload.status).toBe('server_info')

      phone.send(sender.seal(JSON.stringify({ type: 'aries_usage_request' })))
      const ok = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(ok).toEqual({
        type: 'aries_usage',
        report: svc.usageReport,
      })
      expect(svc.rpcs.some((r) => r.type === 'usage.local.request')).toBe(true)

      svc.usageError = 'scan unavailable'
      phone.send(sender.seal(JSON.stringify({ type: 'aries_usage_request' })))
      const fallback = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(fallback).toEqual({ type: 'aries_usage' })
    } finally {
      phone.close()
    }
  })

  it('proxies aries_github_request to github.run.request via SpaceLink, adds includePatch for diff, strips requestId, and propagates errors', async () => {
    const { serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome)
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    const info = (await bridge.info())!
    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: info.token, device: 'Phone' })))
      phone.send(sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(JSON.parse(String(receiver.open((await phone.recv(3_000))!))).message.payload.status).toBe('server_info')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_github_request',
            key: 'inbox:open',
            request: { op: 'inbox', roots: ['/repo'], state: 'open', limit: 80 },
          }),
        ),
      )
      const inbox = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(inbox).toEqual({
        type: 'aries_github',
        key: 'inbox:open',
        ok: true,
        data: { items: [], local: {} },
      })
      expect('requestId' in inbox.data).toBe(false)
      const inboxRpc = svc.rpcs.find((r) => r.type === 'github.run.request' && r.message.op === 'inbox')!
      expect(inboxRpc.message).toMatchObject({ op: 'inbox', roots: ['/repo'], state: 'open', limit: 80 })
      expect(inboxRpc.message.includePatch).toBeUndefined()

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_github_request',
            key: 'diff:o/r#7',
            request: { op: 'diff', repo: 'o/r', number: 7 },
          }),
        ),
      )
      const diff = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(diff).toEqual({
        type: 'aries_github',
        key: 'diff:o/r#7',
        ok: true,
        data: { files: [], truncated: false, patch: 'diff --git a/x b/x\n' },
      })
      expect('requestId' in diff.data).toBe(false)
      const diffRpc = svc.rpcs.find((r) => r.type === 'github.run.request' && r.message.op === 'diff')!
      expect(diffRpc.message).toMatchObject({ op: 'diff', repo: 'o/r', number: 7, includePatch: true })

      svc.githubError = 'gh not signed in'
      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_github_request',
            key: 'view:o/r#7',
            request: { op: 'view', repo: 'o/r', number: 7 },
          }),
        ),
      )
      const failed = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(failed).toEqual({
        type: 'aries_github',
        key: 'view:o/r#7',
        ok: false,
        error: 'gh not signed in',
      })
    } finally {
      phone.close()
    }
  })

  it('proxies aries_pictures_request to agent.pictures.find_legacy.request via SpaceLink and returns aries_pictures', async () => {
    const { serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome)
    svc.legacyPictures = ['data:image/png;base64,AAAA']
    services.push(svc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    const info = (await bridge.info())!
    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: info.token, device: 'Phone' })))
      phone.send(sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(JSON.parse(String(receiver.open((await phone.recv(3_000))!))).message.payload.status).toBe('server_info')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_pictures_request',
            messageId: 'm1',
            text: 'look here',
            cwd: '/repo',
          }),
        ),
      )
      const ok = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(ok).toEqual({
        type: 'aries_pictures',
        messageId: 'm1',
        text: 'look here',
        pictures: ['data:image/png;base64,AAAA'],
      })
      const req = svc.rpcs.find((r) => r.type === 'agent.pictures.find_legacy.request')!
      expect(req.message).toMatchObject({
        type: 'agent.pictures.find_legacy.request',
        cwd: '/repo',
        messageId: 'm1',
        text: 'look here',
      })

      svc.legacyPicturesError = 'service unavailable'
      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_pictures_request',
            messageId: 'm2',
            text: 'missing',
            cwd: '/repo',
          }),
        ),
      )
      const fallback = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(fallback).toEqual({
        type: 'aries_pictures',
        messageId: 'm2',
        text: 'missing',
        pictures: [],
      })
    } finally {
      phone.close()
    }
  })

  it('passes scopeFolder on agent.pictures.find_legacy.request for folder-scoped devices', async () => {
    const { dir, serviceHome } = setupDirs()
    const svc = await startMockService(serviceHome)
    svc.legacyPictures = []
    services.push(svc)

    const initial = new Bridge({ host: '127.0.0.1', bonjour: false })
    await initial.start()
    await initial.stop()
    const raw = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8')) as Record<string, unknown>
    raw.devices = [
      { id: 'd-scoped', name: 'Scoped Phone', token: 'tok-scoped', space: null, folder: '/allowed/proj', use: 'all' },
    ]
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify(raw))

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()

    const { socket: phone, sender, receiver } = await connectPhone(bridge.port, bridge.publicKey)
    try {
      phone.send(
        sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: 'tok-scoped', device: 'Scoped Phone' })),
      )
      phone.send(sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      expect(JSON.parse(String(receiver.open((await phone.recv(3_000))!))).message.payload.status).toBe('server_info')

      phone.send(
        sender.seal(
          JSON.stringify({
            type: 'aries_pictures_request',
            messageId: 'm-empty-cwd',
            text: '',
            cwd: '',
          }),
        ),
      )
      const res = JSON.parse(String(receiver.open((await phone.recv(3_000))!)))
      expect(res).toEqual({ type: 'aries_pictures', messageId: 'm-empty-cwd', text: '', pictures: [] })
      const req = svc.rpcs.find((r) => r.type === 'agent.pictures.find_legacy.request')!
      expect(req.message).toMatchObject({
        type: 'agent.pictures.find_legacy.request',
        cwd: '',
        scopeFolder: '/allowed/proj',
        messageId: 'm-empty-cwd',
      })
    } finally {
      phone.close()
    }
  })

  it('tears down SpaceLink and prunes tokens/devices on removeSpace', async () => {
    const { dir, serviceHome } = setupDirs()
    const spaceHome = join(dir, 'spaces', 'ephemeral')
    const mainSvc = await startMockService(serviceHome)
    const spaceSvc = await startMockService(spaceHome)
    services.push(mainSvc, spaceSvc)

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false })
    bridges.push(bridge)
    await bridge.start()
    await bridge.info(spaceHome)
    await until(() => spaceSvc.sockets.size === 1)

    const spaceSyncsBefore = spaceSvc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length
    bridge.removeSpace(spaceHome)
    await until(() => spaceSvc.sockets.size === 0)
    await bridge.syncPushes()
    expect(spaceSvc.sockets.size).toBe(0)
    expect(spaceSvc.rpcs.filter((r) => r.type === 'push.sync_auth.request').length).toBe(spaceSyncsBefore)
  })
})
