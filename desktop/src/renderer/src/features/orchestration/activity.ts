import { useEffect, useRef, useState } from 'react'
import { workerActivitySummary } from '@aries/core/activity'
import { formatElapsedMs } from '@aries/core/text'
import { createTicker } from '@aries/core/ticker'

export { workerActivitySummary }

const ticker = createTicker({
  isActive: () => typeof document === 'undefined' || !document.hidden,
  subscribeActive: (onChange) => {
    if (typeof document === 'undefined') return () => {}
    const handler = () => onChange(!document.hidden)
    document.addEventListener('visibilitychange', handler)
    return () => document.removeEventListener('visibilitychange', handler)
  },
})

export const subscribeTick = ticker.subscribe

export const formatElapsed = formatElapsedMs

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
