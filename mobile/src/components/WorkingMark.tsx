// Aries's mark made small, for waiting, as the Mac app's: an agent at work
// (the live line, a running conversation's row) and whatever loads. The
// icon's magic circle itself: its rings turning, the runes between them and
// the dashed ring the other way, the star cast in its one stroke, held, let
// go, again; in the accent, on a dark ground the icon's own neon. Its lines
// thicker the smaller it is. Still when the system asks for less motion.
// Paths and timings: @aries/core/mark.

import { useEffect, useId } from 'react'
import { Platform, View } from 'react-native'
import Animated, {
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'
import Svg, { Circle, Defs, LinearGradient, Path, Stop, Text as SvgText, TextPath } from 'react-native-svg'
import { useCSSVariable, useUniwind } from 'uniwind'
import * as mark from '@aries/core/mark'

const AnimatedPath = Animated.createAnimatedComponent(Path)
const V = mark.MARK_VIEW
const C = V / 2
const L = mark.STAR_LENGTH
const W = mark.WIDTHS
const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' })

export function WorkingMark({ size = 16 }: { size?: number }) {
  const primary = useCSSVariable('--color-primary')
  const accent = typeof primary === 'string' ? primary : '#d97757'
  const { theme } = useUniwind()
  const neon = theme === 'dark'
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const still = useReducedMotion()
  const rings = useSharedValue(0)
  const runes = useSharedValue(0)
  const dashed = useSharedValue(0)
  const cast = useSharedValue(still ? mark.CAST.drawn : 0)
  useEffect(() => {
    if (still) return
    const turn = (v: typeof rings, ms: number) => {
      v.value = withRepeat(withTiming(360, { duration: ms, easing: Easing.linear }), -1, false)
    }
    turn(rings, mark.MARK_TIMING.rings)
    turn(runes, mark.MARK_TIMING.runes)
    turn(dashed, mark.MARK_TIMING.dashed)
    cast.value = withRepeat(withTiming(1, { duration: mark.MARK_TIMING.cast, easing: Easing.linear }), -1, false)
  }, [still, rings, runes, dashed, cast])

  const ringsStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${rings.value}deg` }] }))
  const runesStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${-runes.value}deg` }] }))
  const dashedStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${-dashed.value}deg` }] }))
  const star = useAnimatedProps(() => {
    const { drawn, opacity } = mark.castAt(cast.value)
    return { strokeDashoffset: L * (1 - drawn), strokeOpacity: opacity }
  })
  const starHalo = useAnimatedProps(() => {
    const { drawn, opacity } = mark.castAt(cast.value)
    return { strokeDashoffset: L * (1 - drawn), strokeOpacity: opacity * mark.HALO.opacity }
  })

  const m = mark.weightAt(size)
  const halo = (w: number) => w * m + mark.HALO.extra
  // Each layer its own drawing (each turns by itself), each with the paint in it.
  const paint = (layer: string) => (neon ? `url(#${id}-${layer})` : accent)
  const gradient = (layer: string) =>
    neon ? (
      <Defs>
        <LinearGradient id={`${id}-${layer}`} x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={mark.NEON[0]} />
          <Stop offset="0.5" stopColor={mark.NEON[1]} />
          <Stop offset="1" stopColor={mark.NEON[2]} />
        </LinearGradient>
      </Defs>
    ) : null
  const layer = { position: 'absolute' as const, width: size, height: size }
  const svg = { width: size, height: size, viewBox: `0 0 ${V} ${V}` }

  return (
    <View
      style={{ width: size, height: size }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Animated.View style={[layer, ringsStyle]}>
        <Svg {...svg}>
          {gradient('rings')}
          <Circle
            cx={C}
            cy={C}
            r={mark.OUTER_R}
            fill="none"
            stroke={paint('rings')}
            strokeWidth={halo(W.outer)}
            strokeOpacity={mark.HALO.opacity}
          />
          <Circle cx={C} cy={C} r={mark.OUTER_R} fill="none" stroke={paint('rings')} strokeWidth={W.outer * m} />
          <Circle
            cx={C}
            cy={C}
            r={mark.INNER_R}
            fill="none"
            stroke={paint('rings')}
            strokeWidth={W.inner * m}
            strokeOpacity={mark.OPACITY.inner}
          />
        </Svg>
      </Animated.View>
      <Animated.View style={[layer, runesStyle]}>
        <Svg {...svg}>
          <Defs>
            <Path id={`${id}-runes`} d={mark.RUNES_PATH} />
          </Defs>
          <SvgText
            fill={neon ? mark.NEON_RUNES : accent}
            fillOpacity={mark.OPACITY.runes}
            fontFamily={MONO}
            fontSize={mark.runesSize(m)}
            fontWeight="700"
            letterSpacing={mark.RUNES_SPACING}
          >
            <TextPath href={`#${id}-runes`}>{mark.RUNES}</TextPath>
          </SvgText>
        </Svg>
      </Animated.View>
      <Animated.View style={[layer, dashedStyle]}>
        <Svg {...svg}>
          {gradient('dashed')}
          <Circle
            cx={C}
            cy={C}
            r={mark.DASHED_R}
            fill="none"
            stroke={paint('dashed')}
            strokeWidth={W.dashed * m}
            strokeDasharray={mark.DASHED_DASH}
            strokeOpacity={mark.OPACITY.dashed}
          />
        </Svg>
      </Animated.View>
      <Svg {...svg} style={{ position: 'absolute' }}>
        {gradient('heart')}
        <Path
          d={mark.OCTAGON}
          fill="none"
          stroke={paint('heart')}
          strokeWidth={halo(W.octagon)}
          strokeOpacity={mark.HALO.opacity * mark.OPACITY.octagon}
          strokeLinejoin="round"
        />
        <Path
          d={mark.OCTAGON}
          fill="none"
          stroke={paint('heart')}
          strokeWidth={W.octagon * m}
          strokeOpacity={mark.OPACITY.octagon}
          strokeLinejoin="round"
        />
        <AnimatedPath
          d={mark.STAR}
          fill="none"
          stroke={paint('heart')}
          strokeWidth={halo(W.star)}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${L} ${L}`}
          animatedProps={starHalo}
        />
        <AnimatedPath
          d={mark.STAR}
          fill="none"
          stroke={paint('heart')}
          strokeWidth={W.star * m}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${L} ${L}`}
          animatedProps={star}
        />
      </Svg>
    </View>
  )
}
