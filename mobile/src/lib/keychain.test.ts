import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const saved: Record<string, string> = {}
const written: { key: string; options: unknown }[] = []
let locked = false
let appState = 'active'
const appListeners = new Set<(state: string) => void>()

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return appState
    },
    addEventListener: (_: string, listener: (state: string) => void) => {
      appListeners.add(listener)
      return { remove: () => appListeners.delete(listener) }
    },
  },
}))
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'after-first-unlock',
  getItemAsync: async (key: string) => {
    if (locked) throw new Error("Calling the 'getValueWithKeyAsync' function has failed: errSecInteractionNotAllowed")
    return saved[key] ?? null
  },
  setItemAsync: async (key: string, value: string, options: unknown) => {
    if (locked) throw new Error('errSecInteractionNotAllowed')
    written.push({ key, options })
    saved[key] = value
  },
}))
vi.mock('./earlier', () => ({
  movedEarlier: async () => {},
  earliestHostsFile: () => ({ exists: false }),
}))

const goInFront = () => {
  appState = 'active'
  for (const listener of [...appListeners]) listener('active')
}

const HOSTS = JSON.stringify({ hosts: [{ id: 'mac', name: 'Mac', url: 'aries://pair?x' }], current: 'mac', all: true })

describe('hosts kept in the keychain', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    for (const key of Object.keys(saved)) delete saved[key]
    written.length = 0
    locked = false
    appState = 'active'
    appListeners.clear()
  })
  afterEach(() => vi.useRealTimers())

  it('launched in the background with the phone locked, waits for the app in front instead of reading no computers', async () => {
    saved['aries.hosts'] = HOSTS
    locked = true
    appState = 'background'
    const { loadHosts, useHosts } = await import('./hosts')
    const loading = loadHosts()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(useHosts.getState().ready).toBe(false)
    expect(useHosts.getState().hosts).toEqual([])

    locked = false
    goInFront()
    await loading
    expect(useHosts.getState()).toMatchObject({ ready: true, current: 'mac' })
    expect(useHosts.getState().hosts.map((h) => h.id)).toEqual(['mac'])
  })

  it('keeps them again readable after the first unlock, so a later background launch reads them', async () => {
    saved['aries.hosts'] = HOSTS
    const { loadHosts } = await import('./hosts')
    await loadHosts()
    await vi.advanceTimersByTimeAsync(0)
    expect(written).toContainEqual({ key: 'aries.hosts', options: { keychainAccessible: 'after-first-unlock' } })
  })

  it('a keychain that keeps failing with the app in front gives up after a few tries', async () => {
    saved['aries.hosts'] = HOSTS
    locked = true
    const { loadHosts, useHosts } = await import('./hosts')
    const loading = loadHosts()
    await vi.advanceTimersByTimeAsync(2000)
    await loading
    expect(useHosts.getState()).toMatchObject({ ready: true, hosts: [] })
    expect(written).toEqual([])
  })

  it('no computers paired reads as none at once', async () => {
    const { loadHosts, useHosts } = await import('./hosts')
    await loadHosts()
    expect(useHosts.getState()).toMatchObject({ ready: true, hosts: [], current: null })
    expect(written).toEqual([])
  })
})
