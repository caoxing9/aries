import { existsSync, readdirSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { dataPath, firstSpaceHome, isObject, readJson, simpleUuid, str, writePrivate } from './files'
import { parsePairingLink } from '@aries/bridge/links'

export interface HostProfile {
  id: string
  name: string
  url: string
  password: string | null
  trusted?: boolean
}

interface HostsFile {
  current: string | null
  hosts: HostProfile[]
}

const hostsPath = (): string => dataPath('hosts.json')

let cachedHosts: { path: string; mtimeMs: number; size: number; file: HostsFile } | null = null

const cloneHosts = (file: HostsFile): HostsFile => ({
  current: file.current,
  hosts: file.hosts.map((h) => ({ ...h })),
})

function normalizeHosts(file: HostsFile): HostsFile {
  const current = file.current && file.hosts.some((h) => h.id === file.current && !agentsOnly(h)) ? file.current : null
  return { current, hosts: file.hosts.map((h) => ({ ...h })) }
}

export function loadHosts(): HostsFile {
  const path = hostsPath()
  let stat: { mtimeMs: number; size: number } | null = null
  try {
    const s = statSync(path)
    stat = { mtimeMs: s.mtimeMs, size: s.size }
  } catch {
    if (cachedHosts?.path === path) cachedHosts = null
    return { current: null, hosts: [] }
  }
  if (
    cachedHosts &&
    cachedHosts.path === path &&
    cachedHosts.mtimeMs === stat.mtimeMs &&
    cachedHosts.size === stat.size
  ) {
    return cloneHosts(cachedHosts.file)
  }
  const v = readJson(path)
  if (!isObject(v)) {
    const empty: HostsFile = { current: null, hosts: [] }
    cachedHosts = { path, mtimeMs: stat.mtimeMs, size: stat.size, file: empty }
    return cloneHosts(empty)
  }
  const hosts = (Array.isArray(v.hosts) ? v.hosts : []).flatMap((x): HostProfile[] => {
    if (!isObject(x)) return []
    const id = str(x.id)
    const url = str(x.url)
    if (id === undefined || url === undefined) return []
    const trusted = x.trusted === true ? { trusted: true } : {}
    return [{ id, name: str(x.name) ?? '', url, password: str(x.password) ?? null, ...trusted }]
  })
  const current = str(v.current) ?? null
  const file = normalizeHosts({ current, hosts })
  cachedHosts = { path, mtimeMs: stat.mtimeMs, size: stat.size, file }
  return cloneHosts(file)
}

export function saveHosts(file: HostsFile): void {
  const path = hostsPath()
  const normalized = normalizeHosts(file)
  writePrivate(path, {
    current: normalized.current,
    hosts: normalized.hosts.map((h) => ({
      id: h.id,
      name: h.name,
      url: h.url,
      password: h.password,
      ...(h.trusted ? { trusted: true } : {}),
    })),
  })
  try {
    const s = statSync(path)
    cachedHosts = { path, mtimeMs: s.mtimeMs, size: s.size, file: normalized }
  } catch {
    cachedHosts = null
  }
}

export function resetHostsCache(): void {
  cachedHosts = null
}

export const spaceHomeOf = (url: string): string | null =>
  url.startsWith('space:') ? url.slice('space:'.length) : null

const isAddress = (text: string): boolean => {
  const t = text.trim()
  return t.includes('://') || t.includes('#offer=') || t.includes('token=')
}

export function hostLabel(h: HostProfile): string {
  if (h.name.trim() && !isAddress(h.name)) return h.name.trim()
  const url = h.url.trim()
  if (url.startsWith('aries://pair?')) {
    const lan = url
      .slice('aries://pair?'.length)
      .split('&')
      .find((kv) => kv.startsWith('lan='))
      ?.slice(4)
    const host = lan ? lan.split(',')[0].replace(/:\d+$/, '') : ''
    return host || 'Remote host'
  }
  if (url.includes('#offer=')) return 'Remote host'
  const rest = url.includes('://') ? url.slice(url.indexOf('://') + 3) : url
  const host = rest.split(/[/?#]/)[0].replace(/:\d+$/, '')
  return host || 'Remote host'
}

export function hostKind(h: HostProfile): 'space' | 'paired' | 'address' {
  if (spaceHomeOf(h.url) !== null) return 'space'
  return parsePairingLink(h.url) ? 'paired' : 'address'
}

export const agentsOnly = (h: HostProfile): boolean => parsePairingLink(h.url)?.use === 'agents'

export function addHost(name: string, url: string, password: string, byHand = false): HostProfile {
  const file = loadHosts()
  const named = parsePairingLink(url)?.name
  const profile: HostProfile = {
    id: `host_${simpleUuid()}`,
    name: (named ?? name).trim(),
    url: url.trim(),
    password: password ? password : null,
  }
  if (byHand && agentsOnly(profile)) profile.trusted = true
  file.hosts.push(profile)
  if (!agentsOnly(profile)) file.current = profile.id
  saveHosts(file)
  return profile
}

export function renameHost(id: string, name: string): void {
  const file = loadHosts()
  const h = file.hosts.find((x) => x.id === id)
  if (h && name.trim()) {
    h.name = name.trim()
    saveHosts(file)
  }
}

export function trustHost(id: string, trusted: boolean): void {
  const file = loadHosts()
  const h = file.hosts.find((x) => x.id === id && agentsOnly(x))
  if (!h) return
  h.trusted = trusted
  saveHosts(file)
}

export const isTrusted = (id: string): boolean =>
  loadHosts().hosts.some((h) => h.id === id && agentsOnly(h) && h.trusted)

export function removeHost(id: string): HostProfile | null {
  const file = loadHosts()
  const gone = file.hosts.find((h) => h.id === id) ?? null
  file.hosts = file.hosts.filter((h) => h.id !== id)
  if (file.current === id) file.current = null
  saveHosts(file)
  return gone
}

export function setCurrent(id: string | null): void {
  const file = loadHosts()
  file.current = id && file.hosts.some((h) => h.id === id && !agentsOnly(h)) ? id : null
  saveHosts(file)
}

export function currentHost(): HostProfile | null {
  const file = loadHosts()
  return file.hosts.find((h) => h.id === file.current) ?? null
}

export const spaces = (): HostProfile[] => loadHosts().hosts.filter((h) => spaceHomeOf(h.url) !== null)

export function portOf(home: string): number | null {
  const v = readJson(join(home, 'config.json'))
  const listen = isObject(v) && isObject(v.daemon) ? str(v.daemon.listen) : undefined
  const port = listen ? Number(listen.split(':').pop()) : Number.NaN
  return Number.isInteger(port) ? port : null
}

export function running(home: string): boolean {
  const v = readJson(join(home, 'aries.pid'))
  const pid = isObject(v) && typeof v.pid === 'number' ? v.pid : 0
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function slug(name: string): string {
  const s = [...name]
    .map((c) => (/[A-Za-z0-9]/.test(c) ? c.toLowerCase() : '-'))
    .join('')
    .split('-')
    .filter(Boolean)
    .join('-')
  return s || `space-${simpleUuid().slice(0, 8)}`
}

const spacesRoot = (): string => dataPath('spaces')

const portFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })

async function freePort(): Promise<number | null> {
  let taken: number[] = []
  try {
    taken = readdirSync(spacesRoot()).flatMap((d) => portOf(join(spacesRoot(), d)) ?? [])
  } catch {}
  for (let p = 6768; p < 6868; p++) if (!taken.includes(p) && (await portFree(p))) return p
  return null
}

export async function makeSpaceHome(name: string): Promise<string> {
  let home = join(spacesRoot(), slug(name))
  while (existsSync(home)) home = join(spacesRoot(), `${slug(name)}-${simpleUuid().slice(0, 4)}`)
  const port = await freePort()
  if (port === null) throw new Error('No free port for another space')
  const main = readJson(join(firstSpaceHome(), 'config.json'))
  const config: Record<string, unknown> = isObject(main) ? main : {}
  if (!isObject(config.daemon)) config.daemon = {}
  ;(config.daemon as Record<string, unknown>).listen = `127.0.0.1:${port}`
  writePrivate(join(home, 'config.json'), JSON.stringify(config, null, 2))
  return home
}

export function mySpaceName(): string | null {
  const v = readJson(dataPath('settings.json'))
  const name = isObject(v) ? str(v.mySpaceName) : undefined
  return name?.trim() ? name : null
}

export function setMySpaceName(name: string): void {
  const v = readJson(dataPath('settings.json'))
  const settings: Record<string, unknown> = isObject(v) ? v : {}
  settings.mySpaceName = name.trim() ? name.trim() : null
  writePrivate(dataPath('settings.json'), settings)
}
