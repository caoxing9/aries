// Aries's LAN bridge:
// phones on the same network reach this Mac's service directly, and phones
// away from it peer to peer (`./p2p`) or through the relay, without
// exposing the service.
//
// The service keeps listening on loopback only. The bridge listens on the
// LAN, runs the end-to-end handshake (Noise NK, with the bridge's own
// static key from the pairing QR), then requires a pairing token as the
// first sealed frame. Only then does it open a socket to the space's
// service, adding this machine's local credential to the phone's hello,
// and forwards frames both ways.
//
// Two ways to a token: the pairing QR's (whoever sees this Mac's screen),
// or one of a device's own, which a phone that found the bridge on the LAN
// asks for and gets only once someone at this Mac allows it, both showing
// the session's code. Its keys, tokens and devices are kept in
// `bridge.json`, the file earlier versions kept, so phones paired before
// stay paired.

import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import { AgentsGate } from './agentsOnly'
import { advertise, stopAdvertising } from './bonjour'
import { isAppIconId } from '@aries/core/appIcons'
import { b64, type Frame, generateKey, type Receiver, respond, type Sender, unb64 } from '@aries/bridge/channel'
import { discoverIn, relayTarget } from './config'
import { dataPath, firstSpaceHome, isObject, readJson, simpleUuid, str, writePrivate } from './files'
import * as folderScope from './folderScope'
import { formatPairingLink, formatRelayOffer, type LinkUse } from '@aries/bridge/links'
import { deviceName, lanIp, tailscaleIp } from './net'
import { DEFAULT_P2P_RELAY, hostedRelay, idOf, newSecret, P2pHost } from './p2p'
import * as pictures from './pictures'
import { activityFrom, eventsFrom, gatewayUrl, PushRecord, syncServices, updateRecord, type Wants } from './push'
import { Socket, TimeoutError } from './socket'
import type { GithubOp } from '../../shared/github'
import { runGithub } from '../github'
import { localUsage, spaceOver, spaceSpend } from '../usageScan'

/** A device paired through the LAN, with a token of its own. */
export interface Device {
  id: string
  name: string
  token: string
  /** The space on this Mac it reaches (its service's home); `null`: the first. */
  space: string | null
  /** The one folder of this Mac it may use; `null`: all. */
  folder: string | null
  /** `agents`: only the agents here, for folders of its own (`./agentsOnly`). */
  use: LinkUse
}

/** A device connected now. */
export interface Connection {
  conn: number
  device: string
  /** Its paired device's id; `null` for a QR's token. */
  deviceId: string | null
  space: string | null
  /** It came through the relay (else over the LAN, or peer to peer). */
  relayed: boolean
  /** It came peer to peer. */
  p2p: boolean
}

/** How a device's socket came: over the LAN, through the relay, or peer to peer. */
export type Via = 'lan' | 'relay' | 'p2p'

/** What a pairing QR carries about the bridge. */
export interface BridgeInfo {
  /** `ip:port` on the LAN, then on Tailscale: comma separated, tried in order. */
  addr: string
  key: Uint8Array
  token: string
}

/** Someone at this Mac allowed a pairing: the relay link to hand the phone, the space it joins. */
export interface PairAnswer {
  relay: string | null
  space: string | null
  /** What the phone calls this computer (a space's name with it). */
  name: string | null
}

export type BridgeEvent =
  | { type: 'pairRequest'; id: number; device: string; code: string; use: LinkUse }
  | { type: 'pairEnded'; id: number }
  | { type: 'connected'; conn: number; device: string }
  | { type: 'disconnected'; conn: number }
  /** A device forgot this computer (on the phone): its own pairing went. */
  | { type: 'forgotten'; device: string }
  | { type: 'changed' }

export interface BridgeOptions {
  /** Where it listens; `0.0.0.0` (the LAN) unless told otherwise. */
  host?: string
  /** Advertised with Bonjour on the LAN. */
  bonjour?: boolean
  /** How often each space's service is told who wants notifications (ms). */
  pushEvery?: number
  /** How long a connected device may stay silent (it pings every 10 s). */
  silenceMs?: number
  /** How long a refused device is kept waiting before it is let go. */
  refusedMs?: number
  /** The `aries-p2p` program; without it, no peer to peer. */
  p2pProgram?: string | null
}

