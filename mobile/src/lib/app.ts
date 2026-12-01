// The session with the computer in use: made when the host changes, its
// lists read with `useApp`. The conversation on screen and whether the app
// is in front tell it what to keep fresh.

import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { create } from 'zustand'
import { useStore } from 'zustand'
import { ServiceClient } from '@sophon/core/client'
import { createSession, emptySession, type Session, type SessionState } from '@sophon/core/session'
import { opener } from './connection'
import { type Host, learnHostName, useHosts } from './hosts'
import { notify } from './notice'

interface Active {
  session: Session | null
  /** The conversation on screen. */
  onScreen: string | null
}

export const useActive = create<Active>(() => ({ session: null, onScreen: null }))

let foreground = AppState.currentState === 'active'

function sessionFor(host: Host): Session {
  // Pings every 10 s; 25 s of silence is a dead link (a relay that lost it, sleep).
  const client = new ServiceClient(opener(host), { pingMs: 10_000, deadMs: 25_000, maxRetryMs: 30_000 })
  return createSession(client, {
    notify,
    watching: (agentId) => foreground && useActive.getState().onScreen === agentId,
  })
}

/** Starts the session with the host in use, and a new one whenever it changes. */
export function startApp(): void {
  const use = (id: string | null) => {
    useActive.getState().session?.stop()
    const host = useHosts.getState().hosts.find((h) => h.id === id)
    const session = host ? sessionFor(host) : null
    useActive.setState({ session })
    session?.store.subscribe((state, before) => {
      if (host && state.conn.status === 'open' && before.conn.status !== 'open') learnHostName(host.id, state.conn.hostname)
    })
    session?.start()
  }
  use(useHosts.getState().current)
  useHosts.subscribe((s, before) => {
    if (s.current !== before.current || s.hosts.find((h) => h.id === s.current)?.url !== before.hosts.find((h) => h.id === before.current)?.url) use(s.current)
  })
  // Back in front, or on another network: the connection checks itself.
  AppState.addEventListener('change', (state) => {
    const was = foreground
    foreground = state === 'active'
    if (foreground && !was) useActive.getState().session?.client.check()
  })
  let lastType: string | undefined
  NetInfo.addEventListener((net) => {
    if (lastType !== undefined && net.type !== lastType) useActive.getState().session?.client.check()
    lastType = net.type
  })
}

const EMPTY: SessionState = emptySession()
const emptyStore = { getState: () => EMPTY, getInitialState: () => EMPTY, subscribe: () => () => {}, setState: () => {} }

/** Reads the session's state; an empty one while no host is in use. */
export function useApp<T>(selector: (s: SessionState) => T): T {
  const session = useActive((a) => a.session)
  return useStore((session?.store ?? emptyStore) as Session['store'], selector)
}

/** The session in use (for its actions). */
export const session = (): Session | null => useActive.getState().session
