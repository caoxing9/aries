// The connection as a dot (the host chip, Settings › Computer): while
// connected its colour is the round trip, while connecting it breathes, and a
// grey ring when the computer cannot be reached. Still when the system asks
// for less motion. And the round trip itself, in its colour.

import { useEffect } from 'react'
import { Text, View } from 'react-native'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'
import { useAppActive } from '@/lib/app'
import { type Link, latencyTone } from '@/lib/link'

const FILL = { success: 'bg-success', warning: 'bg-warning', destructive: 'bg-destructive' } as const
const INK = { success: 'text-success', warning: 'text-warning', destructive: 'text-destructive' } as const

export function LinkDot({ link }: { link: Pick<Link, 'tone' | 'breathing'> }) {
  const still = useReducedMotion()
  const active = useAppActive()
  const breathe = link.breathing && !still && active
  const phase = useSharedValue(0)
  useEffect(() => {
    if (breathe) phase.value = withRepeat(withTiming(1, { duration: 700, easing: Easing.inOut(Easing.ease) }), -1, true)
    else {
      cancelAnimation(phase)
      phase.value = 0
    }
    return () => cancelAnimation(phase)
  }, [breathe, phase])
  const style = useAnimatedStyle(() => ({
    opacity: 1 - phase.value * 0.7,
    transform: [{ scale: 1 - phase.value * 0.3 }],
  }))
  if (link.tone === 'off') return <View className="size-2 rounded-full border-[1.5px] border-faint" />
  return <Animated.View style={style} className={`size-2 rounded-full ${FILL[link.tone]}`} />
}

/** "42 ms", green, amber or red as the dot is. */
export function Latency({ ms }: { ms: number }) {
  return (
    <Text
      className={`font-mono text-[13px] font-semibold ${INK[latencyTone(ms)]}`}
      style={{ fontVariant: ['tabular-nums'] }}
    >
      {ms} ms
    </Text>
  )
}
