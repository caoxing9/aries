// What the bridge reads of the services on this Mac, as the NSH app reads
// it (`src/daemon/connection.rs`): where a space's service listens and the
// credential it takes from this machine, and the relay the first space is
// set to use (`daemon.relay` in its `config.json`).

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { firstSpaceHome, isObject, readJson } from './files'

export interface LocalEndpoint {
  url: string
  /** Only offered to the address `sophon.pid` names, as the service's CLI does. */
  credential: string | null
}

/** The service of the space in `home` on this machine. */
export function discoverIn(home: string): LocalEndpoint {
  const pid = readJson(join(home, 'sophon.pid'))
  const pidListen = isObject(pid) && typeof pid.listen === 'string' && !pid.listen.startsWith('/') && !pid.listen.startsWith('unix:') ? pid.listen : null
  const config = readJson(join(home, 'config.json'))
  const configured = isObject(config) && isObject(config.daemon) && typeof config.daemon.listen === 'string' ? config.daemon.listen : null
  const listen = pidListen ?? process.env.SOPHON_SERVICE_LISTEN ?? configured ?? '127.0.0.1:0'
  let credential: string | null = null
  if (pidListen === listen) {
    try {
      credential = readFileSync(join(home, 'local-credential'), 'utf8').trim() || null
    } catch {}
  }
  return { url: `ws://${listen}/ws`, credential }
}

function relayConfig(): { endpoint?: unknown; useTls?: unknown } | null {
  const v = readJson(join(firstSpaceHome(), 'config.json'))
  return isObject(v) && isObject(v.daemon) && isObject(v.daemon.relay) ? v.daemon.relay : null
}

/** The relay the first space is set to use (`host:port`); `null`: none. */
export function relayEndpoint(): string | null {
  const e = relayConfig()?.endpoint
  return typeof e === 'string' && e ? e : null
}

/** The relay and whether it is reached over TLS (when it does not say: port 443). */
export function relayTarget(): { endpoint: string; tls: boolean } | null {
  const endpoint = relayEndpoint()
  if (!endpoint) return null
  const tls = relayConfig()?.useTls
  return { endpoint, tls: typeof tls === 'boolean' ? tls : endpoint.endsWith(':443') }
}

/**
 * Sets the relay (`host:port`, TLS when the port is 443; empty: none),
 * keeping the rest of the file, as the NSH app's `set_relay_endpoint`.
 */
export function setRelayEndpoint(input: string): void {
  const path = join(firstSpaceHome(), 'config.json')
  let v: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (isObject(parsed)) v = parsed
  } catch {}
  const endpoint = input.trim().replace(/^https:\/\//, '').replace(/^wss:\/\//, '').replace(/\/+$/, '')
  if (!isObject(v.daemon)) v.daemon = {}
  const daemon = v.daemon as Record<string, unknown>
  if (!isObject(daemon.relay)) daemon.relay = { enabled: true }
  const relay = daemon.relay as Record<string, unknown>
  if (!endpoint) {
    delete relay.endpoint
    delete relay.useTls
  } else {
    const full = endpoint.includes(':') ? endpoint : `${endpoint}:443`
    relay.useTls = full.endsWith(':443')
    relay.endpoint = full
  }
  writeFileSync(path, JSON.stringify(v, null, 2))
}
