import { homedir } from 'node:os'
import { app, ipcMain, Notification, powerMonitor } from 'electron'
import QRCode from 'qrcode'
import type { EndpointResult } from '../../shared/bridge'
import type {
  DevicesState,
  HostsEvent,
  HostsState,
  HostView,
  NearbyComputer,
  PairingProgress,
  PairRequest,
  PairUse,
} from '../../shared/hosts'
import { daemon, endpoint, endpointIn, p2pProgram, serviceHome } from '../service'
import { browse, resetBrowsing, stopBrowsing } from './bonjour'
import { Bridge, type BridgeEvent } from './bridge'
import { b64, unb64 } from '@aries/bridge/channel'
import { relayEndpoint, setRelayEndpoint } from './config'
import type { PathPreference } from '@aries/bridge/host'
import { parsePairingLink } from '@aries/bridge/links'
import { firstSpaceHome } from './files'
import {
  addHost,
  agentsOnly,
  currentHost,
  type HostProfile,
  hostKind,
  hostLabel,
  isTrusted,
  loadHosts,
  makeSpaceHome,
  mySpaceName,
  portOf,
  removeHost,
  renameHost,
  running,
  setCurrent,
  setMySpaceName,
  spaceHomeOf,
  spaces,
  trustHost,
} from './hosts'
import { deviceName, resolveDeviceName } from './net'
import { readPrefs, writePrefs } from '../prefs'
import { sendToAll, showMainWindow } from '../window'
import { computersChanged, forgetComputer, lentHosts, startBorrow } from '../borrow'
import { P2pDialer } from './p2p'
import { PairError, type ProxyStatus, RemoteProxy, requestPair } from './remote'

const isolated = !!process.env.ARIES_E2E

let bridge: Bridge | null = null
const proxies = new Map<string, RemoteProxy>()
let dialer: P2pDialer | null | undefined

function p2pDialer(): P2pDialer | null {
  if (dialer === undefined) {
    const program = isolated ? null : p2pProgram()
    dialer = program ? new P2pDialer(program) : null
  }
  return dialer
}

export const connectPrefer = (): PathPreference => (readPrefs().connectPrefer === 'relay' ? 'relay' : 'p2p')

function setConnectPrefer(value: PathPreference): void {
  writePrefs({ connectPrefer: value })
  if (!proxies.size) return
  for (const url of [...proxies.keys()]) stopProxy(url)
  send({ type: 'hosts' })
}

function stopProxy(url: string): void {
  proxies.get(url)?.stop()
  proxies.delete(url)
}

function pruneUnusedProxies(): void {
  if (proxies.size === 0) return
  const file = loadHosts()
  const active = file.hosts.find((h) => h.id === file.current)
  const keepUrls = new Set<string>()
  if (active && spaceHomeOf(active.url) === null) keepUrls.add(active.url)
  const lent = lentHosts()
  if (lent.size > 0) {
    for (const h of file.hosts) {
      if (lent.has(h.id)) keepUrls.add(h.url)
    }
  }
  for (const [url, proxy] of [...proxies.entries()]) {
    if (!keepUrls.has(url) && proxy.activeSessions === 0) stopProxy(url)
  }
}

function proxyOf(h: HostProfile): RemoteProxy {
  const known = proxies.get(h.url)
  if (known) return known
  const made = new RemoteProxy(h.url, h.password, (_status: ProxyStatus) => send({ type: 'hosts' }), {
    bonjour: !isolated,
    dialer: p2pDialer(),
    prefer: connectPrefer,
  })
  proxies.set(h.url, made)
  return made
}
let pending: PairRequest | null = null
let pairingNearby: AbortController | null = null
const left = new Map<string, number>()
const connNames = new Map<number, string>()
const QUIET_MS = 600_000

function send(event: HostsEvent): void {
  if (event.type === 'hosts') computersChanged()
  sendToAll('hosts:event', event)
}

const short = (path: string): string => {
  const home = homedir()
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path
}