/** What a refused device is told. */
const NOT_PAIRED = 'This device is not paired with this computer. Pair it again.'
/** The refused devices kept waiting at once; one more is let go at once. */
const REFUSED_AT_ONCE = 32

/** The bridge's own file (`bridge.json`). */
interface State {
  privateKey: Uint8Array
  publicKey: Uint8Array
  token: string
  spaceTokens: [string, string][]
  relayId: string
  port: number
  devices: Device[]
  /** The peer to peer endpoint's key (Sophon's, kept). */
  p2p: Uint8Array
  /** The relay for peer to peer it was last at home on. */
  p2pRelay: string | null
  /** What else the file holds, kept as it is. */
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
    // Apart: an Aries from before, which would let them do everything, does not know them.
    agentsDevices: kept('agents'),
    spaceTokens: Object.fromEntries(s.spaceTokens),
    relayId: s.relayId,
    p2p: b64(s.p2p),
    p2pRelay: s.p2pRelay,
  })
}

/** The answer to a request a device may not make: as the service's own errors come. */
function deniedText(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, ...extra })
}

export class Bridge extends EventEmitter<{ event: [BridgeEvent] }> {
  private state: State
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  /** Where `aries-p2p` hands the bridge each peer to peer session: loopback only. */
  private p2pServer: Server | null = null
  private p2pWss: WebSocketServer | null = null
  private p2pHost: P2pHost | null = null
  private readonly conns = new Map<number, { info: Connection; cut: () => void }>()
  private next = 1
  private asking = false
  private readonly answers = new Map<number, (answer: PairAnswer | null) => void>()
  private readonly sockets = new Set<Socket>()
  private stopped = false
  private relayControl: Socket | null = null
  private relayWake: (() => void) | null = null
  private pushTimer: ReturnType<typeof setInterval> | null = null
  private readonly pushWritten = new Set<string>()
  private readonly silenceMs: number
  private readonly refusedMs: number
  /** The refused devices kept waiting now. */
  private refused = 0
  /** When each refused device was last named in the log. */
  private readonly refusedSaid = new Map<string, number>()

  constructor(private readonly options: BridgeOptions = {}) {
    super()
    this.state = loadState()
    this.silenceMs = options.silenceMs ?? 35_000
    this.refusedMs = options.refusedMs ?? 60_000
  }

