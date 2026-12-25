import { statSync } from 'node:fs'
import { join } from 'node:path'
import { b64, unb64 } from '@aries/bridge/channel'
import {
  dataPath,
  isObject,
  readJson,
  readJsonAsync,
  removeFile,
  removeFileAsync,
  sameJson,
  simpleUuid,
  str,
  writePrivate,
  writePrivateAsync,
} from './files'

export interface Events {
  finished: boolean
  permission: boolean
  attention: boolean
  usage: boolean
  workers: boolean
}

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

export interface ActivityTokens {
  start: string
  live: string
}

const hexToken = (v: unknown): string => (typeof v === 'string' && /^[0-9a-fA-F]{1,400}$/.test(v) ? v : '')

export function activityFrom(v: unknown): ActivityTokens {
  const o = isObject(v) ? v : {}
  return { start: hexToken(o.start), live: hexToken(o.live) }
}

export interface Wants {
  token: string
  env: string
  app: string
  lang: string
  icon: string
  hide: boolean
  pairing: string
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

const cloneWants = (w: Wants): Wants => ({
  ...w,
  events: { ...w.events },
  activity: { ...w.activity },
})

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

function fnv(text: string): bigint {
  let h = 0xcbf29ce484222325n
  for (const b of Buffer.from(text, 'utf8')) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return h
}

let cachedRecord: { path: string; mtimeMs: number; size: number; record: PushRecord } | null = null

function cloneRecord(source: PushRecord): PushRecord {
  const copy = new PushRecord()
  copy.id = source.id
  copy.gateways = source.gateways.map(([h, k]) => [h, k])
  copy.devices = source.devices.map(([id, w]) => [id, cloneWants(w)])
  return copy
}

function updateCachedRecord(path: string, record: PushRecord): void {
  try {
    const s = statSync(path)
    cachedRecord = { path, mtimeMs: s.mtimeMs, size: s.size, record: cloneRecord(record) }
  } catch {
    cachedRecord = null
  }
}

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

  static load(path: string = recordPath()): PushRecord {
    try {
      const s = statSync(path)
      if (
        cachedRecord &&
        cachedRecord.path === path &&
        cachedRecord.mtimeMs === s.mtimeMs &&
        cachedRecord.size === s.size
      ) {
        return cloneRecord(cachedRecord.record)
      }
    } catch {
      if (cachedRecord?.path === path) cachedRecord = null
    }
    const r = PushRecord.fromJson(readJson(path))
    if (!r.id) {
      r.id = simpleUuid()
      r.save(path)
    } else {
      updateCachedRecord(path, r)
    }
    return cloneRecord(r)
  }

  save(path: string = recordPath()): void {
    if (writePrivate(path, this.toJson())) updateCachedRecord(path, this)
    else if (cachedRecord?.path === path) cachedRecord = null
  }

  async saveAsync(path: string = recordPath()): Promise<void> {
    if (await writePrivateAsync(path, this.toJson())) updateCachedRecord(path, this)
    else if (cachedRecord?.path === path) cachedRecord = null
  }

  register(device: string, wants: Wants): boolean {
    const before = JSON.stringify(this.devices)
    this.devices = this.devices.filter(([id, w]) => id !== device && (!wants.token || w.token !== wants.token))
    if (wants.token) this.devices.push([device, wants])
    return before !== JSON.stringify(this.devices)
  }

  forget(device: string, pairing: string): boolean {
    const before = this.devices.length
    this.devices = this.devices.filter(([id, w]) => !(id === device && w.pairing === pairing))
    return before !== this.devices.length
  }

  keepOnly(good: string[]): boolean {
    const before = this.devices.length
    this.devices = this.devices.filter(([, w]) => good.includes(w.pairing))
    return before !== this.devices.length
  }

  wanting(space: string | null): Wants[] {
    return this.devices.filter(([, w]) => w.space === space).map(([, w]) => w)
  }

  spaces(): (string | null)[] {
    const out: (string | null)[] = []
    for (const [, w] of this.devices) if (!out.includes(w.space)) out.push(w.space)
    return out
  }

  spaceId(space: string | null): string {
    return space === null ? this.id : `${this.id}-${fnv(space).toString(16).padStart(16, '0')}`
  }
}

export const recordPath = (): string => dataPath('push.json')

