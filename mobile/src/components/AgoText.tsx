import { memo, useEffect, useRef, useState } from 'react'
import { Text } from 'react-native'
import { ago } from '@aries/core/time'
import { useAppActive } from '@/lib/app'
import { useScreenFocused } from '@/lib/focus'
import { useZh } from '@/lib/i18n'

const MINUTE_TICK_MAX_AGE_SECS = 3600

let minuteTimer: ReturnType<typeof setInterval> | null = null
const minuteListeners = new Set<() => void>()

export function needsMinuteTick(at: string, now = Date.now()): boolean {
  const ms = Date.parse(at)
  if (!Number.isFinite(ms)) return false
  return Math.floor((now - ms) / 1000) < MINUTE_TICK_MAX_AGE_SECS
}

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
  const focused = useScreenFocused()
  const visible = active && focused
  const [, tick] = useState(0)
  const wasVisible = useRef(visible)

  useEffect(() => {
    if (visible && !wasVisible.current) tick((n) => n + 1)
    wasVisible.current = visible
  }, [visible])

  const shouldTick = visible && needsMinuteTick(at)

  useEffect(() => {
    if (!shouldTick) return
    return subscribeMinute(() => tick((n) => n + 1))
  }, [shouldTick])

  return (
    <Text className={className} style={{ fontVariant: ['tabular-nums'] }}>
      {ago(at)}
    </Text>
  )
})
