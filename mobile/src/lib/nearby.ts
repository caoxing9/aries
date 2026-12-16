// Computers on this network, as Bonjour finds them: their bridges
// advertise `_aries._tcp` with `pk=<the bridge's public key>`. A paired
// computer is found again by that key, whatever its address now; one not
// paired yet can be asked to pair (a code compared on both).

import Zeroconf, { type Service } from 'react-native-zeroconf'
import { create } from 'zustand'

/** A bridge found on the LAN. */
export interface Found {
  /** The computer's name, as it advertises itself. */
  name: string
  /** The bridge's public key, base64. */
  key: string
  /** `ip:port`. */
  addr: string
}

const foundOf = (s: Service): Found | null => {
  const key = s.txt?.pk
  const ip = s.ipv4?.[0] ?? s.addresses?.[0]
  if (!key || !ip || !s.port) return null
  return { name: s.name, key, addr: `${ip.includes(':') ? `[${ip}]` : ip}:${s.port}` }
}

/** What the last scan found, by key. */
export const useNearby = create<{ found: Record<string, Found>; scanning: boolean }>(() => ({
  found: {},
  scanning: false,
}))

let zc: Zeroconf | null = null
let activeFinds = 0

function instance(): Zeroconf {
  if (zc) return zc
  zc = new Zeroconf()
  zc.on('resolved', (s) => {
    const f = foundOf(s)
    if (f) useNearby.setState((st) => ({ found: { ...st.found, [f.key]: f } }))
  })
  zc.on('remove', (name) =>
    useNearby.setState((st) => ({
      found: Object.fromEntries(Object.entries(st.found).filter(([, f]) => f.name !== name)),
    })),
  )
  zc.on('stop', () => useNearby.setState({ scanning: false }))
  zc.on('error', () => useNearby.setState({ scanning: false }))
  return zc
}

/** Looks on this network for the time the screen shows the list. */
export function startScan(): () => void {
  const z = instance()
  useNearby.setState({ found: {}, scanning: true })
  try {
    z.scan({ type: 'aries', protocol: 'tcp', domain: 'local.' })
  } catch {
    useNearby.setState({ scanning: false })
  }
  return () => {
    try {
      z.stop()
    } catch {}
  }
}

/** Where the bridge whose key is `keyB64` answers on this network, if Bonjour finds it within `ms` (for `HostEnv.find`). */
export function find(keyB64: string, ms: number): Promise<string | null> {
  const known = useNearby.getState().found[keyB64]
  if (known) return Promise.resolve(known.addr)
  return new Promise((resolve) => {
    const z = instance()
    let settled = false
    let off = () => {}
    const finish = (addr: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      off()
      activeFinds = Math.max(0, activeFinds - 1)
      if (activeFinds === 0 && !useNearby.getState().scanning) {
        try {
          z.stop()
        } catch {}
      }
      resolve(addr)
    }
    const timer = setTimeout(() => finish(null), ms)
    off = z.subscribe('resolved', (s) => {
      const f = foundOf(s)
      if (f?.key !== keyB64) return
      finish(f.addr)
    })
    activeFinds += 1
    try {
      if (activeFinds === 1 && !useNearby.getState().scanning)
        z.scan({ type: 'aries', protocol: 'tcp', domain: 'local.' })
    } catch {
      finish(null)
    }
  })
}
