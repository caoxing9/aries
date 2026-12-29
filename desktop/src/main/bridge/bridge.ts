import { EventEmitter } from 'node:events'
import { type FSWatcher, watch } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import { AgentsGate } from './agentsOnly'
import { advertise, stopAdvertising } from './bonjour'
import { isAppIconId } from '@aries/core/appIcons'
import { b64, type Frame, generateKey, type Receiver, respond, type Sender, unb64 } from '@aries/bridge/channel'
import { discoverIn, relayTarget } from './config'
import { dataPath, firstSpaceHome, isObject, readJson, simpleUuid, str, writePrivate } from './files'
import * as folderScope from './folderScope'
import { spaceHomeOf, spaces } from './hosts'
import { formatPairingLink, formatRelayOffer, type LinkUse } from '@aries/bridge/links'
import { deviceName, lanIp, resolveDeviceName, tailscaleIp } from './net'
import { DEFAULT_P2P_RELAY, hostedRelay, idOf, newSecret, P2pHost } from './p2p'
import * as pictures from './pictures'
import { HIGH_WATER_BYTES, Socket, TimeoutError } from './socket'
import type { GithubOp } from '../../shared/github'
import { runGithub } from '../github'
import { localUsage, spaceOver, spaceSpend } from '../usageScan'

export interface Device {
  id: string
  name: string
  token: string
  space: string | null
  folder: string | null
  use: LinkUse
}

export interface Connection {
  conn: number
  device: string
  deviceId: string | null
  space: string | null
  relayed: boolean
  p2p: boolean
}

export type Via = 'lan' | 'relay' | 'p2p'

export interface BridgeInfo {
  addr: string
  key: Uint8Array
  token: string
}

export interface PairAnswer {
  relay: string | null
  space: string | null
  name: string | null
}

export type BridgeEvent =
  | { type: 'pairRequest'; id: number; device: string; code: string; use: LinkUse }
  | { type: 'pairEnded'; id: number }
  | { type: 'connected'; conn: number; device: string }
  | { type: 'disconnected'; conn: number }
  | { type: 'forgotten'; device: string }
  | { type: 'changed' }

export interface BridgeOptions {
  host?: string
  bonjour?: boolean
  silenceMs?: number
  refusedMs?: number
  p2pProgram?: string | null
}

const NOT_PAIRED = 'This device is not paired with this computer. Pair it again.'
const REFUSED_AT_ONCE = 32
const RELAY_RECHECK_MS = 10_000
const SPACE_PARK_MS = 10_000
const SPACE_RPC_TIMEOUT_MS = 10_000

interface PendingRpc {
  resolve: (payload: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface SpaceLink {
  space: string | null
  home: string
  socket: Socket | null
  connecting: Promise<Socket | null> | null
  synced: Promise<void> | null
  pending: Map<string, PendingRpc>
  wake: (() => void) | null
  looping: boolean
  stopped: boolean
}

function legacyPushBaseId(): string | null {
  const v = readJson(dataPath('push.json'))
  const id = isObject(v) ? str(v.id)?.trim() : undefined
  return id || null
}

function isPushForgottenFrame(frame: string): boolean {
  if (!frame.includes('push.forgotten')) return false
  try {
    const v = JSON.parse(frame) as unknown
    return isObject(v) && v.type === 'session' && isObject(v.message) && v.message.type === 'push.forgotten'
  } catch {
    return false
  }
}

interface State {
  privateKey: Uint8Array
  publicKey: Uint8Array
  token: string
  spaceTokens: [string, string][]
  relayId: string
  port: number
  devices: Device[]
  p2p: Uint8Array
  p2pRelay: string | null
  rest: Record<string, unknown>
}

const statePath = (): string => dataPath('bridge.json')
const newRelayId = (): string => `srv_aries_${simpleUuid()}`

function key32(v: unknown): Uint8Array | null {
  if (typeof v !== 'string') return null
  const k = unb64(v)
  return k.length === 32 ? k : null
}

function loadState(): State {
  const fresh = (): State => {
    const [privateKey, publicKey] = generateKey()
    return {
      privateKey,
      publicKey,
      token: simpleUuid(),
      spaceTokens: [],
      relayId: newRelayId(),
      port: 0,
      devices: [],
      p2p: newSecret(),
      p2pRelay: null,
      rest: {},
    }
  }
  const v = readJson(statePath())
  if (!isObject(v)) return fresh()
  const privateKey = key32(v.private)
  const publicKey = key32(v.public)
  const token = str(v.token)
  if (!privateKey || !publicKey || token === undefined) return fresh()
  const devicesOf = (list: unknown, use: LinkUse) =>
    (Array.isArray(list) ? list : []).flatMap((d): Device[] => {
      if (!isObject(d)) return []
      const id = str(d.id)
      const name = str(d.name)
      const tok = str(d.token)
      if (id === undefined || name === undefined || tok === undefined) return []
      const folder = str(d.folder)
      const kept = folder?.startsWith('/') ? folder : null
      return [{ id, name, token: tok, space: str(d.space) ?? null, folder: kept, use }]
    })
  const devices = [...devicesOf(v.devices, 'all'), ...devicesOf(v.agentsDevices, 'agents')]
  const spaceTokens = isObject(v.spaceTokens)
    ? Object.entries(v.spaceTokens).flatMap(([space, t]): [string, string][] =>
        typeof t === 'string' ? [[space, t]] : [],
      )
    : []
  const { private: _p, public: _q, token: _t, port, devices: _d, agentsDevices: _a, spaceTokens: _s, ...more } = v
  const { relayId, p2p, p2pRelay, ...rest } = more
  const relay = str(p2pRelay)
  return {
    privateKey,
    publicKey,
    token,
    spaceTokens,
    relayId: str(relayId) ?? newRelayId(),
    port: typeof port === 'number' && Number.isInteger(port) && port >= 0 && port < 65536 ? port : 0,
    devices,
    p2p: key32(p2p) ?? newSecret(),
    p2pRelay: relay?.startsWith('https://') ? relay : null,
    rest,
  }
}

function saveState(s: State): void {
  const kept = (use: LinkUse) =>
    s.devices
      .filter((d) => d.use === use)
      .map((d) => ({ id: d.id, name: d.name, token: d.token, space: d.space, folder: d.folder }))
  writePrivate(statePath(), {
    ...s.rest,
    private: b64(s.privateKey),
    public: b64(s.publicKey),
    token: s.token,
    port: s.port,
    devices: kept('all'),
    agentsDevices: kept('agents'),
    spaceTokens: Object.fromEntries(s.spaceTokens),
    relayId: s.relayId,
    p2p: b64(s.p2p),
    p2pRelay: s.p2pRelay,
  })
}

function deniedText(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, ...extra })
}

