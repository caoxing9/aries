// Live relative timestamp (`ago(at)`) isolated to a single leaf `<Text>` backed
// by one shared 60-second ticker so memoized list rows stay untouched while
// visible timestamps stay accurate over time.

import { memo, useEffect, useState } from 'react'
import { Text } from 'react-native'
import { ago } from '@aries/core/time'
import { useAppActive } from '@/lib/app'
import { useZh } from '@/lib/i18n'

let minuteTimer: ReturnType<typeof setInterval> | null = null
const minuteListeners = new Set<() => void>()

function subscribeMinute(cb: () => void): () => void {
  minuteListeners.add(cb)
  if (!minuteTimer) {
    minuteTimer = setInterval(() => {
      for (const fn of minuteListeners) fn()
    }, 60_000)
  }
  return () => {
    minuteListeners.delete(cb)
    if (minuteListeners.size === 0 && minuteTimer) {
      clearInterval(minuteTimer)
      minuteTimer = null
    }
  }
}

export const AgoText = memo(function AgoText({ at, className }: { at: string; className?: string }) {
  useZh()
  const active = useAppActive()
  const [, tick] = useState(0)

  useEffect(() => {
    if (!active) return
    return subscribeMinute(() => tick((n) => n + 1))
  }, [active])

  return (
    <Text className={className} style={{ fontVariant: ['tabular-nums'] }}>
      {ago(at)}
    </Text>
  )
})
