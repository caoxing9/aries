import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { Bonjour, type Service } from 'bonjour-service'

export const SERVICE_TYPE = 'aries'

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

export function browse(ms: number, stopWhen?: (found: Found) => boolean): Promise<Found[]> {
  return new Promise((resolve) => {
    let bonjour: Bonjour
    try {
      bonjour = new Bonjour()
    } catch {
      resolve([])
      return
    }
    const list: Found[] = []
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try {
        browser.stop()
        bonjour.destroy()
      } catch {}
      resolve(list)
    }
    const browser = bonjour.find({ type: SERVICE_TYPE, protocol: 'tcp' }, (service) => {
      const f = foundOf(service)
      if (!f) return
      const same = list.find((x) => x.key === f.key)
      if (!same) list.push(f)
      else if (weak(same.addr) && !weak(f.addr)) same.addr = f.addr
      if (stopWhen?.(f) && !weak(f.addr)) finish()
    })
    const timer = setTimeout(finish, ms)
  })
}

export async function find(key: string, ms: number): Promise<string | null> {
  const list = await browse(ms, (f) => f.key === key)
  return list.find((f) => f.key === key)?.addr ?? null
}