export class Bridge extends EventEmitter<{ event: [BridgeEvent] }> {
  private state: State
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private p2pServer: Server | null = null
  private p2pWss: WebSocketServer | null = null
  private p2pHost: P2pHost | null = null
  private readonly conns = new Map<number, { info: Connection; cut: () => void }>()
  private next = 1
  private asking = false
  private readonly answers = new Map<number, (answer: PairAnswer | null) => void>()
  private readonly sockets = new Set<Socket>()
  private started = false
  private stopped = false
  private relayControl: Socket | null = null
  private relayWake: (() => void) | null = null
  private pushSyncing: Promise<void> | null = null
  private pushDirty = false
  private cachedBaseId: string | null | undefined
  private readonly spaceLinks = new Map<string, SpaceLink>()
  private readonly handledForgotten = new Set<string>()
  private readonly silenceMs: number
  private readonly refusedMs: number
  private refused = 0
  private readonly refusedSaid = new Map<string, number>()

  constructor(private readonly options: BridgeOptions = {}) {
    super()
    this.state = loadState()
    this.silenceMs = options.silenceMs ?? 35_000
    this.refusedMs = options.refusedMs ?? 60_000
  }

  async start(): Promise<void> {
    const host = this.options.host ?? '0.0.0.0'
    const listen = (port: number) =>
      new Promise<Server>((resolve, reject) => {
        const server = createServer((_req, res) => {
          res.writeHead(426).end()
        })
        server.once('error', reject)
        server.listen(port, host, () => resolve(server))
      })
    this.server = await listen(this.state.port).catch(() => listen(0))
    const address = this.server.address()
    this.state.port = typeof address === 'object' && address ? address.port : 0
    saveState(this.state)
    this.wss = new WebSocketServer({ server: this.server, perMessageDeflate: false })
    this.wss.on('connection', (ws) => {
      const socket = this.track(new Socket(ws))
      void this.serve(socket, 'lan').catch(() => socket.close())
    })
    if (this.options.p2pProgram) await this.startP2p(this.options.p2pProgram)
    if (this.options.bonjour !== false) {
      const name = await resolveDeviceName()
      if (!this.stopped) advertise(name, this.state.port, b64(this.state.publicKey))
    }
    this.started = true
    void this.relayLoop()
    for (const space of this.trackedSpaces()) this.ensureSpaceLink(space)
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const link of this.spaceLinks.values()) {
      link.stopped = true
      link.wake?.()
      if (link.socket) this.detachSpaceSocket(link, link.socket)
    }
    this.spaceLinks.clear()
    stopAdvertising()
    this.relayControl?.close()
    this.relayWake?.()
    this.p2pHost?.stop()
    for (const s of this.sockets) s.close()
    this.wss?.close()
    this.p2pWss?.close()
    const closing = (server: Server | null) =>
      new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    await Promise.all([closing(this.server), closing(this.p2pServer)])
  }

  private async startP2p(program: string): Promise<void> {
    const server = createServer((_req, res) => {
      res.writeHead(426).end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    }).catch((error: Error) => {
      console.warn(`peer to peer could not listen: ${error.message}`)
      return null
    })
    const address = server.address()
    if (typeof address !== 'object' || !address) return
    this.p2pServer = server
    this.p2pWss = new WebSocketServer({ server, perMessageDeflate: false })
    this.p2pWss.on('connection', (ws) => {
      const socket = this.track(new Socket(ws))
      void this.serve(socket, 'p2p').catch(() => socket.close())
    })
    this.p2pHost = new P2pHost({
      program,
      secret: this.state.p2p,
      port: address.port,
      relay: () => this.ownP2pRelay(),
      onRelay: (relay) => {
        if (this.state.p2pRelay === relay) return
        this.state.p2pRelay = relay
        saveState(this.state)
      },
    })
    this.p2pHost.start(this.state.p2pRelay ?? DEFAULT_P2P_RELAY)
  }

  private async ownP2pRelay(): Promise<string | undefined> {
    const target = relayTarget()
    if (!target) return DEFAULT_P2P_RELAY
    const hosted = await hostedRelay(target.endpoint, target.tls)
    return hosted === undefined ? undefined : (hosted ?? DEFAULT_P2P_RELAY)
  }

  p2pInfo(): { id: string; relay: string } | null {
    if (!this.p2pHost) return null
    return { id: idOf(this.state.p2p), relay: this.p2pHost.relay ?? this.state.p2pRelay ?? DEFAULT_P2P_RELAY }
  }

  get port(): number {
    return this.state.port
  }

  get publicKey(): Uint8Array {
    return this.state.publicKey
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket)
    void socket.closed.then(() => this.sockets.delete(socket))
    return socket
  }

  private emitEvent(e: BridgeEvent): void {
    this.emit('event', e)
  }

  async addrs(): Promise<string | null> {
    const host = this.options.host ?? '0.0.0.0'
    if (host.startsWith('127.')) return `${host}:${this.state.port}`
    const lan = await lanIp()
    if (!lan) return null
    const list = [`${lan}:${this.state.port}`]
    const ts = tailscaleIp()
    if (ts) list.push(`${ts}:${this.state.port}`)
    return list.join(',')
  }

  async info(space: string | null = null): Promise<BridgeInfo | null> {
    let token = this.state.token
    if (space !== null) {
      const found = this.state.spaceTokens.find(([k]) => k === space)
      if (found) token = found[1]
      else {
        token = simpleUuid()
        this.state.spaceTokens.push([space, token])
        saveState(this.state)
        void this.syncPushes()
      }
    }
    const addr = await this.addrs()
    return addr ? { addr, key: this.state.publicKey, token } : null
  }

  relayOffer(): string | null {
    const target = relayTarget()
    return target ? formatRelayOffer(this.state.relayId, this.state.publicKey, target.endpoint, target.tls) : null
  }

  async pairingLink(space: string | null = null, name: string | null = null): Promise<string | null> {
    const info = await this.info(space)
    const relay = this.relayOffer()
    if (!info && !relay) return null
    return formatPairingLink(
      info ? { addrs: info.addr, key: info.key, token: info.token } : null,
      relay,
      name,
      this.p2pInfo(),
    )
  }

  async agentsLink(space: string | null = null, name: string | null = null): Promise<string | null> {
    const addr = await this.addrs()
    if (!addr) return null
    let d = this.state.devices.find((x) => x.use === 'agents' && !x.name && x.space === space)
    if (!d) {
      d = { id: simpleUuid(), name: '', token: simpleUuid(), space, folder: null, use: 'agents' }
      this.state.devices.push(d)
      saveState(this.state)
      this.emitEvent({ type: 'changed' })
    }
    const lan = { addrs: addr, key: this.state.publicKey, token: d.token }
    return formatPairingLink(lan, this.relayOffer(), name ?? deviceName(), this.p2pInfo(), 'agents')
  }

  devices(): Device[] {
    return this.state.devices.map((d) => ({ ...d }))
  }

  connections(): Connection[] {
    return [...this.conns.values()].map((c) => ({ ...c.info })).sort((a, b) => a.conn - b.conn)
  }

  disconnect(conn: number): void {
    this.conns.get(conn)?.cut()
  }

  revoke(deviceId: string): void {
    this.state.devices = this.state.devices.filter((d) => d.id !== deviceId)
    saveState(this.state)
    for (const c of [...this.conns.values()]) if (c.info.deviceId === deviceId) c.cut()
    void this.syncPushes()
    this.emitEvent({ type: 'changed' })
  }

  renameDevice(deviceId: string, name: string): void {
    const d = this.state.devices.find((x) => x.id === deviceId)
    const to = name.trim()
    if (!d || !to) return
    d.name = to
    saveState(this.state)
    for (const c of this.conns.values()) if (c.info.deviceId === deviceId) c.info.device = to
    this.emitEvent({ type: 'changed' })
  }

  setFolder(deviceId: string, folder: string | null): void {
    const d = this.state.devices.find((x) => x.id === deviceId)
    if (d?.use === 'all') {
      const f = folder?.startsWith('/') ? folder : null
      d.folder = f && f.length > 1 ? f.replace(/\/+$/, '') : f
    }
    saveState(this.state)
    for (const c of [...this.conns.values()]) if (c.info.deviceId === deviceId) c.cut()
    this.emitEvent({ type: 'changed' })
  }

  revokeAll(): void {
    this.state.devices = []
    this.state.token = simpleUuid()
    this.state.spaceTokens = []
    saveState(this.state)
    for (const c of [...this.conns.values()]) c.cut()
    void this.syncPushes()
    this.emitEvent({ type: 'changed' })
  }

  answerPairing(id: number, answer: PairAnswer | null): void {
    this.answers.get(id)?.(answer)
  }

  relayChanged(): void {
    this.relayControl?.close()
    this.relayWake?.()
    void this.syncPushes()
  }

  removeSpace(home: string): void {
    if (!home || home === firstSpaceHome()) return
    const tokensBefore = this.state.spaceTokens.length
    this.state.spaceTokens = this.state.spaceTokens.filter(([space]) => space !== home)
    const devicesBefore = this.state.devices.length
    this.state.devices = this.state.devices.filter((d) => d.space !== home)
    for (const c of [...this.conns.values()]) {
      if (c.info.space === home) c.cut()
    }
    if (this.state.spaceTokens.length !== tokensBefore || this.state.devices.length !== devicesBefore) {
      saveState(this.state)
      this.emitEvent({ type: 'changed' })
    }
    const link = this.spaceLinks.get(home)
    if (link) {
      link.stopped = true
      link.wake?.()
      if (link.socket) this.detachSpaceSocket(link, link.socket)
      this.spaceLinks.delete(home)
    }
    void this.syncPushes()
  }

  private authorize(
    token: string,
    said: string,
  ): { name: string; deviceId: string | null; space: string | null } | null {
    const s = this.state
    if (token === s.token) return { name: said, deviceId: null, space: null }
    const space = s.spaceTokens.find(([, t]) => t === token)
    if (space) return { name: said, deviceId: null, space: space[0] }
    const d = s.devices.find((x) => x.token === token)
    if (d && !d.name) {
      d.name = said
      saveState(s)
      this.emitEvent({ type: 'changed' })
    }
    return d ? { name: d.name, deviceId: d.id, space: d.space } : null
  }

  private goodTokens(): string[] {
    return [this.state.token, ...this.state.spaceTokens.map(([, t]) => t), ...this.state.devices.map((d) => d.token)]
  }

  private homeOf = (space: string | null): string => space ?? firstSpaceHome()

  private baseId(): string | null {
    if (this.cachedBaseId === undefined) this.cachedBaseId = legacyPushBaseId()
    return this.cachedBaseId
  }

  private trackedSpaces(): (string | null)[] {
    const seen = new Set<string | null>([null])
    for (const [space] of this.state.spaceTokens) seen.add(space)
    for (const d of this.state.devices) seen.add(d.space)
    for (const h of spaces()) {
      const home = spaceHomeOf(h.url)
      if (home) seen.add(home)
    }
    return [...seen]
  }

  private gateway(): { endpoint: string; tls: boolean } | null {
    const target = relayTarget()
    const endpoint = target?.endpoint.trim() ?? ''
    if (!endpoint || endpoint.startsWith('relay.paseo.sh')) return null
    return { endpoint, tls: target!.tls }
  }

  private syncAuthBody(space: string | null): Record<string, unknown> {
    const gw = this.gateway()
    return {
      baseId: this.baseId(),
      space,
      secret: b64(this.state.privateKey),
      tokens: this.goodTokens(),
      gateway: gw?.endpoint ?? '',
      tls: gw?.tls ?? false,
    }
  }

  private ensureSpaceLink(space: string | null): SpaceLink {
    const home = this.homeOf(space)
    let link = this.spaceLinks.get(home)
    if (!link) {
      link = {
        space,
        home,
        socket: null,
        connecting: null,
        synced: null,
        pending: new Map(),
        wake: null,
        looping: false,
        stopped: false,
      }
      this.spaceLinks.set(home, link)
    }
    if (this.started && !link.looping && !link.stopped && !this.stopped) {
      link.looping = true
      void this.spaceLoop(link)
    }
    return link
  }

  private async spaceLoop(link: SpaceLink): Promise<void> {
    let wait = 500
    while (!this.stopped && !link.stopped) {
      let socket = link.socket && !link.socket.isClosed ? link.socket : null
      if (!socket) {
        const endpoint = discoverIn(link.home)
        if (!endpoint.url.endsWith(':0/ws')) {
          socket = await this.connectLink(link).catch(() => null)
        }
      }
      if (socket && !socket.isClosed) {
        wait = 500
        await socket.closed
        this.detachSpaceSocket(link, socket)
      }
      if (this.stopped || link.stopped) return
      await this.waitSpace(link, wait)
      wait = Math.min(wait * 2, SPACE_PARK_MS)
    }
  }

  private waitSpace(link: SpaceLink, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.stopped || link.stopped) return resolve()
      let settled = false
      let watcher: FSWatcher | null = null
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        watcher?.close()
        if (link.wake === done) link.wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      try {
        watcher = watch(link.home, { persistent: false }, (_event, name) => {
          if (!name || name === 'aries.pid') done()
        })
        watcher.on('error', () => {
          watcher?.close()
          watcher = null
        })
      } catch {
        watcher = null
      }
      link.wake = done
    })
  }

  private connectLink(link: SpaceLink): Promise<Socket | null> {
    if (link.socket && !link.socket.isClosed) return Promise.resolve(link.socket)
    if (link.connecting) return link.connecting
    const attempt = (async (): Promise<Socket | null> => {
      if (this.stopped || link.stopped) return null
      const endpoint = discoverIn(link.home)
      if (endpoint.url.endsWith(':0/ws')) return null
      let socket: Socket
      try {
        socket = this.track(await Socket.connect(endpoint.url, 5_000))
      } catch {
        return null
      }
      if (this.stopped || link.stopped) {
        socket.close()
        return null
      }
      this.attachSpaceSocket(link, socket, endpoint.credential)
      link.wake?.()
      return socket
    })().finally(() => {
      if (link.connecting === attempt) link.connecting = null
    })
    link.connecting = attempt
    return attempt
  }

  private attachSpaceSocket(link: SpaceLink, socket: Socket, credential: string | null): void {
    link.socket = socket
    socket.onFrame((frame) => this.onSpaceFrame(link, socket, frame))
    void socket.closed.then(() => this.detachSpaceSocket(link, socket))
    const hello: Record<string, unknown> = { type: 'hello', protocolVersion: 1 }
    if (credential) hello.auth = { kind: 'localCredential', token: credential }
    socket.send(JSON.stringify(hello))
    link.synced = this.sendSyncAuth(link).catch(() => {
      if (!socket.isClosed) socket.close()
    })
  }

  private detachSpaceSocket(link: SpaceLink, socket: Socket): void {
    if (link.socket !== socket) return
    link.socket = null
    link.synced = null
    for (const [, pending] of link.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Service disconnected'))
    }
    link.pending.clear()
    if (!socket.isClosed) socket.close()
  }

  private onSpaceFrame(link: SpaceLink, socket: Socket, frame: Frame): void {
    if (typeof frame !== 'string') return
    let v: unknown
    try {
      v = JSON.parse(frame)
    } catch {
      return
    }
    if (!isObject(v)) return
    if (v.type === 'hello.rejected') {
      socket.close()
      return
    }
    if (v.type !== 'session' || !isObject(v.message)) return
    const type = str(v.message.type)
    const payload = isObject(v.message.payload) ? v.message.payload : null
    if (!type || !payload) return
    if (type === 'push.forgotten') {
      const device = str(payload.device)
      const pairing = str(payload.pairing)
      if (device && pairing) this.onLiveForgotten(device, pairing)
      return
    }
    const requestId = str(payload.requestId)
    if (!requestId) return
    const pending = link.pending.get(requestId)
    if (!pending) return
    link.pending.delete(requestId)
    clearTimeout(pending.timer)
    if (type === 'rpc_error') pending.reject(new Error(str(payload.error) ?? 'Service request failed'))
    else pending.resolve(payload)
  }

  private requestOnSocket(
    link: SpaceLink,
    socket: Socket,
    type: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (socket.isClosed) return reject(new Error('Service closed'))
      const requestId = simpleUuid()
      const timer = setTimeout(() => {
        link.pending.delete(requestId)
        reject(new TimeoutError(`Service request ${type} timed out`))
      }, SPACE_RPC_TIMEOUT_MS)
      link.pending.set(requestId, { resolve, reject, timer })
      socket.send(JSON.stringify({ type: 'session', message: { ...body, type, requestId } }))
    })
  }

  private async requestSpace(
    space: string | null,
    type: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const link = this.ensureSpaceLink(space)
    const socket = link.socket && !link.socket.isClosed ? link.socket : await this.connectLink(link)
    if (!socket || socket.isClosed) throw new Error('Service unavailable')
    if (link.synced) await link.synced
    if (link.socket !== socket || socket.isClosed) throw new Error('Service disconnected')
    return this.requestOnSocket(link, socket, type, body)
  }

  private async sendSyncAuth(link: SpaceLink): Promise<void> {
    const socket = link.socket
    if (!socket || socket.isClosed) return
    const res = await this.requestOnSocket(link, socket, 'push.sync_auth.request', this.syncAuthBody(link.space))
    this.applyForgotten(res.forgotten)
  }

  private revokeAndNotifyForgotten(device: string, pairing: string): boolean {
    const own = this.state.devices.find((d) => d.token === pairing)
    if (own) this.revoke(own.id)
    this.emitEvent({ type: 'forgotten', device })
    return Boolean(own)
  }

  private onLiveForgotten(device: string, pairing: string): void {
    const key = `${device}\0${pairing}`
    if (this.handledForgotten.size >= 256) this.handledForgotten.clear()
    this.handledForgotten.add(key)
    const revoked = this.revokeAndNotifyForgotten(device, pairing)
    if (!revoked) void this.syncPushes()
  }

  private applyForgotten(list: unknown): void {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      if (!isObject(entry)) continue
      const device = str(entry.device)
      const pairing = str(entry.pairing)
      if (!device || !pairing) continue
      if (this.handledForgotten.delete(`${device}\0${pairing}`)) continue
      this.revokeAndNotifyForgotten(device, pairing)
    }
  }

  private async syncSpaceAuth(space: string | null): Promise<void> {
    if (this.stopped) return
    const link = this.ensureSpaceLink(space)
    if (link.socket && !link.socket.isClosed) {
      try {
        await this.sendSyncAuth(link)
      } catch {}
      return
    }
    const reused = link.connecting !== null
    const socket = await this.connectLink(link).catch(() => null)
    if (!socket || socket.isClosed) return
    if (link.synced) await link.synced
    if (reused && link.socket === socket && !socket.isClosed) {
      try {
        await this.sendSyncAuth(link)
      } catch {}
    }
  }

  syncPushes(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.pushSyncing) {
      this.pushDirty = true
      return this.pushSyncing
    }
    const run = (async () => {
      do {
        this.pushDirty = false
        const list = this.trackedSpaces()
        const active = new Set(list.map((space) => this.homeOf(space)))
        for (const [home, link] of this.spaceLinks) {
          if (!active.has(home)) {
            link.stopped = true
            link.wake?.()
            if (link.socket) this.detachSpaceSocket(link, link.socket)
            this.spaceLinks.delete(home)
          }
        }
        await Promise.all(list.map((space) => this.syncSpaceAuth(space)))
      } while (this.pushDirty && !this.stopped)
    })().finally(() => {
      if (this.pushSyncing === run) this.pushSyncing = null
      if (this.pushDirty && !this.stopped) {
        this.pushDirty = false
        void this.syncPushes()
      }
    })
    this.pushSyncing = run
    return run
  }

  private async registerPush(
    v: Record<string, unknown>,
    pairing: string,
    space: string | null,
  ): Promise<string | null> {
    const s = (k: string) => str(v[k]) ?? ''
    try {
      const res = await this.requestSpace(space, 'push.register.request', {
        pairing,
        device: s('device'),
        token: s('token'),
        env: s('env') === 'development' ? 'development' : 'production',
        app: /^[A-Za-z0-9.-]{1,155}$/.test(s('app')) ? s('app') : '',
        lang: s('lang'),
        icon: isAppIconId(v.icon) ? v.icon : '',
        hide: v.hide === true,
        ...(isObject(v.events) ? { events: v.events } : {}),
        ...(isObject(v.activity) ? { activity: v.activity } : {}),
        space,
        baseId: this.baseId(),
      })
      return JSON.stringify({
        type: 'aries_push_info',
        gateway: str(res.gateway) ?? '',
        tls: res.tls === true,
        id: str(res.id) ?? '',
      })
    } catch {
      return null
    }
  }

  private async relayLoop(): Promise<void> {
    let wait = 1000
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (this.stopped) return resolve()
        let timer: ReturnType<typeof setTimeout>
        const done = () => {
          clearTimeout(timer)
          this.relayWake = null
          resolve()
        }
        timer = setTimeout(done, ms)
        this.relayWake = () => {
          wait = 1000
          done()
        }
      })
    const park = () =>
      new Promise<void>((resolve) => {
        if (this.stopped) return resolve()
        let settled = false
        let watcher: FSWatcher | null = null
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          watcher?.close()
          this.relayWake = null
          wait = 1000
          resolve()
        }
        const timer = setTimeout(done, RELAY_RECHECK_MS)
        try {
          watcher = watch(firstSpaceHome(), { persistent: false }, (_event, name) => {
            if (!name || name === 'config.json') done()
          })
          watcher.on('error', () => {
            watcher?.close()
            watcher = null
          })
        } catch {
          watcher = null
        }
        this.relayWake = done
      })
    while (!this.stopped) {
      const target = relayTarget()
      if (!target) {
        await park()
        if (!this.stopped && relayTarget()) void this.syncPushes()
        continue
      }
      const base = `${target.tls ? 'wss' : 'ws'}://${target.endpoint}/ws?serverId=${this.state.relayId}&role=server&v=2`
      try {
        const control = this.track(await Socket.connect(base, 10_000))
        wait = 1000
        this.relayControl = control
        await this.relayControlLoop(control, base)
      } catch {}
      this.relayControl = null
      if (this.stopped) return
      await sleep(wait)
      wait = Math.min(wait * 2, 30_000)
    }
  }

  private async relayControlLoop(control: Socket, base: string): Promise<void> {
    const open = new Set<string>()
    let heard = Date.now()
    control.ws.on('pong', () => (heard = Date.now()))
    const ping = setInterval(() => {
      if (Date.now() - heard > 30_000) control.close()
      else control.ws.ping()
    }, 10_000)
    try {
      for (;;) {
        const frame = await control.recv()
        if (frame === null) return
        heard = Date.now()
        if (typeof frame !== 'string') continue
        let v: Record<string, unknown>
        try {
          v = JSON.parse(frame) as Record<string, unknown>
        } catch {
          continue
        }
        let ids: string[] = []
        if (v.type === 'ping') {
          control.send(JSON.stringify({ type: 'pong' }))
          continue
        } else if (v.type === 'connected' && typeof v.connectionId === 'string') ids = [v.connectionId]
        else if (v.type === 'sync' && Array.isArray(v.connectionIds))
          ids = v.connectionIds.filter((x): x is string => typeof x === 'string')
        for (const conn of ids) {
          if (!conn || open.has(conn)) continue
          open.add(conn)
          void (async () => {
            try {
              const data = this.track(await Socket.connect(`${base}&connectionId=${conn}`, 10_000))
              await this.serve(data, 'relay').catch(() => data.close())
            } catch {}
            open.delete(conn)
          })()
        }
      }
    } finally {
      clearInterval(ping)
    }
  }

  async serve(phone: Socket, via: Via): Promise<void> {
    try {
      await this.serveInner(phone, via)
    } finally {
      phone.close()
    }
  }

  private async serveInner(phone: Socket, via: Via): Promise<void> {
    let channel: ReturnType<typeof respond> | null = null
    while (!channel) {
      const frame = await phone.recv(10_000)
      if (frame === null) return
      if (typeof frame !== 'string') continue
      try {
        channel = respond(this.state.privateKey, frame, { deflate: via !== 'lan' })
      } catch {}
    }
    const { ready, sender, receiver } = channel
    phone.send(ready)

    let first: Record<string, unknown> | null = null
    while (!first) {
      const frame = await phone.recv(10_000)
      if (frame === null) return
      const plain = receiver.open(frame)
      if (plain === null) phone.send(ready)
      else if (typeof plain === 'string') {
        try {
          const v = JSON.parse(plain) as unknown
          first = isObject(v) ? v : {}
        } catch {
          first = {}
        }
      } else throw new Error('unexpected frame')
    }
    const saidName = str(first.device)
    const said = saidName && saidName.trim() ? saidName : 'Unknown device'
    const pairing = str(first.token) ?? ''
    if (first.type === 'aries_pair_request') {
      const reply = await this.pair(said, first.use === 'agents' ? 'agents' : 'all', sender, phone)
      phone.send(sender.seal(reply))
      return
    }
    const who =
      first.type === 'aries_bridge_auth' || first.type === 'victor_bridge_auth' ? this.authorize(pairing, said) : null
    if (!who) return this.refuse(phone, sender, `"${said}" (${str(first.type) ?? 'no type'})`, via)
    const p2p = first.p2p === true ? this.p2pInfo() : null
    if (p2p) {
      const word = { type: 'aries_bridge_p2p', id: p2p.id, relay: p2p.relay, offer: this.relayOffer() }
      phone.send(sender.seal(JSON.stringify(word)))
    }

    const device = this.state.devices.find((d) => d.id === who.deviceId)
    const folder = device?.folder ?? null
    const agentsOnly = device?.use === 'agents' ? device.id : null
    const conn = this.next++
    let cut: () => void = () => {}
    const cutting = new Promise<void>((resolve) => (cut = resolve))
    this.conns.set(conn, {
      info: {
        conn,
        device: who.name,
        deviceId: who.deviceId,
        space: who.space,
        relayed: via === 'relay',
        p2p: via === 'p2p',
      },
      cut,
    })
    this.emitEvent({ type: 'connected', conn, device: who.name })
    try {
      await this.forward(phone, sender, receiver, cutting, who.space, pairing, folder, agentsOnly)
    } finally {
      this.conns.delete(conn)
      this.emitEvent({ type: 'disconnected', conn })
    }
  }

  private async refuse(phone: Socket, sender: Sender, who: string, via: Via): Promise<void> {
    phone.send(sender.seal(JSON.stringify({ type: 'hello.rejected', reason: NOT_PAIRED })))
    const name = who.replace(/[^\x20-\x7e\u00a0-\uffff]/g, '').slice(0, 120)
    if (Date.now() - (this.refusedSaid.get(name) ?? 0) > 3_600_000) {
      if (this.refusedSaid.size >= 64) this.refusedSaid.clear()
      this.refusedSaid.set(name, Date.now())
      console.warn(
        `the bridge refused a device with no pairing here, ${{ lan: 'on the LAN', relay: 'through the relay', p2p: 'peer to peer' }[via]}: ${name}`,
      )
    }
    if (this.refused >= REFUSED_AT_ONCE) return
    this.refused += 1
    phone.onFrame(() => {})
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.refusedMs)
      void phone.closed.then(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    this.refused -= 1
  }

  private async pair(device: string, use: LinkUse, sender: Sender, phone: Socket): Promise<string> {
    const refused = deniedText('aries_pair_denied')
    const code = sender.pairingCode()
    if (!code) return refused
    if (this.asking) return deniedText('aries_pair_denied', { busy: true })
    this.asking = true
    const id = this.next++
    let answer: PairAnswer | null = null
    try {
      answer = await new Promise<PairAnswer | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 180_000)
        this.answers.set(id, (a) => {
          clearTimeout(timer)
          resolve(a)
        })
        phone.onFrame(() => {})
        void phone.closed.then(() => {
          clearTimeout(timer)
          resolve(null)
        })
        this.emitEvent({ type: 'pairRequest', id, device, code, use })
      })
    } finally {
      this.answers.delete(id)
      this.asking = false
    }
    if (!answer) {
      this.emitEvent({ type: 'pairEnded', id })
      return refused
    }
    const d: Device = { id: simpleUuid(), name: device, token: simpleUuid(), space: answer.space, folder: null, use }
    this.state.devices.push(d)
    saveState(this.state)
    void this.syncPushes()
    this.emitEvent({ type: 'changed' })
    const lan = await this.addrs()
    if (!lan) return refused
    const link = formatPairingLink(
      { addrs: lan, key: this.state.publicKey, token: d.token },
      answer.relay,
      answer.name,
      this.p2pInfo(),
      use,
    )
    return JSON.stringify({ type: 'aries_pair_ok', link })
  }

  private async forward(
    phone: Socket,
    sender: Sender,
    receiver: Receiver,
    cutting: Promise<void>,
    space: string | null,
    pairing: string,
    folder: string | null,
    agentsOnly: string | null,
  ): Promise<void> {
    const endpoint = discoverIn(this.homeOf(space))
    const service = this.track(await Socket.connect(endpoint.url, 10_000))
    let paused = false
    let helloSent = false
    const toPhone = (frame: Frame) => {
      phone.send(sender.seal(frame))
      if (!paused && !phone.isClosed && phone.bufferedAmount > HIGH_WATER_BYTES) {
        paused = true
        service.pause()
        phone.onDrain(() => {
          paused = false
          service.resume()
        })
      }
    }
    const gate = agentsOnly ? new AgentsGate(agentsOnly, endpoint.credential ?? null) : null
    let heard = Date.now()
    let end: () => void = () => {}
    const ended = new Promise<void>((resolve) => (end = resolve))
    const check = setInterval(
      () => {
        if (Date.now() - heard > this.silenceMs) end()
      },
      Math.min(5000, this.silenceMs / 2),
    )

    service.onFrame((frame) => {
      if (typeof frame === 'string' && isPushForgottenFrame(frame)) return
      if (gate) {
        const passed = gate.fromService(frame)
        try {
          if (passed.device !== null) toPhone(passed.device)
        } catch {
          end()
        }
        for (const waited of passed.service) service.send(waited)
        if (passed.end) end()
        return
      }
      if (folder && typeof frame === 'string') {
        const kept = folderScope.scope(frame, folder)
        if (kept === null) return
        frame = kept
      }
      try {
        toPhone(frame)
      } catch {
        end()
      }
    })
    phone.onFrame((frame) => {
      heard = Date.now()
      let plain: Frame | null
      try {
        plain = receiver.open(frame)
      } catch {
        end()
        return
      }
      if (plain === null) return
      if (gate) {
        const capped = typeof plain === 'string' ? cappedRefusal(plain, space) : null
        if (capped) toPhone(capped)
        else for (const passed of gate.fromDevice(plain)) service.send(passed)
        return
      }
      if (typeof plain === 'string') {
        const own = this.ownAnswer(plain, toPhone, pairing, space, folder)
        if (own === 'answered') return
        if (!helloSent) {
          try {
            const v = JSON.parse(plain) as unknown
            if (isObject(v) && v.type === 'hello') {
              helloSent = true
              if (endpoint.credential) v.auth = { kind: 'localCredential', token: endpoint.credential }
              else delete v.auth
              v.bridged = true
              delete v.lent
              if (isObject(v.capabilities)) delete v.capabilities.todo_interactive
              plain = JSON.stringify(v)
            }
          } catch {}
        }
      }
      service.send(plain)
    })
    try {
      await Promise.race([cutting, ended, phone.closed, service.closed])
    } finally {
      clearInterval(check)
      service.close()
    }
  }

  private ownAnswer(
    text: string,
    toPhone: (f: Frame) => void,
    pairing: string,
    space: string | null,
    folder: string | null,
  ): 'answered' | 'pass' {
    const capped = cappedRefusal(text, space)
    if (capped) {
      toPhone(capped)
      return 'answered'
    }
    if (folder) {
      const refusal = folderScope.refuse(text, folder)
      if (refusal) {
        toPhone(refusal)
        return 'answered'
      }
    }
    const marked = [
      '"images"',
      'aries_pictures_request',
      'aries_usage_request',
      'aries_push_register',
      'aries_github_request',
    ].some((m) => text.includes(m))
    if (!marked) return 'pass'
    let v: unknown
    try {
      v = JSON.parse(text)
    } catch {
      return 'pass'
    }
    if (!isObject(v)) return 'pass'
    const field = (k: string) => str(v[k]) ?? ''
    switch (v.type) {
      case 'aries_usage_request':
        void localUsage().then(
          (report) => toPhone(JSON.stringify({ type: 'aries_usage', report })),
          () => toPhone(JSON.stringify({ type: 'aries_usage' })),
        )
        return 'answered'
      case 'aries_github_request': {
        const key = field('key')
        void runGithub(v.request as GithubOp).then(
          (data) => toPhone(JSON.stringify({ type: 'aries_github', key, ok: true, data })),
          (error: Error) => toPhone(JSON.stringify({ type: 'aries_github', key, ok: false, error: error.message })),
        )
        return 'answered'
      }
      case 'aries_push_register':
        void this.registerPush(v, pairing, space).then((reply) => {
          if (!reply) return
          try {
            toPhone(reply)
          } catch {}
        })
        return 'answered'
      case 'aries_pictures_request': {
        const [messageId, words, cwd] = [field('messageId'), field('text'), field('cwd')]
        const answer = (list: string[]) =>
          JSON.stringify({ type: 'aries_pictures', messageId, text: words, pictures: list })
        void (async () => {
          try {
            const kept = await pictures.of(messageId, words)
            if (kept.length) {
              toPhone(answer(kept))
              return
            }
            const found = await pictures.findInRecords(cwd, messageId, words)
            toPhone(answer(found))
          } catch {
            toPhone(answer([]))
          }
        })()
        return 'answered'
      }
      default:
        pictures.keepFrom(v)
        return 'pass'
    }
  }
}

export function cappedRefusal(text: string, home: string | null): string | null {
  if (!(text.includes('send_agent_message_request') || text.includes('create_agent_request')) || !spaceOver(home))
    return null
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const message = isObject(v) && isObject(v.message) ? v.message : null
  if (!message || (message.type !== 'send_agent_message_request' && message.type !== 'create_agent_request'))
    return null
  const s = home ? spaceSpend(home) : undefined
  const error = s
    ? `This space has used its monthly limit ($${s.spent.toFixed(2)} of $${s.cap.toFixed(2)}). Ask its owner to raise it, or wait for next month.`
    : 'This space has used its monthly limit.'
  return JSON.stringify({
    type: 'session',
    message: { type: 'rpc_error', payload: { requestId: message.requestId ?? null, error } },
  })
}

export { TimeoutError }
