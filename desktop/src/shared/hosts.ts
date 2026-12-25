import type { EndpointResult } from './bridge'

export interface HostView {
  id: string | null
  name: string
  kind: 'mac' | 'space' | 'paired' | 'address'
  detail: string
  current: boolean
  running?: boolean
  home?: string
  named?: boolean
  trusted?: boolean
}

export interface HostsState {
  spaces: HostView[]
  hosts: HostView[]
  lenders: HostView[]
  current: string | null
  via: 'local' | 'lan' | 'p2p' | 'relay' | 'direct' | null
  error: string | null
  computer: string
  localService: boolean
}

export interface ConnectionView {
  conn: number
  device: string
  deviceId: string | null
  space: string | null
  relayed: boolean
  p2p: boolean
}

export interface DeviceView {
  id: string
  name: string
  space: string | null
  folder: string | null
  use: PairUse
}

export type PairUse = 'all' | 'agents'

export interface DevicesState {
  bridge: boolean
  connections: ConnectionView[]
  paired: DeviceView[]
}

export interface PairingView {
  link: string | null
  qrSvg: string | null
  lanAddr: string | null
  relay: string | null
}

export interface PairRequest {
  id: number
  device: string
  code: string
  use: PairUse
}

export interface NearbyComputer {
  name: string
  key: string
  addr: string
  hostId: string | null
  lenderId: string | null
}

export interface PairingProgress {
  name: string
  code: string | null
  error: string | null
  done: boolean
}

export type HostsEvent =
  | { type: 'hosts' }
  | { type: 'devices' }
  | { type: 'switched'; current: string | null }
  | { type: 'pairRequest'; request: PairRequest }
  | { type: 'pairEnded'; id: number }
  | { type: 'deviceConnected'; device: string }
  | { type: 'pairing'; progress: PairingProgress }

export interface HostsBridge {
  state(): Promise<HostsState>
  endpoint(id: string | null): Promise<EndpointResult>
  switchTo(id: string | null): Promise<void>
  add(name: string, url: string, password: string, byHand?: boolean): Promise<void>
  rename(id: string, name: string): Promise<void>
  trust(id: string, trusted: boolean): Promise<void>
  remove(id: string): Promise<void>
  renameMySpace(name: string): Promise<void>
  createSpace(name: string): Promise<{ ok: true } | { ok: false; error: string }>

  devices(): Promise<DevicesState>
  pairing(spaceId: string | null, use?: PairUse): Promise<PairingView>
  answerPairing(id: number, allow: boolean, spaceId: string | null): Promise<void>
  pendingPairRequest(): Promise<PairRequest | null>
  disconnect(conn: number): Promise<void>
  revoke(deviceId: string): Promise<void>
  revokeAll(): Promise<void>
  renameDevice(deviceId: string, name: string): Promise<void>
  setFolder(deviceId: string, folder: string | null): Promise<void>

  relay(): Promise<string>
  setRelay(endpoint: string): Promise<void>
  connectPrefer(): Promise<'p2p' | 'relay'>
  setConnectPrefer(value: 'p2p' | 'relay'): Promise<void>

  nearby(): Promise<NearbyComputer[]>
  pairNearby(computer: NearbyComputer, use?: PairUse): Promise<void>
  cancelPairNearby(): Promise<void>

  localService(): Promise<boolean>
  setLocalService(on: boolean): Promise<void>

  onEvent(listener: (event: HostsEvent) => void): () => void
}
