// Aries's mark made small, for waiting, as the Mac app's: an agent at work
// (the live line, a running conversation's row) and whatever loads: the ring of runes turning, the
// star cast in its one stroke, held, let go, again; in the accent. Still
// when the system asks for less motion. Paths: @aries/core/mark.

import { useEffect } from 'react'
import { View } from 'react-native'
import Animated, { Easing, useAnimatedProps, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated'
import Svg, { Circle, Path } from 'react-native-svg'
import { useCSSVariable } from 'uniwind'
import * as mark from '@aries/core/mark'

const AnimatedPath = Animated.createAnimatedComponent(Path)
const V = mark.MARK_VIEW
const L = mark.STAR_LENGTH
/** The cast, as fractions of its cycle: drawn by `DRAWN`, held to `HELD`, then let go. */
const DRAWN = 0.55
const HELD = 0.78

export function WorkingMark({ size = 16 }: { size?: number }) {
  const primary = useCSSVariable('--color-primary')
  const color = typeof primary === 'string' ? primary : '#d97757'
  const still = useReducedMotion()
  const turn = useSharedValue(0)
  const cast = useSharedValue(still ? DRAWN : 0)
  useEffect(() => {
    if (still) return
    turn.value = withRepeat(withTiming(360, { duration: mark.MARK_TIMING.turn, easing: Easing.linear }), -1, false)
    cast.value = withRepeat(withTiming(1, { duration: mark.MARK_TIMING.cast, easing: Easing.linear }), -1, false)
  }, [still, turn, cast])

  const ring = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }))
  const star = useAnimatedProps(() => {
    const p = cast.value
    // Drawn with an ease in and out, as the Mac's cubic-bezier(.65, 0, .35, 1).
    const d = Math.min(1, p / DRAWN)
    const eased = d < 0.5 ? 4 * d * d * d : 1 - Math.pow(-2 * d + 2, 3) / 2
    return {
      strokeDashoffset: L * (1 - eased),
      strokeOpacity: p <= HELD ? 1 : 1 - (0.85 * (p - HELD)) / (1 - HELD),
    }
  })

  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Animated.View style={[{ position: 'absolute', width: size, height: size }, ring]}>
        <Svg width={size} height={size} viewBox={`0 0 ${V} ${V}`}>
          <Circle cx={V / 2} cy={V / 2} r={mark.RING_R} fill="none" stroke={color} strokeWidth={mark.RING_WIDTH} strokeDasharray={mark.RING_DASH} strokeLinecap="round" />
        </Svg>
      </Animated.View>
      <Svg width={size} height={size} viewBox={`0 0 ${V} ${V}`} style={{ position: 'absolute' }}>
        <Path d={mark.OCTAGON} fill="none" stroke={color} strokeWidth={mark.OCTAGON_WIDTH} strokeOpacity={0.55} strokeLinejoin="round" />
        <AnimatedPath
          d={mark.STAR}
          fill="none"
          stroke={color}
          strokeWidth={mark.STAR_WIDTH}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${L} ${L}`}
          animatedProps={star}
        />
      </Svg>
    </View>
  )
}
