// The app's side of push notifications (`docs/push.md`,
// `crates/aries-push`): who wants
// them is kept in `push.json` in the data folder as phones register over
// the bridge, and each space's share of it is written into that space's
// service home (`push.json` there), whose service sends them whether the
// app is open or not.

import { join } from 'node:path'
import { b64, unb64 } from '@aries/bridge/channel'
import { dataPath, isObject, readJson, removeFile, sameJson, simpleUuid, str, writePrivate } from './files'

export interface Events {
  finished: boolean
  permission: boolean
  attention: boolean
  usage: boolean
  /** A subtask's finished turn: only when the device asks for it. */
  workers: boolean
}

/** What a device wants to hear of; one that names none (an older app) hears of all but a subtask's finished turn. */
export function eventsFrom(v: unknown): Events {
  const on = (k: string) => {
    const x = isObject(v) ? v[k] : undefined
    return typeof x === 'boolean' ? x : true
  }
  return {
    finished: on('finished'),
    permission: on('permission'),
    attention: on('attention'),
    usage: on('usage'),
    workers: isObject(v) && v.workers === true,
  }
}

/** A phone's Live Activity tokens (hex): what starts one by push, and the one of this computer showing now. */
export interface ActivityTokens {
  start: string
  live: string
}

const hexToken = (v: unknown): string => (typeof v === 'string' && /^[0-9a-fA-F]{1,400}$/.test(v) ? v : '')

/** What a device said of its Live Activity; empty when it said nothing (an older app). */
export function activityFrom(v: unknown): ActivityTokens {
  const o = isObject(v) ? v : {}
  return { start: hexToken(o.start), live: hexToken(o.live) }
}

/** A device that wants notifications: its APNs token and how it reads. */
export interface Wants {
  token: string
  env: string
  /** The app's bundle id (its APNs topic); empty: an older app's, the gateway's own. */
  app: string
  lang: string
  /** Its Home Screen icon (`@aries/core/appIcons`' id): its Live Activity is drawn in its colours; empty: an older app's. */
  icon: string
  hide: boolean
  /** The pairing token it authenticated with: kept while that token is good. */
  pairing: string
  /** The space it reaches (its service's home); `null`: the first. */
  space: string | null
  events: Events
  activity: ActivityTokens
}

function wantsFrom(d: unknown): Wants {
  const o = isObject(d) ? d : {}
  const s = (k: string) => str(o[k]) ?? ''
  return {
    token: s('token'),
    env: s('env'),
    app: s('app'),
    lang: s('lang'),
    icon: s('icon'),
    hide: typeof o.hide === 'boolean' ? o.hide : false,
    pairing: s('pairing'),
    space: str(o.space) ?? null,
    events: eventsFrom(o.events),
    activity: activityFrom(o.activity),
  }
}

const wantsJson = (w: Wants) => ({
  token: w.token,
  env: w.env,
  app: w.app,
  lang: w.lang,
  icon: w.icon,
  hide: w.hide,
  pairing: w.pairing,
  space: w.space,
  events: {
    finished: w.events.finished,
    permission: w.events.permission,
    attention: w.events.attention,
    usage: w.events.usage,
    workers: w.events.workers,
  },
  activity: { start: w.activity.start, live: w.activity.live },
})

/** FNV-1a, 64 bits: a short, steady name for a path. */
function fnv(text: string): bigint {
  let h = 0xcbf29ce484222325n
  for (const b of Buffer.from(text, 'utf8')) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return h
}

/**
 * The app's record (`push.json` in the data folder): this computer's id at
 * the gateway, the gateways' keys as first seen, and the devices that want
 * notifications by the id each made for itself (in the order they came).
 */
export class PushRecord {
  id = ''
  gateways: [string, string][] = []
  devices: [string, Wants][] = []

  static fromJson(v: unknown): PushRecord {
    const r = new PushRecord()
    if (!isObject(v)) return r
    r.id = str(v.id) ?? ''
    if (isObject(v.gateways)) {
      for (const [host, key] of Object.entries(v.gateways)) {
        if (typeof key === 'string' && unb64(key).length === 32) r.gateways.push([host, key])
      }
    }
    if (isObject(v.devices)) {
      for (const [id, d] of Object.entries(v.devices)) {
        const w = wantsFrom(d)
        if (w.token) r.devices.push([id, w])
      }
    }
    return r
  }

  toJson(): unknown {
    return {
      id: this.id,
      gateways: Object.fromEntries(this.gateways),
      devices: Object.fromEntries(this.devices.map(([id, w]) => [id, wantsJson(w)])),
    }
  }

  /** The record at `path`, with an id made now when it has none. */
  static load(path: string = recordPath()): PushRecord {
    const r = PushRecord.fromJson(readJson(path))
    if (!r.id) {
      r.id = simpleUuid()
      r.save(path)
    }
    return r
  }

  save(path: string = recordPath()): void {
    writePrivate(path, this.toJson())
  }

  /**
   * What `device` said it wants: an empty token takes it off the list.
   * Another id with the same APNs token is the same install under an id it
   * made again (its Keychain lost): it goes, or the phone hears everything
   * twice and its Live Activity is started each second. Whether anything changed.
   */
  register(device: string, wants: Wants): boolean {
    const before = JSON.stringify(this.devices)
    this.devices = this.devices.filter(([id, w]) => id !== device && (!wants.token || w.token !== wants.token))
    if (wants.token) this.devices.push([device, wants])
    return before !== JSON.stringify(this.devices)
  }

