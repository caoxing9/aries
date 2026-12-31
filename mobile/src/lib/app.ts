import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { create } from 'zustand'
import { useStore } from 'zustand'
import { ServiceClient } from '@aries/core/client'
import { createServiceGithubTransport } from '@aries/core/githubStore'
import { createSession, emptySession, type Session, type SessionState } from '@aries/core/session'
import { type HydrateTouched, mergeHydratedCache, readCache, writeCache } from './cache'
import { opener, p2pAgain } from './connection'
import { allShown, type Host, learnHostDictates, learnHostName, useHosts } from './hosts'
import { bindSession } from '@/features/chat/store'
import { bindChangesSession } from '@/features/changes/store'
import { clearGitHubCache, setGithubTransport } from '@/features/github/store'
import { clearOrchestrationSelectorCaches } from '@aries/core/orchestrationSelectors'
import { noteConn, noteLatency, resetLink, setOnline } from './link'
import { notify } from './notice'

interface Active {
  session: Session | null
  onScreen: string | null
  foreground: boolean
}

export const useActive = create<Active>(() => ({
  session: null,
  onScreen: null,
  foreground: AppState.currentState === 'active',
}))

export const useAppActive = (): boolean => useActive((a) => a.foreground)

let foreground = AppState.currentState === 'active'

export const useSessions = create<{ sessions: Record<string, Session> }>(() => ({ sessions: {} }))

export const sessionOf = (hostId: string): Session | null => useSessions.getState().sessions[hostId] ?? null

interface Kept {
  url: string
  password?: string
  session: Session
  flushCache: (immediate?: boolean) => void
  cancelHydrate: () => void
  hydrated: Promise<void>
}
const pool = new Map<string, Kept>()

const recent: string[] = []

function cacheableChanged(a: SessionState, b: SessionState): boolean {
  return (
    a.projects !== b.projects ||
    a.workspaces !== b.workspaces ||
    a.agents !== b.agents ||
    a.boards !== b.boards ||
    a.providers !== b.providers ||
    a.labelColors !== b.labelColors ||
    a.timelines !== b.timelines
  )
}

function sessionFor(host: Host): Kept {
  const client = new ServiceClient(opener(host), {
    pingMs: 10_000,
    deadMs: 25_000,
    maxRetryMs: 30_000,
    graceMs: Infinity,
    stableMs: 30_000,
    waitOpenMs: 10_000,
  })
  const s: Session = createSession(client, {
    notify: (message, tone) => {
      if (useActive.getState().session === s || client.state.status === 'open') notify(message, tone)
    },
    watching: (agentId) => foreground && useActive.getState().onScreen === agentId,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let hydrating = false
  let cancelled = false
  let everLoaded = false
  const touched: HydrateTouched = {
    projects: false,
    workspaces: false,
    agents: false,
    boards: false,
    providers: false,
    labelColors: false,
  }
  const touchedTimelines = new Set<string>()
  const flushCache = (immediate = false) => {
    s.flushStream()
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!dirty) return
    dirty = false
    writeCache(host.id, s.store.getState(), recent, { immediate })
  }
  s.store.subscribe((state, prev) => {
    if (hydrating) return
    if (state.loaded) everLoaded = true
    if (state.projects !== prev.projects) touched.projects = true
    if (state.workspaces !== prev.workspaces) touched.workspaces = true
    if (state.agents !== prev.agents) touched.agents = true
    if (state.boards !== prev.boards) touched.boards = true
    if (state.providers !== prev.providers) touched.providers = true
    if (state.labelColors !== prev.labelColors) touched.labelColors = true
    if (state.timelines !== prev.timelines) {
      for (const id of Object.keys(state.timelines)) {
        if (state.timelines[id] !== prev.timelines[id]) touchedTimelines.add(id)
      }
      for (const id of Object.keys(prev.timelines)) {
        if (!(id in state.timelines)) touchedTimelines.add(id)
      }
    }
    if (!cacheableChanged(state, prev)) return
    dirty = true
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => flushCache(false), 8000)
  })
  const hydrated = readCache(host.id)
    .then((cached) => {
      if (!cached || cancelled || everLoaded) return
      hydrating = true
      try {
        s.store.setState((cur) => {
          if (everLoaded) return cur
          const patch = mergeHydratedCache(cur, cached, touched, touchedTimelines)
          return patch ? { ...cur, ...patch } : cur
        })
      } finally {
        hydrating = false
      }
    })
    .catch(() => {})
  s.store.subscribe((state, before) => {
    if (state.conn.status !== 'open' || before.conn.status === 'open') return
    learnHostName(host.id, state.conn.hostname)
    client.request('speech/status').then(
      () => learnHostDictates(host.id, true),
      () => client.state.status === 'open' && learnHostDictates(host.id, false),
    )
  })
  return {
    url: host.url,
    password: host.password,
    session: s,
    flushCache,
    cancelHydrate: () => {
      cancelled = true
    },
    hydrated,
  }
}

