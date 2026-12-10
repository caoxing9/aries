// Live activity & shared 1-second elapsed timer utilities for running supervised
// orchestration workers (used by SidebarWorkerTree, SessionInspector, and WorkersPanel).

import { useEffect, useRef, useState } from 'react'
import { workerActivitySummary } from '@aries/core/activity'
import { formatElapsedMs } from '@aries/core/text'

export { workerActivitySummary }

// Single shared 1-second ticker so many concurrent running turns/workers never spawn N intervals.
let tickTimer: ReturnType<typeof setInterval> | null = null
const tickListeners = new Set<() => void>()

export function subscribeTick(cb: () => void): () => void {
  tickListeners.add(cb)
  if (!tickTimer) {
    tickTimer = setInterval(() => {
      for (const fn of tickListeners) fn()
    }, 1000)
  }
  return () => {
    tickListeners.delete(cb)
    if (tickListeners.size === 0 && tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }
}

/** Formats elapsed milliseconds compactly: `0s`, `14s`, `1m 15s`, `2m`, `1h 2m`. */
export const formatElapsed = formatElapsedMs

/**
 * Subscribes to the shared 1s clock while `active` is true and returns compact elapsed text.
 * Anchors cleanly to `sinceIso` (e.g. `lastUserMessageAt || createdAt`) or the instant `active`
 * became true so mid-run `updatedAt` bumps never reset the timer back to `0s`.
 */
export function useElapsed(active: boolean, sinceIso?: string): string {
  const [, bump] = useState(0)
  const startRef = useRef<number | null>(null)

  if (active) {
    if (startRef.current === null) {
      const parsed = sinceIso ? Date.parse(sinceIso) : Number.NaN
      startRef.current = Number.isFinite(parsed) ? parsed : Date.now()
    }
  } else if (startRef.current !== null) {
    startRef.current = null
  }

  useEffect(() => {
    if (!active) return
    return subscribeTick(() => bump((n) => n + 1))
  }, [active])

  if (!active || startRef.current === null) return ''
  return formatElapsed(Math.max(0, Date.now() - startRef.current))
}
