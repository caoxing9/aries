// The session with the computer in use: made when the host changes, its
// lists read with `useApp`. The conversation on screen and whether the app
// is in front tell it what to keep fresh.

import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { create } from 'zustand'
import { useStore } from 'zustand'
import { ServiceClient } from '@aries/core/client'
import { createSession, emptySession, type Session, type SessionState } from '@aries/core/session'
import { readCache, writeCache } from './cache'
import { opener, p2pAgain } from './connection'
import { type Host, learnHostName, useHosts } from './hosts'
import { bindSession } from '@/features/chat/store'
import { setGithubTransport } from '@/features/github/api'
import { noteConn, noteLatency, resetLink, setOnline } from './link'
import { notify } from './notice'

interface Active {
  session: Session | null
  /** The conversation on screen. */
  onScreen: string | null
}

export const useActive = create<Active>(() => ({ session: null, onScreen: null }))

let foreground = AppState.currentState === 'active'

/** The conversations opened lately, newest first: their last pages are kept offline. */
const recent: string[] = []

function sessionFor(host: Host): Session {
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
  const s = createSession(
    client,
    { notify, watching: (agentId) => foreground && useActive.getState().onScreen === agentId },
    readCache(host.id),
  )
  // Kept as it changes, a few seconds after it settles.
  let timer: ReturnType<typeof setTimeout> | undefined
  s.store.subscribe(() => {
    clearTimeout(timer)
    timer = setTimeout(() => writeCache(host.id, s.store.getState(), recent), 3000)
  })
  return s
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
  const use = (id: string | null) => {
    useActive.getState().session?.stop()
    const host = useHosts.getState().hosts.find((h) => h.id === id)
    const session = host ? sessionFor(host) : null
    useActive.setState({ session })
    resetLink()
    session?.client.onState(noteConn)
    session?.client.onLatency(noteLatency)
    bindSession(session)
    session?.store.subscribe((state, before) => {
      if (host && state.conn.status === 'open' && before.conn.status !== 'open') {
        learnHostName(host.id, state.conn.hostname)
      }
    })
    session?.start()
  }
  use(useHosts.getState().current)
  useHosts.subscribe((s, before) => {
    if (
      s.current !== before.current ||
      s.hosts.find((h) => h.id === s.current)?.url !== before.hosts.find((h) => h.id === before.current)?.url
    )
      use(s.current)
  })
  // Back in front, or on another network: the connection checks itself.
  AppState.addEventListener('change', (state) => {
    const was = foreground
    foreground = state === 'active'
    if (foreground && !was) {
      p2pAgain()
      useActive.getState().session?.client.check()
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
      useActive.getState().session?.client.check()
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