export function updateRecord(change: (r: PushRecord) => boolean): boolean {
  const r = PushRecord.load()
  const changed = change(r)
  if (changed) r.save()
  return changed
}

export interface ServiceFile {
  id: string
  gateway: string
  tls: boolean
  devices: Wants[]
  secret: Uint8Array | null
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

export function storeServiceFile(home: string, file: ServiceFile): boolean {
  const path = join(home, 'push.json')
  if (file.devices.length === 0) return removeFile(path)
  const json = serviceFileJson(file)
  if (sameJson(readJson(path), json)) return false
  writePrivate(path, json)
  return true
}

const knownAbsent = new Set<string>()
const lastWrittenServiceJson = new Map<string, string>()
const checkedForgottenOnce = new Set<string>()

async function storeServiceFileAsync(home: string, file: ServiceFile, hadWritten: boolean): Promise<boolean> {
  const path = join(home, 'push.json')
  if (file.devices.length === 0) {
    lastWrittenServiceJson.delete(home)
    if (!hadWritten && knownAbsent.has(home)) return false
    const removed = await removeFileAsync(path)
    knownAbsent.add(home)
    return removed
  }
  knownAbsent.delete(home)
  const json = serviceFileJson(file)
  const serialized = JSON.stringify(json)
  if (lastWrittenServiceJson.get(home) === serialized) return false
  if (sameJson(await readJsonAsync(path), json)) {
    lastWrittenServiceJson.set(home, serialized)
    return false
  }
  const ok = await writePrivateAsync(path, json)
  if (ok) lastWrittenServiceJson.set(home, serialized)
  return ok
}

async function forgottenAsync(home: string): Promise<[string, string][]> {
  const v = await readJsonAsync(join(home, 'push-forgotten.json'))
  if (!Array.isArray(v)) return []
  return v.flatMap((e) =>
    isObject(e) && typeof e.device === 'string' && typeof e.pairing === 'string'
      ? [[e.device, e.pairing] as [string, string]]
      : [],
  )
}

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

export function gatewayUrl(endpoint: string, tls: boolean, query: string): string | null {
  const e = endpoint.trim()
  if (!e || e.startsWith('relay.paseo.sh')) return null
  return `${tls ? 'wss' : 'ws'}://${e}/push?${query}`
}

export { open, seal } from '@aries/bridge/seal'

export async function syncServices(
  secret: Uint8Array | null,
  tokens: string[],
  gateway: { endpoint: string; tls: boolean } | null,
  homeOf: (space: string | null) => string,
  written: Set<string>,
): Promise<[string, string][]> {
  const r = PushRecord.load()
  const first = homeOf(null)
  if (r.devices.length === 0 && written.size === 0 && knownAbsent.has(first) && checkedForgottenOnce.has(first)) {
    return []
  }
  const previouslyWritten = new Set(written)
  const gone: [string, string][] = []
  const homes = new Set(written)
  homes.add(first)
  for (const space of r.spaces()) homes.add(homeOf(space))
  for (const home of homes) {
    checkedForgottenOnce.add(home)
    const list = await forgottenAsync(home)
    if (list.length === 0) continue
    for (const [device, pairing] of list) {
      gone.push([device, pairing])
    }
    await removeFileAsync(join(home, 'push-forgotten.json'))
  }
  if (gone.length) {
    updateRecord((rec) => {
      let changed = false
      for (const [device, pairing] of gone) {
        if (rec.forget(device, pairing)) changed = true
      }
      return changed
    })
  }
  const latest = PushRecord.load()
  for (const space of latest.spaces()) homes.add(homeOf(space))
  written.clear()
  for (const home of homes) {
    const space = home === first ? null : (latest.spaces().find((s) => s !== null && homeOf(s) === home) ?? null)
    const file: ServiceFile = {
      id: latest.spaceId(home === first ? null : space),
      gateway: gateway?.endpoint ?? '',
      tls: gateway?.tls ?? false,
      devices: home === first || space !== null ? latest.wanting(home === first ? null : space) : [],
      secret,
      tokens,
    }
    if (file.devices.length) written.add(home)
    await storeServiceFileAsync(home, file, previouslyWritten.has(home))
  }
  return gone
}

export function resetPushCache(): void {
  cachedRecord = null
  knownAbsent.clear()
  lastWrittenServiceJson.clear()
  checkedForgottenOnce.clear()
}
