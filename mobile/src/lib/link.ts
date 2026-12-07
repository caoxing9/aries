// How the connection to the computer reads on screen, after T3 Code and
// Lody: a lost connection that is being retried reads "reconnecting", never
// as a failure; a problem shows only once it has lasted a moment (the switch
// from Wi‑Fi to the relay passes unseen); "offline" is the phone having no
// network; "can't reach" is kept for a computer that refused.

import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { ConnState } from '@aries/core/client'
import { useApp } from './app'
import { useZh } from './i18n'
import { type Link, linkOf } from './linkOf'

export { FAST_MS, SLOW_MS, type Link, type LinkPhase, latencyTone, linkOf } from './linkOf'

/** How long a session that was up may be lost before the screen says so. */
export const SHOW_AFTER_MS = 1200

interface LinkStore {
  /** Whether the phone has a network (NetInfo). */
  online: boolean
  /** When the session last went down after being up; 0 when it never was (nothing to hide). Null while up. */
  downSince: number | null
  /** The round trip to the computer (ms), while one is known. */
  latencyMs: number | null
}

export const useLinkStore = create<LinkStore>(() => ({ online: true, downSince: 0, latencyMs: null }))

/** Notes the round trip as the session measures it. */
export function noteLatency(ms: number | undefined): void {
  const latencyMs = ms ?? null
  if (useLinkStore.getState().latencyMs !== latencyMs) useLinkStore.setState({ latencyMs })
}

/** Notes the session's state as it changes: when a session that was up went down. */
export function noteConn(conn: ConnState): void {
  const { downSince } = useLinkStore.getState()
  if (conn.status === 'open') {
    if (downSince !== null) useLinkStore.setState({ downSince: null })
  } else if (downSince === null) useLinkStore.setState({ downSince: Date.now() })
}

/** A new session (another computer): nothing to hide until it has been up. */
export function resetLink(): void {
  useLinkStore.setState({ downSince: 0, latencyMs: null })
}

export function setOnline(online: boolean): void {
  if (useLinkStore.getState().online !== online) useLinkStore.setState({ online })
}

/** Re-renders once `at` (ms since the epoch) has passed; whether it has. */
function usePassed(at: number | null): boolean {
  const [, tick] = useState(0)
  const passed = at === null || Date.now() >= at
  useEffect(() => {
    if (passed || at === null) return
    const timer = setTimeout(() => tick((n) => n + 1), at - Date.now() + 10)
    return () => clearTimeout(timer)
  }, [at, passed])
  return passed
}

/** The connection as the screen shows it. */
export function useLink(): Link {
  useZh()
  const conn = useApp((s) => s.conn)
  const online = useLinkStore((s) => s.online)
  const downSince = useLinkStore((s) => s.downSince)
  const latencyMs = useLinkStore((s) => s.latencyMs)
  const shown = usePassed(downSince === null ? null : downSince + SHOW_AFTER_MS)
  return { ...linkOf(conn, online, conn.status !== 'open' && shown, latencyMs), conn }
}
