// Live activity & shared 1-second elapsed timer utilities for running supervised
// orchestration workers on mobile (aligned with desktop's activity.ts).

import { useEffect, useRef, useState } from 'react'
import { workerActivitySummary as baseWorkerActivitySummary } from '@aries/core/activity'
import type { Agent } from '@aries/core/model'
import { formatElapsedMs } from '@aries/core/text'
import type { Item } from '@aries/core/timeline'
import { useActive } from '@/lib/app'

// Single shared 1-second ticker so many concurrent running workers never spawn N intervals.
// It only runs while the app is in front: backgrounded it stops, and coming back it ticks
// once at once (so every clock catches up) and resumes.
let tickTimer: ReturnType<typeof setInterval> | null = null
const tickListeners = new Set<() => void>()
let tickForeground = true
let releaseForeground: (() => void) | null = null

function fireTick(): void {
  for (const fn of tickListeners) fn()
}

function startTick(): void {
  if (!tickTimer && tickForeground && tickListeners.size > 0) tickTimer = setInterval(fireTick, 1000)
}

function stopTick(): void {
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}

function watchForeground(): void {
  if (releaseForeground) return
  tickForeground = useActive.getState().foreground
  releaseForeground = useActive.subscribe((state, before) => {
    if (state.foreground === before.foreground) return
    tickForeground = state.foreground
    if (!tickForeground) {
      stopTick()
      return
    }
    startTick()
    fireTick()
  })
}

export function subscribeTick(cb: () => void): () => void {
  tickListeners.add(cb)
  watchForeground()
  startTick()
  return () => {
    tickListeners.delete(cb)
    if (tickListeners.size === 0) {
      stopTick()
      releaseForeground?.()
      releaseForeground = null
    }
  }
}

/** Formats elapsed milliseconds compactly: `0s`, `4s`, `42s`, `1m 12s`. */
export const formatElapsed = formatElapsedMs

/**
 * Subscribes to the shared 1s clock while `active` is true and returns compact elapsed text.
 * Anchors cleanly to `sinceIso` (e.g. `lastUserMessageAt || createdAt`) and re-anchors whenever
 * `anchorKey` or `sinceIso` changes (e.g. featured worker switching or starting a follow-up turn).
 */
export function useElapsed(active: boolean, sinceIso?: string, anchorKey?: string): string {
  const [, bump] = useState(0)
  const startRef = useRef<number | null>(null)
  const keyRef = useRef<string | null>(null)

  const currentKey = `${anchorKey ?? ''}|${sinceIso ?? ''}`
  if (active) {
    if (startRef.current === null || keyRef.current !== currentKey) {
      const parsed = sinceIso ? Date.parse(sinceIso) : Number.NaN
      startRef.current = Number.isFinite(parsed) ? parsed : Date.now()
      keyRef.current = currentKey
    }
  } else if (startRef.current !== null) {
    startRef.current = null
    keyRef.current = null
  }

  useEffect(() => {
    if (!active) return
    return subscribeTick(() => bump((n) => n + 1))
  }, [active])

  if (!active || startRef.current === null) return ''
  return formatElapsed(Math.max(0, Date.now() - startRef.current))
}

/** Extracts a crisp 1-line human-readable description of what a worker is doing right now. */
export function workerActivitySummary(worker: Agent, items?: readonly Item[]): string {
  return baseWorkerActivitySummary(worker, items, {
    maxLine: 68,
    maxError: 76,
    stopAtUser: true,
    includeArtifacts: true,
  })
}
