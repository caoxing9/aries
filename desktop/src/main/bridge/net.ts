import { execFileSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { connect } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'

const VIRTUAL = ['utun', 'tun', 'tap', 'bridge', 'vmnet', 'docker', 'llw', 'awdl', 'gif', 'stf']

const isPrivate = (ip: string): boolean => {
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export async function lanIp(): Promise<string | null> {
  let best: { rank: number; ip: string } | null = null
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family !== 'IPv4' || iface.internal || !isPrivate(iface.address)) continue
      if (VIRTUAL.some((p) => name.startsWith(p))) continue
      const rank = name.startsWith('en') ? 0 : 1
      if (!best || rank < best.rank) best = { rank, ip: iface.address }
    }
  }
  if (best) return best.ip
  return new Promise((resolve) => {
    const socket = createSocket('udp4')
    socket.on('error', () => resolve(null))
    socket.connect(80, '8.8.8.8', () => {
      const ip = socket.address().address
      socket.close()
      resolve(ip && ip !== '0.0.0.0' && !ip.startsWith('127.') ? ip : null)
    })
  })
}

export function tailscaleIp(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family !== 'IPv4') continue
      const [a, b] = iface.address.split('.').map(Number)
      if (a === 100 && b >= 64 && b <= 127) return iface.address
    }
  }
  return null
}

let name: string | undefined

export function deviceName(): string {
  if (name === undefined) {
    name = ''
    if (process.platform === 'darwin') {
      try {
        name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim()
      } catch {}
      name ||= 'Mac'
    } else {
      name = hostname() || 'Aries'
    }
  }
  return name
}

export function reachable(addr: string, ms: number): Promise<boolean> {
  const at = addr.lastIndexOf(':')
  const host = addr.slice(0, at)
  const port = Number(addr.slice(at + 1))
  if (!host || !Number.isInteger(port)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const done = (ok: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), ms)
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}
