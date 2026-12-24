// The sessions with the computers paired: the one in use, its lists read
// with `useApp`, and, while the lists show every computer's conversations,
// one with each of the others (`useSessions`), kept as the one in use
// changes. The conversation on screen and whether the app is in front tell
// them what to keep fresh.

import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { create } from 'zustand'
import { useStore } from 'zustand'
import { ServiceClient } from '@aries/core/client'
import { createSession, emptySession, type Session, type SessionState } from '@aries/core/session'
import { readCache, writeCache } from './cache'
import { opener, p2pAgain } from './connection'
import { allShown, type Host, learnHostDictates, learnHostName, useHosts } from './hosts'
import { bindSession } from '@/features/chat/store'
import { setGithubTransport } from '@/features/github/api'
import { clearOrchestrationSelectorCaches } from '@/features/orchestration/helpers'
import { noteConn, noteLatency, resetLink, setOnline } from './link'
import { notify } from './notice'

interface Active {
  session: Session | null
  /** The conversation on screen. */
  onScreen: string | null
  /** Whether the app is currently in the foreground (used to pause background spinner animations). */
  foreground: boolean
}

export const useActive = create<Active>(() => ({
  session: null,
  onScreen: null,
  foreground: AppState.currentState === 'active',
}))

/** True while the app is foregrounded; shared single AppState subscription for animations. */
export const useAppActive = (): boolean => useActive((a) => a.foreground)

let foreground = AppState.currentState === 'active'

/** The sessions there are now, by their computer's id. */
export const useSessions = create<{ sessions: Record<string, Session> }>(() => ({ sessions: {} }))

/** The session with computer `hostId`, in use or not. */
export const sessionOf = (hostId: string): Session | null => useSessions.getState().sessions[hostId] ?? null

interface Kept {
  url: string
  password?: string
  session: Session
  flushCache: () => void
}
const pool = new Map<string, Kept>()

/** The conversations opened lately, newest first: their last pages are kept offline. */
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
  // Pings every 10 s; 25 s of silence is a dead link (a relay that lost it, sleep).
  const client = new ServiceClient(opener(host), {
    pingMs: 10_000,
    deadMs: 25_000,
    maxRetryMs: 30_000,
    // As T3 Code and Lody do: a lost connection is retried, and reads as
    // reconnecting, for as long as it takes; only a refusal is a failure.
    graceMs: Infinity,
    // A session that lasted 30 s starts the backoff over when lost; one that
    // drops sooner (a flapping network) backs off.
    stableMs: 30_000,
    // What is asked while reconnecting (a network switch) waits for it.
    waitOpenMs: 10_000,
  })
  // What was seen last time, shown until the computer answers.
  const s: Session = createSession(
    client,
    {
      // Of a computer beside the one in use, only what was asked of it and refused is said, not that it is away.
      notify: (message, tone) => {
        if (useActive.getState().session === s || client.state.status === 'open') notify(message, tone)
      },
      watching: (agentId) => foreground && useActive.getState().onScreen === agentId,
    },
    readCache(host.id),
  )
  // Persist cache only when cacheable slices actually change, debounced well
  // after streaming/scrolling settles (8 s) and flushed immediately on background.
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  const flushCache = () => {
    // Commit any coalesced streaming chunk before taking the cache snapshot so
    // switching hosts or backgrounding never truncates the latest received delta.
    s.flushStream()
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!dirty) return
    dirty = false
    writeCache(host.id, s.store.getState(), recent)
  }
  s.store.subscribe((state, prev) => {
    if (!cacheableChanged(state, prev)) return
    dirty = true
    if (timer) clearTimeout(timer)
    timer = setTimeout(flushCache, 8000)
  })
  s.store.subscribe((state, before) => {
    if (state.conn.status !== 'open' || before.conn.status === 'open') return
    learnHostName(host.id, state.conn.hostname)
    // Whether it dictates (the composers' microphone): an Aries older
    // than dictation refuses the question. One not answered says nothing.
    client.request('speech/status').then(
      () => learnHostDictates(host.id, true),
      () => client.state.status === 'open' && learnHostDictates(host.id, false),
    )
  })
  return { url: host.url, password: host.password, session: s, flushCache }
}

