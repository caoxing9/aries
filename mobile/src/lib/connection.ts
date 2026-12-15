// Reaching the computer in use from the phone: its LAN bridge when it is
// on this network, else the bridge peer to peer (modules/aries-p2p), else
// its place at the relay (`@aries/bridge/host`), or an address with its
// password; then the service's hello, as a phone says it.

import NetInfo from '@react-native-community/netinfo'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import * as SecureStore from 'expo-secure-store'
import { connectHost, type HostEnv } from '@aries/bridge/host'
import { withP2p, withRelay } from '@aries/bridge/links'
import type { WebSocketLike } from '@aries/bridge/socket'
import type { Opener } from '@aries/core/client'
import { uuid } from '@aries/core/session'
import { p2p } from '../../modules/aries-p2p'
import { settings } from '@/features/settings/store'
import { type Host, learnHostP2p, useHosts } from './hosts'
import { find } from './nearby'
import { movedEarlier } from './earlier'

/** This device's name, as the computer lists it. */
export const deviceName = (): string => Device.deviceName ?? Device.modelName ?? 'Phone'

/** Whether a WebSocket to `addr` opens within `ms`: the bridge answers there. */
function reachable(addr: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const ws = new WebSocket(`ws://${addr}/ws`)
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), ms)
    ws.onopen = () => finish(true)
    ws.onerror = () => finish(false)
    ws.onclose = () => finish(false)
  })
}

/** When peer to peer last failed for each computer: the relay first for a while after. */
const p2pFailed = new Map<string, number>()
const P2P_REST_MS = 600_000
const resting = (id: string): boolean => Date.now() - (p2pFailed.get(id) ?? -Infinity) < P2P_REST_MS

/**
 * Another network, or the app back from the background: peer to peer is
 * worth trying again, its endpoint made anew on fresh sockets (sessions over
 * the old one end, and are made again).
 */
export function p2pAgain(): void {
  p2pFailed.clear()
  p2p?.networkChanged()
}

export const env: HostEnv = {
  webSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
  deviceName,
  reachable,
  find,
  ...(p2p
    ? {
        p2p: async (id: string, relay: string | null, ms: number) => `127.0.0.1:${await p2p!.forward(id, relay, ms)}`,
        p2pResting: resting,
        p2pWarm: (relay: string | null) => p2p!.warm(relay),
        // From the first failure: one while resting does not lengthen the rest.
        p2pFailed: (id: string) => {
          if (!resting(id)) p2pFailed.set(id, Date.now())
        },
      }
    : {}),
}

const CLIENT_ID = 'aries.clientId'
let clientId: string | null = null

/** This install's id, as the service knows it across reconnects. */
async function ownClientId(): Promise<string> {
  if (clientId) return clientId
  await movedEarlier()
  clientId = (await SecureStore.getItemAsync(CLIENT_ID).catch(() => null)) ?? `cid_${uuid().replaceAll('-', '')}`
  void SecureStore.setItemAsync(CLIENT_ID, clientId)
  return clientId
}

/** What this client says it understands (the service sends accordingly). */
const CAPABILITIES = {
  project_updates: true,
  provider_subagents: true,
  projected_subagent_timeline: true,
  hello_rejection: true,
  owned_subscriptions: true,
  explicit_event_subscriptions: true,
  selective_agent_timeline: true,
  compaction_status: true,
  timeline_replacement_invalidation: true,
  all_providers: true,
  background_agents: true,
}

/** Opens a session with `host`: the LAN first unless on cellular, then peer to peer, then the relay. */
export function opener(host: Host): Opener {
  return async () => {
    const net = await NetInfo.fetch().catch(() => null)
    // As saved now: what its bridge said of peer to peer since.
    const now = useHosts.getState().hosts.find((h) => h.id === host.id) ?? host
    const paired = (now.p2p && withP2p(now.url, now.p2p.id, now.p2p.relay)) || now.url
    const url = (now.relayOffer !== undefined && withRelay(paired, now.relayOffer)) || paired
    const upstream = await connectHost(env, url, {
      skipLan: net?.type === 'cellular',
      prefer: settings().connectPrefer,
      onP2p: (id, relay, offer) => learnHostP2p(host.id, id, relay, offer),
    })
    const hello: Record<string, unknown> = {
      type: 'hello',
      clientId: await ownClientId(),
      clientType: 'mobile',
      protocolVersion: 1,
      appVersion: `aries/${Constants.expoConfig?.version ?? '0'}`,
      capabilities: CAPABILITIES,
    }
    if (host.password) hello.auth = { kind: 'password', password: host.password }
    return { link: upstream, hello, url: host.url, via: upstream.via }
  }
}
