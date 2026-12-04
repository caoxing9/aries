// How the connection to the computer reads on screen, after T3 Code and
// Lody: a lost connection that is being retried reads "reconnecting", never
// as a failure; a problem shows only once it has lasted a moment (the switch
// from Wi‑Fi to the relay passes unseen); "offline" is the phone having no
// network; "can't reach" is kept for a computer that refused.

import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { ConnState } from '@aries/core/client'
import { useApp } from './app'
import { t, useZh } from './i18n'

/** How long a session that was up may be lost before the screen says so. */
export const SHOW_AFTER_MS = 1200

interface LinkStore {
  /** Whether the phone has a network (NetInfo). */
  online: boolean
  /** When the session last went down after being up; 0 when it never was (nothing to hide). Null while up. */
  downSince: number | null
}

export const useLinkStore = create<LinkStore>(() => ({ online: true, downSince: 0 }))

/** Notes the session's state as it changes: when a session that was up went down. */
export function noteConn(conn: ConnState): void {
  const { downSince } = useLinkStore.getState()
  if (conn.status === 'open') {
    if (downSince !== null) useLinkStore.setState({ downSince: null })
  } else if (downSince === null) useLinkStore.setState({ downSince: Date.now() })
}

/** A new session (another computer): nothing to hide until it has been up. */
export function resetLink(): void {
  useLinkStore.setState({ downSince: 0 })
}

export function setOnline(online: boolean): void {
  if (useLinkStore.getState().online !== online) useLinkStore.setState({ online })
}

/** `settling`: just lost, not shown yet (it looks connected). */
export type LinkPhase = 'open' | 'settling' | 'connecting' | 'reconnecting' | 'offline' | 'failed'

export interface Link {
  phase: LinkPhase
  /** A line to show for it: "Connected · through the relay", "Reconnecting…". */
  label: string
  /** Why it is not connected, when known. */
  detail?: string
  tone: 'success' | 'warning' | 'destructive'
  conn: ConnState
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

export function linkOf(conn: ConnState, online: boolean, shown: boolean): Omit<Link, 'conn'> {
  if (conn.status === 'open')
    return {
      phase: 'open',
      tone: 'success',
      label:
        conn.via === 'lan'
          ? t('Connected · over the local network')
          : conn.via === 'p2p'
            ? t('Connected · peer to peer')
            : conn.via === 'relay'
              ? t('Connected · through the relay')
              : t('Connected'),
    }
  if (!shown) return { phase: 'settling', tone: 'success', label: t('Reconnecting…') }
  if (!online) return { phase: 'offline', tone: 'destructive', label: t('This phone is offline') }
  if (conn.status === 'closed')
    return { phase: 'failed', tone: 'destructive', label: t("Can't reach your computer"), detail: conn.error }
  if (conn.attempt === 0 && !conn.error) return { phase: 'connecting', tone: 'warning', label: t('Connecting…') }
  return { phase: 'reconnecting', tone: 'warning', label: t('Reconnecting…'), detail: conn.error }
}

/** The connection as the screen shows it. */
export function useLink(): Link {
  useZh()
  const conn = useApp((s) => s.conn)
  const online = useLinkStore((s) => s.online)
  const downSince = useLinkStore((s) => s.downSince)
  const shown = usePassed(downSince === null ? null : downSince + SHOW_AFTER_MS)
  return { ...linkOf(conn, online, conn.status !== 'open' && shown), conn }
}