useActive.subscribe((a, before) => {
  if (!a.onScreen || a.onScreen === before.onScreen) return
  const at = recent.indexOf(a.onScreen)
  if (at >= 0) recent.splice(at, 1)
  recent.unshift(a.onScreen)
})

export function startApp(): Promise<void> {
  setGithubTransport(createServiceGithubTransport(() => useActive.getState().session?.client ?? null))
  let unlisten: (() => void)[] = []
  const use = (session: Session | null) => {
    for (const off of unlisten) off()
    clearOrchestrationSelectorCaches()
    clearGitHubCache()
    bindChangesSession(session)
    useActive.setState({ session })
    resetLink()
    unlisten = session ? [session.client.onState(noteConn), session.client.onLatency(noteLatency)] : []
    if (session?.client.latency !== undefined) noteLatency(session.client.latency)
    bindSession(session)
  }
  const settle = () => {
    const state = useHosts.getState()
    const { hosts, current } = state
    const wanted = current === null ? [] : hosts.filter((h) => h.id === current || allShown(state))
    let changed = false
    for (const [id, kept] of pool) {
      const host = wanted.find((h) => h.id === id)
      if (host && host.url === kept.url && host.password === kept.password) continue
      kept.cancelHydrate()
      kept.flushCache(true)
      kept.session.stop()
      pool.delete(id)
      changed = true
    }
    for (const host of wanted) {
      if (pool.has(host.id)) continue
      pool.set(host.id, sessionFor(host))
      changed = true
    }
    if (changed)
      useSessions.setState({ sessions: Object.fromEntries([...pool].map(([id, kept]) => [id, kept.session])) })
    const session = (current !== null && pool.get(current)?.session) || null
    if (session !== useActive.getState().session) use(session)
    session?.start()
    for (const kept of pool.values()) kept.session.start()
  }
  settle()
  const initialHydrate = Promise.all([...pool.values()].map((kept) => kept.hydrated)).then(() => undefined)
  useHosts.subscribe((s, before) => {
    if (s.hosts !== before.hosts || s.current !== before.current || s.all !== before.all) settle()
  })
  const checkAll = () => {
    for (const kept of pool.values()) kept.session.client.check()
  }
  const pathChanged = () => {
    p2pAgain()
    for (const kept of pool.values()) kept.session.client.pathChanged()
  }
  let wentBackground = AppState.currentState === 'background'
  AppState.addEventListener('change', (state) => {
    const was = foreground
    foreground = state === 'active'
    if (state === 'background') wentBackground = true
    if (foreground !== was) useActive.setState({ foreground })
    if (!foreground && was) {
      for (const kept of pool.values()) kept.flushCache(true)
    } else if (foreground && !was) {
      if (wentBackground) pathChanged()
      else checkAll()
      wentBackground = false
    }
  })
  let lastType: string | undefined
  let lastOnline: boolean | undefined
  NetInfo.addEventListener((net) => {
    const online = net.isConnected !== false
    setOnline(online)
    if (net.type === 'unknown') return
    const changed = lastType !== undefined && (net.type !== lastType || (online && lastOnline === false))
    if (changed) pathChanged()
    lastType = net.type
    lastOnline = online
  })
  return initialHydrate
}

const EMPTY: SessionState = emptySession()
const emptyStore = {
  getState: () => EMPTY,
  getInitialState: () => EMPTY,
  subscribe: () => () => {},
  setState: () => {},
}

export function useApp<T>(selector: (s: SessionState) => T): T {
  const session = useActive((a) => a.session)
  return useStore((session?.store ?? emptyStore) as Session['store'], selector)
}

export function useAppOf<T>(hostId: string | undefined, selector: (s: SessionState) => T): T {
  const current = useActive((a) => a.session)
  const named = useSessions((s) => (hostId === undefined ? undefined : s.sessions[hostId]))
  const session = hostId === undefined ? current : named
  return useStore((session?.store ?? emptyStore) as Session['store'], selector)
}

export const session = (): Session | null => useActive.getState().session
