import { useEffect, useRef, useState } from 'react'
import { workerActivitySummary } from '@aries/core/activity'
import { formatElapsedMs } from '@aries/core/text'

export { workerActivitySummary }

let tickTimer: ReturnType<typeof setInterval> | null = null
let visibilityAttached = false
const tickListeners = new Set<() => void>()

function fireTick(): void {
  for (const fn of tickListeners) fn()
}

function startTickTimer(): void {
  if (tickTimer || tickListeners.size === 0) return
  if (typeof document !== 'undefined' && document.hidden) return
  tickTimer = setInterval(fireTick, 1000)
}

function stopTickTimer(): void {
  if (!tickTimer) return
  clearInterval(tickTimer)
  tickTimer = null
}

function onTickVisibilityChange(): void {
  if (typeof document === 'undefined') return
  if (document.hidden) {
    stopTickTimer()
  } else if (tickListeners.size > 0) {
    fireTick()
    startTickTimer()
  }
}

export function subscribeTick(cb: () => void): () => void {
  tickListeners.add(cb)
  if (!visibilityAttached && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onTickVisibilityChange)
    visibilityAttached = true
  }
  startTickTimer()
  return () => {
    tickListeners.delete(cb)
    if (tickListeners.size === 0) {
      stopTickTimer()
      if (visibilityAttached && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onTickVisibilityChange)
        visibilityAttached = false
      }
    }
  }
}

export const formatElapsed = formatElapsedMs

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
