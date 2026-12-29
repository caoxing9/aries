import { useEffect, useRef, useState } from 'react'
import { workerActivitySummary as baseWorkerActivitySummary } from '@aries/core/activity'
import type { Agent } from '@aries/core/model'
import { formatElapsedMs } from '@aries/core/text'
import { createTicker } from '@aries/core/ticker'
import type { Item } from '@aries/core/timeline'
import { useActive } from '@/lib/app'

const ticker = createTicker({
  isActive: () => useActive.getState().foreground,
  subscribeActive: (onChange) =>
    useActive.subscribe((s, before) => {
      if (s.foreground !== before.foreground) onChange(s.foreground)
    }),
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

export function workerActivitySummary(worker: Agent, items?: readonly Item[]): string {
  return baseWorkerActivitySummary(worker, items, {
    maxLine: 68,
    maxError: 76,
    stopAtUser: true,
    includeArtifacts: true,
  })
}