useActive.subscribe((a, before) => {
  if (!a.onScreen || a.onScreen === before.onScreen) return
  const at = recent.indexOf(a.onScreen)
  if (at >= 0) recent.splice(at, 1)
  recent.unshift(a.onScreen)
})

/** Starts the session with the host in use, and a new one whenever it changes. */
export function startApp(): void {
  // GitHub with the computer's `gh`, through its bridge (`aries_github_request`), answered by key.
  setGithubTransport(async (op, key) => {
    const s = useActive.getState().session
    if (!s) throw new Error('Not connected')
    const reply = await s.client.ask(
      { type: 'aries_github_request', key, request: op },
      'aries_github',
      (r) => r.key === key,
      150_000,
    )
    if (reply.ok !== true) throw new Error(typeof reply.error === 'string' ? reply.error : 'GitHub did not answer')
    return (reply.data ?? {}) as Record<string, unknown>
  })
  let unlisten: (() => void)[] = []
  /** `session` in use from now on: what the screens read, its link shown, the chat's store bound to it. */
  const use = (session: Session | null) => {
    for (const off of unlisten) off()
    clearOrchestrationSelectorCaches()
    useActive.setState({ session })
    resetLink()
    unlisten = session ? [session.client.onState(noteConn), session.client.onLatency(noteLatency)] : []
    // One that was already there has its round trip known.
    if (session?.client.latency !== undefined) noteLatency(session.client.latency)
    bindSession(session)
  }
  /** The sessions there should be, as the computers and what the lists show now ask. */
  const settle = () => {
    const state = useHosts.getState()
    const { hosts, current } = state
    const wanted = current === null ? [] : hosts.filter((h) => h.id === current || allShown(state))
    let changed = false
    for (const [id, kept] of pool) {
      const host = wanted.find((h) => h.id === id)
      if (host && host.url === kept.url && host.password === kept.password) continue
      kept.flushCache()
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
    // The one in use first; one started already is left as it is.
    session?.start()
    for (const kept of pool.values()) kept.session.start()
  }
  settle()
  useHosts.subscribe((s, before) => {
    if (s.hosts !== before.hosts || s.current !== before.current || s.all !== before.all) settle()
  })
  // Back in front, or on another network: the connection checks itself; going to background flushes cache.
  // Only when it really went to the background (not the Control Center or
  // a notification pulled down): iOS may then have suspended it and taken
  // its sockets back, so peer to peer starts afresh, on new ones.
  const checkAll = () => {
    for (const kept of pool.values()) kept.session.client.check()
  }
  let wentBackground = false
  AppState.addEventListener('change', (state) => {
    const was = foreground
    foreground = state === 'active'
    if (state === 'background') wentBackground = true
    if (foreground !== was) useActive.setState({ foreground })
    if (!foreground && was) {
      for (const kept of pool.values()) kept.flushCache()
    } else if (foreground && !was) {
      if (wentBackground) p2pAgain()
      wentBackground = false
      checkAll()
    }
  })
  // Another network, or the network back: at once, not after the backoff.
  let lastType: string | undefined
  let lastOnline: boolean | undefined
  NetInfo.addEventListener((net) => {
    const online = net.isConnected !== false
    setOnline(online)
    const changed = lastType !== undefined && (net.type !== lastType || (online && lastOnline === false))
    if (changed) {
      p2pAgain()
      checkAll()
    }
    lastType = net.type
    lastOnline = online
  })
}

const EMPTY: SessionState = emptySession()
const emptyStore = {
  getState: () => EMPTY,
  getInitialState: () => EMPTY,
  subscribe: () => () => {},
  setState: () => {},
}

/** Reads the session's state; an empty one while no host is in use. */
export function useApp<T>(selector: (s: SessionState) => T): T {
  const session = useActive((a) => a.session)
  return useStore((session?.store ?? emptyStore) as Session['store'], selector)
}

/** The session in use (for its actions). */
export const session = (): Session | null => useActive.getState().session
