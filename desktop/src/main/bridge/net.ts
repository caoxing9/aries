// This Mac on the network: its LAN and Tailscale addresses, what it calls
// itself, and whether an address answers (`src/daemon/bridge.rs`,
// `src/lan.rs`).

import { execFileSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { connect } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'

const VIRTUAL = ['utun', 'tun', 'tap', 'bridge', 'vmnet', 'docker', 'llw', 'awdl', 'gif', 'stf']

const isPrivate = (ip: string): boolean => {
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/**
 * This Mac's address on the LAN: a private IPv4 address of a physical
 * interface (Wi-Fi / Ethernet first). The default route is not used first:
 * with a VPN or a proxy's TUN mode it points at a virtual interface phones
 * on the Wi-Fi cannot reach.
 */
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
  // The default route's interface (a UDP "connect" sends nothing).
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

/** This Mac's Tailscale address (100.64.0.0/10), when Tailscale runs. */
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

/** What this computer calls itself: its ComputerName on a Mac. */
export function deviceName(): string {
  if (name === undefined) {
    name = ''
    if (process.platform === 'darwin') {
      try {
        name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim()
      } catch {}
      name ||= 'Mac'
    } else {
      name = hostname() || 'Sophon'
    }
  }
  return name
}

/** Whether `addr` (`host:port`) takes a TCP connection within `ms`. */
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
