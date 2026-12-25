import Zeroconf, { type Service } from 'react-native-zeroconf'
import { create } from 'zustand'

export interface Found {
  name: string
  key: string
  addr: string
}

const foundOf = (s: Service): Found | null => {
  const key = s.txt?.pk
  const ip = s.ipv4?.[0] ?? s.addresses?.[0]
  if (!key || !ip || !s.port) return null
  return { name: s.name, key, addr: `${ip.includes(':') ? `[${ip}]` : ip}:${s.port}` }
}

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

export const SCAN_TIMEOUT_MS = 30_000

export function startScan(timeoutMs = SCAN_TIMEOUT_MS): () => void {
  const z = instance()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    useNearby.setState({ scanning: false })
    if (activeFinds === 0) {
      try {
        z.stop()
      } catch {}
    }
  }

  useNearby.setState({ found: {}, scanning: true })
  try {
    z.scan({ type: 'aries', protocol: 'tcp', domain: 'local.' })
    if (timeoutMs > 0) timer = setTimeout(stop, timeoutMs)
  } catch {
    useNearby.setState({ scanning: false })
    stopped = true
  }
  return stop
}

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
