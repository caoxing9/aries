import { memo, useEffect } from 'react'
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
import { useScreenFocused } from '@/lib/focus'
import { type Link, latencyTone } from '@/lib/link'

const FILL = { success: 'bg-success', warning: 'bg-warning', destructive: 'bg-destructive' } as const
const INK = { success: 'text-success', warning: 'text-warning', destructive: 'text-destructive' } as const

export const LinkDot = memo(function LinkDot({ link }: { link: Pick<Link, 'tone' | 'breathing'> }) {
  const still = useReducedMotion()
  const active = useAppActive()
  const focused = useScreenFocused()
  const breathe = link.breathing && !still && active && focused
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
})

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
