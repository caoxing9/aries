import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { ConnState } from '@aries/core/client'
import { useApp } from './app'
import { useZh } from './i18n'
import { type Link, linkOf } from './linkOf'

export { FAST_MS, SLOW_MS, type Link, type LinkPhase, latencyTone, linkOf } from './linkOf'

export const SHOW_AFTER_MS = 1200

interface LinkStore {
  online: boolean
  downSince: number | null
  latencyMs: number | null
}

export const useLinkStore = create<LinkStore>(() => ({ online: true, downSince: 0, latencyMs: null }))

export function noteLatency(ms: number | undefined): void {
  const latencyMs = ms ?? null
  if (useLinkStore.getState().latencyMs !== latencyMs) useLinkStore.setState({ latencyMs })
}

export function noteConn(conn: ConnState): void {
  const { downSince } = useLinkStore.getState()
  if (conn.status === 'open') {
    if (downSince !== null) useLinkStore.setState({ downSince: null })
  } else if (downSince === null) useLinkStore.setState({ downSince: Date.now() })
}

export function resetLink(): void {
  useLinkStore.setState({ downSince: 0, latencyMs: null })
}

export function setOnline(online: boolean): void {
  if (useLinkStore.getState().online !== online) useLinkStore.setState({ online })
}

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

export function useLink(): Link {
  useZh()
  const conn = useApp((s) => s.conn)
  const online = useLinkStore((s) => s.online)
  const downSince = useLinkStore((s) => s.downSince)
  const latencyMs = useLinkStore((s) => s.latencyMs)
  const shown = usePassed(downSince === null ? null : downSince + SHOW_AFTER_MS)
  return { ...linkOf(conn, online, conn.status !== 'open' && shown, latencyMs), conn }
}
