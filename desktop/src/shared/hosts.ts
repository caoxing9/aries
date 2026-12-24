// What the renderer may ask about phones, other computers and spaces
// (`window.aries.hosts`): pairing a phone with this Mac, the devices that
// reach it through its bridge, the hosts this app connects to, and the
// spaces on this Mac.

import type { EndpointResult } from './bridge'

/** A host this app can connect to: this Mac's first space (`id` null), another space, or another computer. */
export interface HostView {
  id: string | null
  name: string
  kind: 'mac' | 'space' | 'paired' | 'address'
  /** The address without secrets, a space's folder and port. */
  detail: string
  current: boolean
  /** A space's service runs. */
  running?: boolean
  /** A space's service home (its folder), for its monthly cap. */
  home?: string
  /** The first space: its name is one the user gave it, not the default. */
  named?: boolean
  /** One paired for its agents: trusted with all of this computer. */
  trusted?: boolean
}

export interface HostsState {
  /** This Mac's first space, then the other spaces. */
  spaces: HostView[]
  /** Other computers. */
  hosts: HostView[]
  /** The computers paired only for their agents, which work on folders of this one: never in use. */
  lenders: HostView[]
  /** The host in use: `null`, this Mac's first space. */
  current: string | null
  /** How the host in use is reached now. */
  via: 'local' | 'lan' | 'p2p' | 'relay' | 'direct' | null
  /** Why the last attempt to reach it failed. */
  error: string | null
  /** What this computer calls itself. */
  computer: string
  /** Whether this Mac runs agents of its own. */
  localService: boolean
}

export interface ConnectionView {
  conn: number
  device: string
  deviceId: string | null
  /** The space it reaches, by name; `null`: the first. */
  space: string | null
  relayed: boolean
  /** It came peer to peer. */
  p2p: boolean
}

export interface DeviceView {
  id: string
  name: string
  space: string | null
  folder: string | null
  /** `agents`: it uses only the agents here, for folders of its own. */
  use: PairUse
}

/** What a pairing is for: everything on the other computer, or only its agents, for folders here. */
export type PairUse = 'all' | 'agents'

export interface DevicesState {
  /** The bridge listens (else phones pair through nothing). */
  bridge: boolean
  connections: ConnectionView[]
  paired: DeviceView[]
}

export interface PairingView {
  /** `aries://pair?…`: what the QR code carries. */
  link: string | null
  /** The QR code, SVG markup. */
  qrSvg: string | null
  /** Where phones on this network reach the bridge. */
  lanAddr: string | null
  /** The relay phones away from home come through (`host:port`). */
  relay: string | null
}

export interface PairRequest {
  id: number
  device: string
  code: string
  use: PairUse
}

/** A computer running Aries found on this network. */
export interface NearbyComputer {
  name: string
  key: string
  addr: string
  /** The saved host it is, when paired already. */
  hostId: string | null
  /** The one it is for its agents, when paired for them. */
  lenderId: string | null
}

/** Pairing with a computer nearby, as it goes. */
export interface PairingProgress {
  name: string
  code: string | null
  error: string | null
  done: boolean
}

export type HostsEvent =
  | { type: 'hosts' }
  | { type: 'devices' }
  /** The host in use changed: the page starts over on the new one. */
  | { type: 'switched'; current: string | null }
  | { type: 'pairRequest'; request: PairRequest }
  | { type: 'pairEnded'; id: number }
  | { type: 'deviceConnected'; device: string }
  | { type: 'pairing'; progress: PairingProgress }

export interface HostsBridge {
  state(): Promise<HostsState>
  /** Where host `id` is reached (`null`: this Mac's first space), in use or not. */
  endpoint(id: string | null): Promise<EndpointResult>
  /** Connects to host `id` (`null`: this Mac's first space). */
  switchTo(id: string | null): Promise<void>
  /**
   * Saves a host (an address or a pairing link) and connects to it. `byHand`:
   * from the app's own dialog, which trusts one paired for its agents fully.
   */
  add(name: string, url: string, password: string, byHand?: boolean): Promise<void>
  rename(id: string, name: string): Promise<void>
  /** Lets the agents of a computer paired for them run commands here as the user, or no longer. */
  trust(id: string, trusted: boolean): Promise<void>
  remove(id: string): Promise<void>
  renameMySpace(name: string): Promise<void>
  createSpace(name: string): Promise<{ ok: true } | { ok: false; error: string }>

  devices(): Promise<DevicesState>
  /** The pairing link and QR code of space `spaceId` (`null`: the first). */
  pairing(spaceId: string | null, use?: PairUse): Promise<PairingView>
  /** Answers a phone's request to pair: allowed into space `spaceId`, or refused. */
  answerPairing(id: number, allow: boolean, spaceId: string | null): Promise<void>
  pendingPairRequest(): Promise<PairRequest | null>
  disconnect(conn: number): Promise<void>
  revoke(deviceId: string): Promise<void>
  revokeAll(): Promise<void>
  /** Names a paired device on this Mac; it stays connected. */
  renameDevice(deviceId: string, name: string): Promise<void>
  /** Keeps a device to one folder of this Mac (`null`: all of it). */
  setFolder(deviceId: string, folder: string | null): Promise<void>

  /** The relay phones away from home come through (`host:port`; empty: none). */
  relay(): Promise<string>
  setRelay(endpoint: string): Promise<void>
  /** Reaching another computer away from its LAN: peer to peer first, or its relay. */
  connectPrefer(): Promise<'p2p' | 'relay'>
  /** Sets it; a session with another computer starts again at once, that way first. */
  setConnectPrefer(value: 'p2p' | 'relay'): Promise<void>

  nearby(): Promise<NearbyComputer[]>
  pairNearby(computer: NearbyComputer, use?: PairUse): Promise<void>
  cancelPairNearby(): Promise<void>

  /** Whether this Mac runs agents of its own (Settings › Connections). */
  localService(): Promise<boolean>
  /** Off: no service and no bridge on this Mac; the first other computer is connected to. */
  setLocalService(on: boolean): Promise<void>

  onEvent(listener: (event: HostsEvent) => void): () => void
}
