import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { Bonjour, type Browser, type Service } from 'bonjour-service'

export const SERVICE_TYPE = 'aries'

const IDLE_STOP_MS = 10 * 60_000
const UPDATE_MIN_GAP_MS = 5000
export const ENTRY_TTL_MS = 45_000

export function instanceName(name: string): string {
  let out = ''
  for (const c of name) {
    if (Buffer.byteLength(out + c, 'utf8') > 63) break
    out += c
  }
  return out
}

let advertised: { stop: () => void } | null = null

export function advertise(name: string, port: number, publicKeyB64: string): void {
  stopAdvertising()
  const instance = instanceName(name)
  if (process.platform === 'darwin' && existsSync('/usr/bin/dns-sd')) {
    const child: ChildProcess = spawn(
      '/usr/bin/dns-sd',
      ['-R', instance, '_aries._tcp', 'local', String(port), 'v=1', `pk=${publicKeyB64}`],
      {
        stdio: 'ignore',
      },
    )
    child.on('error', () => {})
    advertised = { stop: () => child.kill() }
    return
  }
  const bonjour = new Bonjour()
  bonjour.publish({ name: instance, type: SERVICE_TYPE, port, txt: { v: '1', pk: publicKeyB64 } })
  advertised = { stop: () => bonjour.unpublishAll(() => bonjour.destroy()) }
}

export function stopAdvertising(): void {
  advertised?.stop()
  advertised = null
}

export interface Found {
  name: string
  key: string
  addr: string
}

const weak = (a: string) => a.startsWith('127.') || a.startsWith('169.254.')

function foundOf(service: Service): Found | null {
  const key = (service.txt as Record<string, unknown> | undefined)?.pk
  const v4 = (service.addresses ?? []).filter((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a))
  const ip = v4.find((a) => !weak(a)) ?? v4[0] ?? service.referer?.address
  if (typeof key !== 'string' || !ip) return null
  return { name: service.name, key, addr: `${ip}:${service.port}` }
}

interface DiscoveredEntry {
  found: Found
  seenAt: number
}

let sharedBonjour: Bonjour | null = null
let sharedBrowser: Browser | null = null
let browserStartedAt = 0
let lastUpdateAt = 0
let idleTimer: ReturnType<typeof setTimeout> | null = null
const discovered = new Map<string, DiscoveredEntry>()
const waiters = new Set<(f: Found) => void>()

function scheduleIdleStop(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (waiters.size === 0) stopBrowsing()
  }, IDLE_STOP_MS)
  idleTimer.unref?.()
}

function pruneDiscovered(now: number): boolean {
  let expired = false
  if (sharedBrowser) {
    try {
      sharedBrowser.expire()
    } catch {}
  }
  for (const [key, entry] of discovered) {
    if (now - entry.seenAt >= ENTRY_TTL_MS) {
      discovered.delete(key)
      expired = true
    }
  }
  return expired
}

function ensureBrowser(): Browser | null {
  if (sharedBrowser) return sharedBrowser
  try {
    sharedBonjour = new Bonjour()
    const browser = sharedBonjour.find({ type: SERVICE_TYPE, protocol: 'tcp' })
    const onService = (service: Service) => {
      const f = foundOf(service)
      if (!f) return
      const now = Date.now()
      const existing = discovered.get(f.key)
      if (!existing || !weak(f.addr) || weak(existing.found.addr)) {
        discovered.set(f.key, { found: f, seenAt: now })
      }
      const current = discovered.get(f.key)!.found
      for (const notify of waiters) notify(current)
    }
    browser.on('up', onService)
    browser.on('srv-update', onService)
    browser.on('txt-update', onService)
    browser.on('down', (service: Service) => {
      const f = foundOf(service)
      if (!f) return
      const existing = discovered.get(f.key)
      if (existing && existing.found.addr === f.addr) discovered.delete(f.key)
    })
    const now = Date.now()
    sharedBrowser = browser
    browserStartedAt = now
    lastUpdateAt = now
    return browser
  } catch {
    closeBrowser()
    return null
  }
}

function closeBrowser(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  try {
    sharedBrowser?.stop()
  } catch {}
  try {
    sharedBonjour?.destroy()
  } catch {}
  sharedBrowser = null
  sharedBonjour = null
  discovered.clear()
  browserStartedAt = 0
  lastUpdateAt = 0
}

export function stopBrowsing(): void {
  closeBrowser()
}

export function resetBrowsing(): void {
  closeBrowser()
  if (waiters.size > 0) ensureBrowser()
}

export function browse(ms: number, stopWhen?: (found: Found) => boolean): Promise<Found[]> {
  return new Promise((resolve) => {
    const now = Date.now()
    const expired = pruneDiscovered(now)
    const list: Found[] = []
    const merge = (f: Found) => {
      const same = list.find((x) => x.key === f.key)
      if (!same) list.push({ ...f })
      else if (weak(same.addr) && !weak(f.addr)) same.addr = f.addr
    }
    if (stopWhen) {
      for (const { found } of discovered.values()) {
        merge(found)
        if (stopWhen(found) && !weak(found.addr)) {
          scheduleIdleStop()
          resolve(list)
          return
        }
      }
    }
    if (sharedBrowser && (expired || now - browserStartedAt >= ENTRY_TTL_MS)) {
      closeBrowser()
    }
    const hadBrowser = sharedBrowser !== null
    const browser = ensureBrowser()
    if (!browser) {
      resolve([])
      return
    }
    scheduleIdleStop()
    list.length = 0
    for (const { found } of discovered.values()) {
      merge(found)
      if (stopWhen?.(found) && !weak(found.addr)) {
        resolve(list)
        return
      }
    }
    if (hadBrowser && now - lastUpdateAt >= UPDATE_MIN_GAP_MS) {
      lastUpdateAt = now
      try {
        browser.update()
      } catch {}
    }
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      waiters.delete(onFound)
      resolve(list)
    }
    const onFound = (f: Found) => {
      merge(f)
      if (stopWhen?.(f) && !weak(f.addr)) finish()
    }
    waiters.add(onFound)
    const timer = setTimeout(finish, ms)
  })
}

export async function find(key: string, ms: number): Promise<string | null> {
  const list = await browse(ms, (f) => f.key === key)
  return list.find((f) => f.key === key)?.addr ?? null
}