function spaceName(home: string | null): string | null {
  if (!home) return null
  const h = spaces().find((s) => spaceHomeOf(s.url) === home)
  return h ? hostLabel(h) : home
}

function detailOf(h: HostProfile): string {
  const home = spaceHomeOf(h.url)
  if (home !== null) return [short(home), portOf(home) ? `port ${portOf(home)}` : null].filter(Boolean).join(' · ')
  const now = proxies.get(h.url)?.status.via ?? null
  const how =
    now === 'lan'
      ? 'over the LAN now'
      : now === 'relay'
        ? 'through the relay now'
        : now === 'p2p'
          ? 'peer to peer now'
          : now === 'direct'
            ? 'connected now'
            : null
  const link = parsePairingLink(h.url)
  if (link) {
    const ways = link.lan && link.relay ? 'its LAN or the relay' : link.lan ? 'its LAN only' : 'the relay'
    return ['Paired', how ?? `by ${ways}`, 'end to end encrypted'].join(' · ')
  }
  return [h.url.replace(/(token|password|lanKey|offer)=[^&#/\s]*/g, '$1=***'), how].filter(Boolean).join(' · ')
}

export const hostEndpoint = (): Promise<EndpointResult> => endpointOf(currentHost())

async function endpointOf(h: HostProfile | null): Promise<EndpointResult> {
  if ((!h || spaceHomeOf(h.url) !== null) && !localService())
    return { ok: false, error: 'Agents do not run on this Mac: Settings › Connections' }
  if (!h) return endpoint()
  const home = spaceHomeOf(h.url)
  if (home !== null) return endpointIn(home)
  const proxy = proxyOf(h)
  try {
    const url = await proxy.start()
    return { ok: true, endpoint: { url, token: proxy.token, home: '' } }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

async function endpointById(id: string | null): Promise<EndpointResult> {
  if (id === null) return endpointOf(null)
  const h = loadHosts().hosts.find((x) => x.id === id)
  return h ? endpointOf(h) : { ok: false, error: 'This host was removed' }
}

export function currentLocalHome(): string | null {
  const h = currentHost()
  if (!h) return serviceHome()
  return spaceHomeOf(h.url)
}

function switchTo(id: string | null): void {
  setCurrent(id)
  pruneUnusedProxies()
  send({ type: 'hosts' })
  send({ type: 'switched', current: currentHost()?.id ?? null })
}

function cameWith(h: HostProfile): void {
  if (agentsOnly(h)) send({ type: 'hosts' })
  else switchTo(h.id)
}

function state(): HostsState {
  const file = loadHosts()
  const current = file.current
  const first = firstSpaceHome()
  const given = mySpaceName()
  const spaceHosts = file.hosts.filter((h) => spaceHomeOf(h.url) !== null)
  const mine: HostView = {
    id: null,
    name: given ?? (spaceHosts.length ? 'My space' : deviceName()),
    named: given !== null,
    kind: 'mac',
    detail: [short(first), `port ${portOf(first) ?? 6767}`].join(' · '),
    current: current === null,
    running: true,
  }
  const spaceViews: HostView[] = spaceHosts.map((h) => ({
    id: h.id,
    name: hostLabel(h),
    kind: 'space',
    detail: detailOf(h),
    current: h.id === current,
    running: running(spaceHomeOf(h.url)!),
    home: spaceHomeOf(h.url)!,
  }))
  const view = (h: HostProfile): HostView => ({
    id: h.id,
    name: hostLabel(h),
    kind: hostKind(h) as 'paired' | 'address',
    detail: detailOf(h),
    current: h.id === current,
  })
  const others = file.hosts.filter((h) => spaceHomeOf(h.url) === null)
  const h = file.hosts.find((x) => x.id === current) ?? null
  const remote = h && spaceHomeOf(h.url) === null
  const proxy = h ? proxies.get(h.url) : undefined
  return {
    spaces: [mine, ...spaceViews],
    hosts: others.filter((x) => !agentsOnly(x)).map(view),
    lenders: others.filter(agentsOnly).map((x) => ({ ...view(x), trusted: x.trusted === true })),
    current,
    via: !h || !remote ? 'local' : (proxy?.status.via ?? null),
    error: remote ? (proxy?.status.error ?? null) : null,
    computer: deviceName(),
    localService: localService(),
  }
}

function devices(): DevicesState {
  if (!bridge) return { bridge: false, connections: [], paired: [] }
  return {
    bridge: true,
    connections: bridge.connections().map((c) => ({
      conn: c.conn,
      device: c.device,
      deviceId: c.deviceId,
      space: spaceName(c.space),
      relayed: c.relayed,
      p2p: c.p2p,
    })),
    paired: bridge
      .devices()
      .map((d) => ({ id: d.id, name: d.name, space: spaceName(d.space), folder: d.folder, use: d.use })),
  }
}

function notifySystem(title: string, body: string): void {
  if (isolated || !Notification.isSupported()) return
  const n = new Notification({ title, body })
  n.on('click', () => showMainWindow())
  n.show()
}

function onBridgeEvent(e: BridgeEvent): void {
  switch (e.type) {
    case 'pairRequest':
      pending = {
        id: e.id,
        device: e.device === 'Unknown device' ? 'Unknown device' : e.device,
        code: e.code,
        use: e.use,
      }
      send({ type: 'pairRequest', request: pending })
      notifySystem(
        'Pairing request',
        e.use === 'agents'
          ? `“${e.device}” asks to use the agents on this Mac`
          : `“${e.device}” asks to connect to this Mac`,
      )
      break
    case 'pairEnded':
      if (pending?.id === e.id) pending = null
      send({ type: 'pairEnded', id: e.id })
      break
    case 'connected': {
      connNames.set(e.conn, e.device)
      const already = bridge?.connections().filter((c) => c.device === e.device).length ?? 0
      const recent = Date.now() - (left.get(e.device) ?? 0) < QUIET_MS
      send({ type: 'devices' })
      if (already <= 1 && !recent) {
        send({ type: 'deviceConnected', device: e.device })
        notifySystem('Device connected', `“${e.device}” connected to this Mac`)
      }
      break
    }
    case 'disconnected':
      if (connNames.has(e.conn)) left.set(connNames.get(e.conn)!, Date.now())
      connNames.delete(e.conn)
      send({ type: 'devices' })
      break
    default:
      send({ type: 'devices' })
  }
}

async function pairing(spaceId: string | null, use: PairUse = 'all') {
  if (!bridge) return { link: null, qrSvg: null, lanAddr: null, relay: null }
  const computer = await resolveDeviceName()
  const space = spaceId ? spaces().find((s) => s.id === spaceId) : undefined
  const home = space ? spaceHomeOf(space.url) : null
  const name = space ? `${computer} · ${hostLabel(space)}` : null
  const link = use === 'agents' ? await bridge.agentsLink(home, name) : await bridge.pairingLink(home, name)
  const qrSvg =
    link && use === 'all'
      ? await QRCode.toString(link, {
          type: 'svg',
          margin: 1,
          errorCorrectionLevel: 'M',
          color: { dark: '#1f1e1d', light: '#ffffff' },
        })
      : null
  return { link, qrSvg, lanAddr: (await bridge.addrs())?.split(',')[0] ?? null, relay: relayEndpoint() }
}

async function nearby(): Promise<NearbyComputer[]> {
  if (isolated) return []
  const own = bridge ? b64(bridge.publicKey) : null
  const hosts = loadHosts().hosts
  const found = await browse(2000)
  return found
    .filter((f) => f.key !== own)
    .map((f) => {
      const paired = hosts.filter((h) => {
        const lan = /lanKey=([^&#]+)/.exec(h.url)?.[1]
        return lan ? decodeURIComponent(lan) === f.key : false
      })
      return {
        ...f,
        hostId: paired.find((h) => !agentsOnly(h))?.id ?? null,
        lenderId: paired.find(agentsOnly)?.id ?? null,
      }
    })
}

async function pairNearby(c: NearbyComputer, use: PairUse): Promise<void> {
  if (use === 'agents' && c.lenderId) return
  if (use === 'all' && c.hostId) {
    switchTo(c.hostId)
    return
  }
  pairingNearby?.abort()
  const abort = new AbortController()
  pairingNearby = abort
  const progress: PairingProgress = { name: c.name, code: null, error: null, done: false }
  const say = () => send({ type: 'pairing', progress: { ...progress } })
  say()
  try {
    const link = await requestPair(
      c.addr,
      unb64(c.key),
      await resolveDeviceName(),
      (code) => {
        progress.code = code
        say()
      },
      abort.signal,
      use,
    )
    const added = addHost(c.name, link, '', true)
    progress.done = true
    say()
    cameWith(added)
  } catch (error) {
    if (abort.signal.aborted) return
    const f = error instanceof PairError ? error.failure : { kind: 'failed' as const, error: (error as Error).message }
    progress.error =
      f.kind === 'refused'
        ? 'The computer did not allow it'
        : f.kind === 'busy'
          ? 'The computer is answering another device; try again shortly'
          : `Cannot pair: ${f.error}`
    say()
  } finally {
    if (pairingNearby === abort) pairingNearby = null
  }
}

export function startHosts(): void {
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) =>
    ipcMain.handle(channel, (_event, ...args) => fn(...(args as A)))

  handle('hosts:state', state)
  handle('hosts:endpoint', endpointById)
  handle('hosts:switch', (id: string | null) => switchTo(id))
  handle('hosts:add', (name: string, url: string, password: string, byHand?: boolean) => {
    const saved = loadHosts().hosts.find((h) => h.url === String(url ?? '').trim())
    cameWith(saved ?? addHost(String(name ?? ''), String(url ?? ''), String(password ?? ''), byHand === true))
  })
  handle('hosts:rename', (id: string, name: string) => {
    renameHost(id, name)
    send({ type: 'hosts' })
  })
  handle('hosts:trust', (id: string, trusted: boolean) => {
    trustHost(String(id), trusted === true)
    send({ type: 'hosts' })
  })
  handle('hosts:remove', (id: string) => {
    const wasCurrent = currentHost()?.id === id
    const gone = removeHost(id)
    const home = gone ? spaceHomeOf(gone.url) : null
    if (gone) {
      forgetComputer(gone.id)
      stopProxy(gone.url)
    }
    if (home) {
      void daemon('stop', home).catch(() => {})
      bridge?.removeSpace(home)
    }
    if (wasCurrent) switchTo(null)
    else send({ type: 'hosts' })
  })
  handle('hosts:renameMySpace', (name: string) => {
    setMySpaceName(name)
    send({ type: 'hosts' })
  })
  handle('hosts:createSpace', async (name: string) => {
    try {
      const home = await makeSpaceHome(name)
      await daemon('start', home)
      addHost(name, `space:${home}`, '')
      void bridge?.syncPushes()
      switchTo(currentHost()?.id ?? null)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    }
  })
  handle('hosts:devices', devices)
  handle('hosts:pairing', (space: string | null, use?: PairUse) => pairing(space, use === 'agents' ? 'agents' : 'all'))
  handle('hosts:answerPairing', (id: number, allow: boolean, spaceId: string | null) => {
    if (pending?.id === id) pending = null
    send({ type: 'pairEnded', id })
    if (!bridge) return
    if (!allow) return bridge.answerPairing(id, null)
    const space = spaceId ? spaces().find((s) => s.id === spaceId) : undefined
    bridge.answerPairing(id, {
      relay: bridge.relayOffer(),
      space: space ? spaceHomeOf(space.url) : null,
      name: space ? `${deviceName()} · ${hostLabel(space)}` : null,
    })
  })
  handle('hosts:pendingPairRequest', () => pending)
  handle('hosts:disconnect', (conn: number) => bridge?.disconnect(conn))
  handle('hosts:revoke', (id: string) => bridge?.revoke(id))
  handle('hosts:revokeAll', () => bridge?.revokeAll())
  handle('hosts:renameDevice', (id: string, name: string) => bridge?.renameDevice(id, String(name ?? '')))
  handle('hosts:setFolder', (id: string, folder: string | null) => bridge?.setFolder(id, folder))
  handle('hosts:relay', () => relayEndpoint() ?? '')
  handle('hosts:setRelay', (value: string) => {
    setRelayEndpoint(String(value ?? ''))
    bridge?.relayChanged()
  })
  handle('hosts:connectPrefer', () => connectPrefer())
  handle('hosts:setConnectPrefer', (value: string) => setConnectPrefer(value === 'relay' ? 'relay' : 'p2p'))
  handle('hosts:localService', () => localService())
  handle('hosts:setLocalService', (on: boolean) => setLocalService(on === true))
  handle('hosts:nearby', nearby)
  handle(
    'hosts:pairNearby',
    (c: NearbyComputer, use?: PairUse) => void pairNearby(c, use === 'agents' ? 'agents' : 'all'),
  )
  handle('hosts:cancelPairNearby', () => pairingNearby?.abort())

  app.on('before-quit', () => {
    void bridge?.stop()
    stopBrowsing()
    for (const p of proxies.values()) p.stop()
    dialer?.stop()
  })
  powerMonitor.on('resume', () => {
    resetBrowsing()
    dialer?.networkChanged()
    for (const p of proxies.values()) p.resetLanCheck()
  })
  const beforeName = deviceName()
  void resolveDeviceName().then((resolved) => {
    if (resolved !== beforeName) send({ type: 'hosts' })
  })
  if (localService()) startBridge()
  startBorrow({
    endpoint: endpointById,
    nameOf: (id) => {
      const h = loadHosts().hosts.find((x) => x.id === id)
      return h ? hostLabel(h) : null
    },
    trusted: isTrusted,
    computers: () =>
      loadHosts()
        .hosts.filter(agentsOnly)
        .map((h) => ({ id: h.id, name: hostLabel(h), trusted: h.trusted === true })),
    homes: () =>
      localService()
        ? [serviceHome(), ...spaces().flatMap((s) => spaceHomeOf(s.url) ?? [])].filter(
            (home, i) => i === 0 || running(home),
          )
        : [],
    local: endpointIn,
  })
}

export const localService = (): boolean => readPrefs().localService !== false

function setLocalService(on: boolean): void {
  writePrefs({ localService: on })
  const h = currentHost()
  const onThisMac = !h || spaceHomeOf(h.url) !== null
  if (on) {
    if (!bridge) startBridge()
    if (onThisMac) switchTo(null)
    else send({ type: 'hosts' })
    return
  }
  void bridge?.stop()
  bridge = null
  if (onThisMac) {
    const other = loadHosts().hosts.find((x) => spaceHomeOf(x.url) === null && !agentsOnly(x))
    if (other) switchTo(other.id)
    else send({ type: 'switched', current: h?.id ?? null })
  }
}

function startBridge(): void {
  bridge = new Bridge({
    host: process.env.ARIES_BRIDGE_HOST || (isolated ? '127.0.0.1' : '0.0.0.0'),
    bonjour: !isolated,
    p2pProgram: isolated ? null : p2pProgram(),
  })
  bridge.on('event', onBridgeEvent)
  bridge.start().catch((error: Error) => {
    console.warn(`the LAN bridge could not start: ${error.message}`)
    bridge = null
  })
  for (const s of spaces()) {
    const home = spaceHomeOf(s.url)
    if (home)
      void daemon('start', home)
        .then(() => bridge?.syncPushes())
        .catch(() => {})
  }
}