  /** `device` forgot this computer: off the list, when it registered with `pairing`. */
  forget(device: string, pairing: string): boolean {
    const before = this.devices.length
    this.devices = this.devices.filter(([id, w]) => !(id === device && w.pairing === pairing))
    return before !== this.devices.length
  }

  /** Only the devices whose pairing token is one of `good` stay. */
  keepOnly(good: string[]): boolean {
    const before = this.devices.length
    this.devices = this.devices.filter(([, w]) => good.includes(w.pairing))
    return before !== this.devices.length
  }

  wanting(space: string | null): Wants[] {
    return this.devices.filter(([, w]) => w.space === space).map(([, w]) => w)
  }

  /** The spaces some device wants notifications from (`null`: the first). */
  spaces(): (string | null)[] {
    const out: (string | null)[] = []
    for (const [, w] of this.devices) if (!out.includes(w.space)) out.push(w.space)
    return out
  }

  /** The id at the gateway of the service of `space`: the computer's own for the first. */
  spaceId(space: string | null): string {
    return space === null ? this.id : `${this.id}-${fnv(space).toString(16).padStart(16, '0')}`
  }
}

export const recordPath = (): string => dataPath('push.json')

/** Changes the record and keeps it; whether `change` said anything changed. */
export function updateRecord(change: (r: PushRecord) => boolean): boolean {
  const r = PushRecord.load()
  const changed = change(r)
  if (changed) r.save()
  return changed
}

/** What the app tells a space's service: `push.json` in its home. */
export interface ServiceFile {
  id: string
  /** `host:port` of the relay whose server is the gateway; empty: none. */
  gateway: string
  tls: boolean
  devices: Wants[]
  /** The bridge's secret key: what an action sealed to the computer opens with. */
  secret: Uint8Array | null
  /** The pairing tokens good now. */
  tokens: string[]
}

const serviceFileJson = (f: ServiceFile) => ({
  id: f.id,
  gateway: f.gateway,
  tls: f.tls,
  devices: f.devices.map(wantsJson),
  secret: f.secret ? b64(f.secret) : null,
  tokens: f.tokens,
})

/** Writes it when it says something new, or takes it away when nobody is left. */
export function storeServiceFile(home: string, file: ServiceFile): boolean {
  const path = join(home, 'push.json')
  if (file.devices.length === 0) return removeFile(path)
  const json = serviceFileJson(file)
  if (sameJson(readJson(path), json)) return false
  writePrivate(path, json)
  return true
}

/** The devices a service saw forget this computer: (device, pairing token). */
export function forgotten(home: string): [string, string][] {
  const v = readJson(join(home, 'push-forgotten.json'))
  if (!Array.isArray(v)) return []
  return v.flatMap((e) =>
    isObject(e) && typeof e.device === 'string' && typeof e.pairing === 'string'
      ? [[e.device, e.pairing] as [string, string]]
      : [],
  )
}

export const clearForgotten = (home: string): void => void removeFile(join(home, 'push-forgotten.json'))

/** The gateway of a relay, unless it is Paseo's (which has none). */
export function gatewayUrl(endpoint: string, tls: boolean, query: string): string | null {
  const e = endpoint.trim()
  if (!e || e.startsWith('relay.paseo.sh')) return null
  return `${tls ? 'wss' : 'ws'}://${e}/push?${query}`
}

export { open, seal } from '@aries/bridge/seal'

/**
 * Writes each space's share of the record for its service. First, the
 * devices a service saw forget this computer come off the record; they
 * are returned with their pairing tokens, for the bridge to revoke.
 * `homeOf(null)` is the first space's home; `written` carries the homes
 * written last time between calls (one left with nobody is cleared).
 */
export function syncServices(
  secret: Uint8Array | null,
  tokens: string[],
  gateway: { endpoint: string; tls: boolean } | null,
  homeOf: (space: string | null) => string,
  written: Set<string>,
): [string, string][] {
  const gone: [string, string][] = []
  const homes = new Set(written)
  homes.add(homeOf(null))
  const r = PushRecord.load()
  for (const space of r.spaces()) homes.add(homeOf(space))
  for (const home of homes) {
    const list = forgotten(home)
    if (list.length === 0) continue
    for (const [device, pairing] of list) {
      r.forget(device, pairing)
      gone.push([device, pairing])
    }
    clearForgotten(home)
  }
  if (gone.length) r.save()
  const first = homeOf(null)
  written.clear()
  for (const home of homes) {
    const space = home === first ? null : (r.spaces().find((s) => s !== null && homeOf(s) === home) ?? null)
    const file: ServiceFile = {
      id: r.spaceId(home === first ? null : space),
      gateway: gateway?.endpoint ?? '',
      tls: gateway?.tls ?? false,
      devices: home === first || space !== null ? r.wanting(home === first ? null : space) : [],
      secret,
      tokens,
    }
    if (file.devices.length) written.add(home)
    storeServiceFile(home, file)
  }
  return gone
}
