// Reaching the computer in use from the phone: its LAN bridge when it is
// on this network, else its place at the relay (`@sophon/bridge/host`),
// or an address with its password; then the service's hello, as a phone
// says it.

import NetInfo from '@react-native-community/netinfo'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import * as SecureStore from 'expo-secure-store'
import { connectHost, type HostEnv } from '@sophon/bridge/host'
import type { WebSocketLike } from '@sophon/bridge/socket'
import type { Opener } from '@sophon/core/client'
import { uuid } from '@sophon/core/session'
import type { Host } from './hosts'
import { find } from './nearby'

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

export const env: HostEnv = {
  webSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
  deviceName,
  reachable,
  find,
}

const CLIENT_ID = 'sophon.clientId'
let clientId: string | null = null

/** This install's id, as the service knows it across reconnects. */
async function ownClientId(): Promise<string> {
  if (clientId) return clientId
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
  timeline_replacement_invalidation: true,
  all_providers: true,
  background_agents: true,
}

/** Opens a session with `host`: the LAN first unless on cellular, then the relay. */
export function opener(host: Host): Opener {
  return async () => {
    const net = await NetInfo.fetch().catch(() => null)
    const upstream = await connectHost(env, host.url, { skipLan: net?.type === 'cellular' })
    const hello: Record<string, unknown> = {
      type: 'hello',
      clientId: await ownClientId(),
      clientType: 'mobile',
      protocolVersion: 1,
      appVersion: `sophon/${Constants.expoConfig?.version ?? '0'}`,
      capabilities: CAPABILITIES,
    }
    if (host.password) hello.auth = { kind: 'password', password: host.password }
    return { link: upstream, hello, url: host.url, via: upstream.via }
  }
}