  /** Starts listening (the saved port, else any), advertised on the LAN. */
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
    if (this.options.bonjour !== false) advertise(deviceName(), this.state.port, b64(this.state.publicKey))
    void this.relayLoop()
    this.syncPushes()
    this.pushTimer = setInterval(() => this.syncPushes(), this.options.pushEvery ?? 10_000)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.pushTimer) clearInterval(this.pushTimer)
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

  /**
   * Peer to peer: a loopback listener of its own (whatever comes to it came
   * through `aries-p2p`), and the endpoint run beside the bridge.
   */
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

  /**
   * The relay for peer to peer: the relay server's own when it hosts one,
   * else Aries's; `undefined` when the relay server set does not answer now.
   */
  private async ownP2pRelay(): Promise<string | undefined> {
    const target = relayTarget()
    if (!target) return DEFAULT_P2P_RELAY
    const hosted = await hostedRelay(target.endpoint, target.tls)
    return hosted === undefined ? undefined : (hosted ?? DEFAULT_P2P_RELAY)
  }

  /** How a device reaches the bridge peer to peer (its id and relay); `null` with no endpoint. */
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

  // ----------------------------------------------------------- what it is

  /** The bridge's addresses now: the LAN's, then Tailscale's. */
  async addrs(): Promise<string | null> {
    // Kept to this machine (tests): its loopback address is the one it has.
    const host = this.options.host ?? '0.0.0.0'
    if (host.startsWith('127.')) return `${host}:${this.state.port}`
    const lan = await lanIp()
    if (!lan) return null
    const list = [`${lan}:${this.state.port}`]
    const ts = tailscaleIp()
    if (ts) list.push(`${ts}:${this.state.port}`)
    return list.join(',')
  }

  /**
   * What the pairing QR of `space` (a service home; `null`: the first)
   * carries now: a token of that space's, made the first time.
   */
  async info(space: string | null = null): Promise<BridgeInfo | null> {
    let token = this.state.token
    if (space !== null) {
      const found = this.state.spaceTokens.find(([k]) => k === space)
      if (found) token = found[1]
      else {
        token = simpleUuid()
        this.state.spaceTokens.push([space, token])
        saveState(this.state)
      }
    }
    const addr = await this.addrs()
    return addr ? { addr, key: this.state.publicKey, token } : null
  }

  /**
   * The relay half of a pairing link: the bridge (its relay id and key) at
   * the relay it registers with. A device reaching it there authenticates
   * to the bridge as on the LAN. `null` without a relay set.
   */
  relayOffer(): string | null {
    const target = relayTarget()
    return target ? formatRelayOffer(this.state.relayId, this.state.publicKey, target.endpoint, target.tls) : null
  }

  /** The link a phone pairs with: the LAN bridge and its place at the relay. */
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

  /**
   * A link that opens only the agents here, for one computer: a device of
   * its own, made now and named once it has come. One made and not used yet
   * is given again.
   */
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

  // ------------------------------------------------------- what it is told

  /** Cuts a connection off; the device may connect again. */
  disconnect(conn: number): void {
    this.conns.get(conn)?.cut()
  }

  /** Forgets a device: its token stops working, its connections end. */
  revoke(deviceId: string): void {
    this.state.devices = this.state.devices.filter((d) => d.id !== deviceId)
    saveState(this.state)
    for (const c of [...this.conns.values()]) if (c.info.deviceId === deviceId) c.cut()
    this.forgetPushesOfRevoked()
    this.emitEvent({ type: 'changed' })
  }

  /** Names device `deviceId` here, whatever it calls itself; it stays connected. */
  renameDevice(deviceId: string, name: string): void {
    const d = this.state.devices.find((x) => x.id === deviceId)
    const to = name.trim()
    if (!d || !to) return
    d.name = to
    saveState(this.state)
    for (const c of this.conns.values()) if (c.info.deviceId === deviceId) c.info.device = to
    this.emitEvent({ type: 'changed' })
  }

  /** Keeps device `deviceId` to `folder` (`null`: all of this Mac). It is cut off, and connects again under it. */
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

  /** Forgets every device and changes the QR's token: everything paired before must pair again. */
  revokeAll(): void {
    this.state.devices = []
    this.state.token = simpleUuid()
    this.state.spaceTokens = []
    saveState(this.state)
    for (const c of [...this.conns.values()]) c.cut()
    this.forgetPushesOfRevoked()
    this.emitEvent({ type: 'changed' })
  }

  /** Answers pairing request `id`: `null` refuses it. */
  answerPairing(id: number, answer: PairAnswer | null): void {
    this.answers.get(id)?.(answer)
  }

  /** The relay set changed: its place there is taken anew. */
  relayChanged(): void {
    this.relayControl?.close()
    this.relayWake?.()
  }

  // ------------------------------------------------------ who may come in

  /** Who a token belongs to: a QR's (named as the phone says) or a paired device's. */
  private authorize(
    token: string,
    said: string,
  ): { name: string; deviceId: string | null; space: string | null } | null {
    const s = this.state
    if (token === s.token) return { name: said, deviceId: null, space: null }
    const space = s.spaceTokens.find(([, t]) => t === token)
    if (space) return { name: said, deviceId: null, space: space[0] }
    const d = s.devices.find((x) => x.token === token)
    // The first to come by an invitation (`agentsLink`) gives it its name.
    if (d && !d.name) {
      d.name = said
      saveState(s)
      this.emitEvent({ type: 'changed' })
    }
    return d ? { name: d.name, deviceId: d.id, space: d.space } : null
  }

  /** Every pairing token good now: the QR's, the spaces' and the devices'. */
  private goodTokens(): string[] {
    return [this.state.token, ...this.state.spaceTokens.map(([, t]) => t), ...this.state.devices.map((d) => d.token)]
  }

  // ------------------------------------------------------------ push

  private homeOf = (space: string | null): string => space ?? firstSpaceHome()

  private gateway(): { endpoint: string; tls: boolean } | null {
    const target = relayTarget()
    return target && gatewayUrl(target.endpoint, target.tls, '') ? target : null
  }

  /**
   * Tells each space's service who wants notifications and what checks an
   * action now; a device a service saw forget this computer loses its own
   * pairing.
   */
  syncPushes(): void {
    const gone = syncServices(this.state.privateKey, this.goodTokens(), this.gateway(), this.homeOf, this.pushWritten)
    for (const [device, token] of gone) {
      updateRecord((r) => r.forget(device, token))
      const own = this.state.devices.find((d) => d.token === token)
      if (own) this.revoke(own.id)
      this.emitEvent({ type: 'forgotten', device })
    }
  }

  private forgetPushesOfRevoked(): void {
    const good = this.goodTokens()
    updateRecord((r) => r.keepOnly(good))
    this.syncPushes()
  }

  /** A device's `aries_push_register`: on, or off, the list; the answer names the gateway. */
  private pushRegister(v: Record<string, unknown>, pairing: string, space: string | null): string {
    const s = (k: string) => str(v[k]) ?? ''
    const device = s('device')
    const wants: Wants = {
      token: s('token'),
      env: s('env') === 'development' ? 'development' : 'production',
      app: /^[A-Za-z0-9.-]{1,155}$/.test(s('app')) ? s('app') : '',
      lang: s('lang'),
      icon: isAppIconId(v.icon) ? v.icon : '',
      hide: v.hide === true,
      pairing,
      space,
      events: eventsFrom(v.events),
      activity: activityFrom(v.activity),
    }
    const good = this.goodTokens()
    if (device) {
      const changed = updateRecord((r) => {
        const registered = r.register(device, wants)
        // Devices forgotten since go, too.
        return r.keepOnly(good) || registered
      })
      if (changed) this.syncPushes()
    }
    const gateway = this.gateway()
    return JSON.stringify({
      type: 'aries_push_info',
      gateway: gateway?.endpoint ?? '',
      tls: gateway?.tls ?? false,
      id: PushRecord.load().spaceId(space),
    })
  }

  // ------------------------------------------------------------- relay

  /**
   * Holds the bridge's place at the relay: a control socket the relay tells
   * of each device that comes for the bridge, and a data socket per device,
   * served as a LAN device is. Reconnects, waiting longer each time.
   */
  private async relayLoop(): Promise<void> {
    let wait = 1000
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms)
        function done() {
          clearTimeout(timer)
          resolve()
        }
        this.relayWake = () => {
          wait = 1000
          done()
        }
      })
    while (!this.stopped) {
      const target = relayTarget()
      if (!target) {
        await sleep(5000)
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

  /** The relay's control socket, until it closes or goes silent. */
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

  // --------------------------------------------------------- a device

  /**
   * A device's socket, from the LAN, the relay or peer to peer: the
   * handshake, its token or a request to pair, then its space's service.
   */
  async serve(phone: Socket, via: Via): Promise<void> {
    try {
      await this.serveInner(phone, via)
    } finally {
      phone.close()
    }
  }

  private async serveInner(phone: Socket, via: Via): Promise<void> {
    // 1. The handshake: the phone's hello, our ready (the phone resends its
    //    hello until it sees the ready; repeats are answered alike).
    let channel: ReturnType<typeof respond> | null = null
    while (!channel) {
      const frame = await phone.recv(10_000)
      if (frame === null) return
      if (typeof frame !== 'string') continue
      try {
        // Away from the LAN, where bytes are what is short, records are deflated.
        channel = respond(this.state.privateKey, frame, { deflate: via !== 'lan' })
      } catch {}
    }
    const { ready, sender, receiver } = channel
    phone.send(ready)

    // 2. The pairing token, sealed, before anything reaches the service; or
    //    a request to pair.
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
    // A device asking how it reaches the bridge peer to peer is told (one
    // paired before the bridge had an endpoint, or whose link names another
    // relay now), and where the bridge is at the relay now (its link may
    // name a relay this Mac has left): before anything of the service's.
    const p2p = first.p2p === true ? this.p2pInfo() : null
    if (p2p) {
      const word = { type: 'aries_bridge_p2p', id: p2p.id, relay: p2p.relay, offer: this.relayOffer() }
      phone.send(sender.seal(JSON.stringify(word)))
    }

    // A device kept to a folder: as it is now (a change cuts it off).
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

  /**
   * A device whose token opens nothing here (revoked), or which says
   * something else than a token (an app from before Aries, whose frames had
   * other names): told so, as the service tells a client it refuses, and
   * then kept waiting before it is let go. Dropped at once, such an app is
   * back within half a second, for as long as it runs: twice a second
   * through the relay, each time a socket there and a handshake here.
   */
  private async refuse(phone: Socket, sender: Sender, who: string, via: Via): Promise<void> {
    phone.send(sender.seal(JSON.stringify({ type: 'hello.rejected', reason: NOT_PAIRED })))
    // In the log once an hour for each: which device it is, for whoever looks for it.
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
    // What it sends meanwhile is read and dropped; its leaving ends the wait.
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

  /** Asks the app whether `device` may pair, and answers the phone: a link with a token of its own, or a refusal. */
  private async pair(device: string, use: LinkUse, sender: Sender, phone: Socket): Promise<string> {
    const refused = deniedText('aries_pair_denied')
    const code = sender.pairingCode()
    if (!code) return refused
    if (this.asking) return deniedText('aries_pair_denied', { busy: true })
    this.asking = true
    const id = this.next++
    let answer: PairAnswer | null = null
    try {
      // The answer, unless the phone leaves or no one answers in time.
      answer = await new Promise<PairAnswer | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 180_000)
        this.answers.set(id, (a) => {
          clearTimeout(timer)
          resolve(a)
        })
        // Anything the phone sends meanwhile is read and dropped; its end ends the wait.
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

  /** Frames both ways between the phone and its space's service, until either side closes or it is cut off. */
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
    // 3. The space's service, and frames both ways.
    const endpoint = discoverIn(this.homeOf(space))
    const service = this.track(await Socket.connect(endpoint.url, 10_000))
    const toPhone = (frame: Frame) => phone.send(sender.seal(frame))
    const gate = agentsOnly ? new AgentsGate(agentsOnly, endpoint.credential ?? null) : null
    let heard = Date.now()
    let end: () => void = () => {}
    const ended = new Promise<void>((resolve) => (end = resolve))
    // A device pings every 10 s while connected: one silent far longer is gone.
    const check = setInterval(
      () => {
        if (Date.now() - heard > this.silenceMs) end()
      },
      Math.min(5000, this.silenceMs / 2),
    )

    service.onFrame((frame) => {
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
      // … and is told of nothing outside its folder.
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
        // The phone's hello gets this machine's credential, which a service with a password requires.
        if (endpoint.credential && plain.includes('"hello"')) {
          try {
            const v = JSON.parse(plain) as unknown
            if (isObject(v) && v.type === 'hello') {
              v.auth = { kind: 'localCredential', token: endpoint.credential }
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

  /**
   * What the bridge answers itself rather than the service: a folder's
   * refusal, push registration, pictures, and what this app does not do yet.
   * `answered`: not for the service.
   */
  private ownAnswer(
    text: string,
    toPhone: (f: Frame) => void,
    pairing: string,
    space: string | null,
    folder: string | null,
  ): 'answered' | 'pass' {
    // A shared space past its monthly cap takes no message and starts no
    // conversation from a device (`usageScan.ts`); reading stays.
    const capped = cappedRefusal(text, space)
    if (capped) {
      toPhone(capped)
      return 'answered'
    }
    // A device kept to a folder asks for nothing outside it.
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
        // This computer's session-log statistics, for a phone (which has no logs).
        void localUsage().then(
          (report) => toPhone(JSON.stringify({ type: 'aries_usage', report })),
          () => toPhone(JSON.stringify({ type: 'aries_usage' })),
        )
        return 'answered'
      case 'aries_github_request': {
        // GitHub with this computer's `gh`, for a device away from it.
        const key = field('key')
        void runGithub(v.request as GithubOp).then(
          (data) => toPhone(JSON.stringify({ type: 'aries_github', key, ok: true, data })),
          (error: Error) => toPhone(JSON.stringify({ type: 'aries_github', key, ok: false, error: error.message })),
        )
        return 'answered'
      }
      case 'aries_push_register':
        toPhone(this.pushRegister(v, pairing, space))
        return 'answered'
      case 'aries_pictures_request': {
        const [messageId, words, cwd] = [field('messageId'), field('text'), field('cwd')]
        const answer = (list: string[]) =>
          JSON.stringify({ type: 'aries_pictures', messageId, text: words, pictures: list })
        const kept = pictures.of(messageId, words)
        if (kept.length) toPhone(answer(kept))
        else
          void pictures.findInRecords(cwd, messageId, words).then(
            (found) => toPhone(answer(found)),
            () => toPhone(answer([])),
          )
        return 'answered'
      }
      default:
        pictures.keepFrom(v)
        return 'pass'
    }
  }
}

/**
 * The answer to a device's request a capped space does not take: sending a
 * message or starting a conversation in shared space `home` past its monthly
 * cap, as the service's own errors come (an `rpc_error` with the request's
 * id). `null`: it passes.
 */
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
