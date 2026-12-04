// Aries's mark made small, for waiting, as the Mac app's: an agent at work
// (the live line, a running conversation's row) and whatever loads. It is
// the Home Screen icon's own (Settings › App icon): the magic circle, its
// rings turning, the runes between them and the dashed ring the other way,
// the star cast in its one stroke, held, let go, again; for the slime icons
// the circle as goo, wobbling, dripping; for Inky the pet, hopping. In the
// icon's colours, the app's own icon's neon too (its deeper stops on a light
// ground); on a dark ground each icon's neon. Its lines thicker the smaller it is. Still when
// the system asks for less motion. Paths and timings: @aries/core/mark.

import { useEffect, useId } from 'react'
import { Platform, View } from 'react-native'
import Animated, {
  Easing,
  type SharedValue,
  useAnimatedProps,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'
import Svg, {
  Circle,
  Defs,
  Ellipse,
  G,
  LinearGradient,
  Path,
  RadialGradient,
  Stop,
  Text as SvgText,
  TextPath,
} from 'react-native-svg'
import { useCSSVariable, useUniwind } from 'uniwind'
import * as mark from '@aries/core/mark'
import { useAppIcon } from '@/lib/appIcon'

const AnimatedPath = Animated.createAnimatedComponent(Path)
const AnimatedCircle = Animated.createAnimatedComponent(Circle)
const V = mark.MARK_VIEW
const C = V / 2
const L = mark.STAR_LENGTH
const W = mark.WIDTHS
const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' })

/** How it is painted: a gradient of three, or one colour (the accent); the runes' ink. */
interface Paint {
  lines: readonly [string, string, string] | null
  solid: string
  runes: string
}

export function WorkingMark({ size = 16 }: { size?: number }) {
  const icon = useAppIcon((s) => s.id)
  const look = mark.markLook(icon)
  const primary = useCSSVariable('--color-primary')
  const accent = typeof primary === 'string' ? primary : '#d97757'
  const { theme } = useUniwind()
  const palette = theme === 'dark' ? look.dark : look.light
  const paint: Paint = palette
    ? { lines: palette.lines, solid: palette.lines[1], runes: palette.runes }
    : { lines: null, solid: accent, runes: accent }
  const still = useReducedMotion()
  const box = { width: size, height: size }
  return (
    <View style={box} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {look.motif === 'goo' ? (
        <GooMark size={size} paint={paint} still={still} />
      ) : look.motif === 'jelly' ? (
        <JellyMark size={size} sparks={paint.runes} still={still} />
      ) : (
        <CircleMark size={size} paint={paint} still={still} />
      )}
    </View>
  )
}

/** A value going 0 → `to` over `ms`, again and again (left at `rest` when still). */
function useLoop(ms: number, still: boolean, rest = 0, to = 1): SharedValue<number> {
  const v = useSharedValue(still ? rest : 0)
  useEffect(() => {
    if (still) {
      v.value = rest
      return
    }
    v.value = 0
    v.value = withRepeat(withTiming(to, { duration: ms, easing: Easing.linear }), -1, false)
  }, [still, ms, rest, to, v])
  return v
}

function useGradient(paint: Paint) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  // Each layer its own drawing (each turns by itself), each with the paint in it.
  const fill = (layer: string) => (paint.lines ? `url(#${id}-${layer})` : paint.solid)
  const defs = (layer: string) =>
    paint.lines ? (
      <LinearGradient id={`${id}-${layer}`} x1="0" y1="0" x2="1" y2="1">
        <Stop offset="0" stopColor={paint.lines[0]} />
        <Stop offset="0.5" stopColor={paint.lines[1]} />
        <Stop offset="1" stopColor={paint.lines[2]} />
      </LinearGradient>
    ) : null
  return { id, fill, defs }
}

/** The magic circle: the app's own icon, Synthwave, Ivory. */
function CircleMark({ size, paint, still }: { size: number; paint: Paint; still: boolean }) {
  const { id, fill, defs } = useGradient(paint)
  const rings = useLoop(mark.MARK_TIMING.rings, still, 0, 360)
  const runes = useLoop(mark.MARK_TIMING.runes, still, 0, 360)
  const dashed = useLoop(mark.MARK_TIMING.dashed, still, 0, 360)
  const cast = useLoop(mark.MARK_TIMING.cast, still, mark.CAST.drawn)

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
  const layer = { position: 'absolute' as const, width: size, height: size }
  const svg = { width: size, height: size, viewBox: `0 0 ${V} ${V}` }

  return (
    <>
      <Animated.View style={[layer, ringsStyle]}>
        <Svg {...svg}>
          <Defs>{defs('rings')}</Defs>
          <Circle
            cx={C}
            cy={C}
            r={mark.OUTER_R}
            fill="none"
            stroke={fill('rings')}
            strokeWidth={halo(W.outer)}
            strokeOpacity={mark.HALO.opacity}
          />
          <Circle cx={C} cy={C} r={mark.OUTER_R} fill="none" stroke={fill('rings')} strokeWidth={W.outer * m} />
          <Circle
            cx={C}
            cy={C}
            r={mark.INNER_R}
            fill="none"
            stroke={fill('rings')}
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
            fill={paint.runes}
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
          <Defs>{defs('dashed')}</Defs>
          <Circle
            cx={C}
            cy={C}
            r={mark.DASHED_R}
            fill="none"
            stroke={fill('dashed')}
            strokeWidth={W.dashed * m}
            strokeDasharray={mark.DASHED_DASH}
            strokeOpacity={mark.OPACITY.dashed}
          />
        </Svg>
      </Animated.View>
      <Svg {...svg} style={{ position: 'absolute' }}>
        <Defs>{defs('heart')}</Defs>
        <Path
          d={mark.OCTAGON}
          fill="none"
          stroke={fill('heart')}
          strokeWidth={halo(W.octagon)}
          strokeOpacity={mark.HALO.opacity * mark.OPACITY.octagon}
          strokeLinejoin="round"
        />
        <Path
          d={mark.OCTAGON}
          fill="none"
          stroke={fill('heart')}
          strokeWidth={W.octagon * m}
          strokeOpacity={mark.OPACITY.octagon}
          strokeLinejoin="round"
        />
        <AnimatedPath
          d={mark.STAR}
          fill="none"
          stroke={fill('heart')}
          strokeWidth={halo(W.star)}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${L} ${L}`}
          animatedProps={starHalo}
        />
        <AnimatedPath
          d={mark.STAR}
          fill="none"
          stroke={fill('heart')}
          strokeWidth={W.star * m}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${L} ${L}`}
          animatedProps={star}
        />
      </Svg>
    </>
  )
}

/** The circle as goo (Slime, Jelly): fat, glossy, wobbling, the star cast in it, drips stretching and letting go. */
function GooMark({ size, paint, still }: { size: number; paint: Paint; still: boolean }) {
  const { fill, defs } = useGradient(paint)
  const wobble = useLoop(mark.GOO_TIMING.wobble, still)
  const drip = useLoop(mark.GOO_TIMING.drip, still, 0.45)
  const cast = useLoop(mark.MARK_TIMING.cast, still, mark.CAST.drawn)
  const GL = mark.GOO_STAR_LENGTH

  const wobbleStyle = useAnimatedStyle(() => {
    const w = still ? { x: 1, y: 1 } : mark.wobbleAt(wobble.value)
    return { transform: [{ scaleX: w.x }, { scaleY: w.y }] }
  })
  const star = useAnimatedProps(() => {
    const { drawn, opacity } = mark.castAt(cast.value)
    return { strokeDashoffset: GL * (1 - drawn), strokeOpacity: opacity }
  })

  const m = mark.weightAt(size)
  const GW = mark.GOO_WIDTHS
  const svg = { width: size, height: size, viewBox: `0 0 ${V} ${V}` }
  return (
    <Animated.View style={[{ width: size, height: size }, wobbleStyle]}>
      <Svg {...svg}>
        <Defs>{defs('goo')}</Defs>
        {mark.DRIPS.map((d) => (
          <Drip key={d.angle} drip={d} progress={drip} fill={fill('goo')} />
        ))}
        <Path
          d={mark.gooCircle(mark.GOO_OUTER_R)}
          fill="none"
          stroke={fill('goo')}
          strokeWidth={GW.outer * Math.min(m, 1.6)}
        />
        <Path
          d={mark.gooCircle(mark.GOO_INNER_R)}
          fill="none"
          stroke={fill('goo')}
          strokeWidth={GW.inner * m}
          strokeOpacity={0.85}
        />
        <AnimatedPath
          d={mark.GOO_STAR}
          fill="none"
          stroke={fill('goo')}
          strokeWidth={GW.star * m}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${GL} ${GL}`}
          animatedProps={star}
        />
        <Path
          d={mark.GOO_GLOSS}
          fill="none"
          stroke="#fff"
          strokeWidth={10 * m}
          strokeLinecap="round"
          strokeOpacity={0.8}
        />
      </Svg>
    </Animated.View>
  )
}

/** One drip: its tongue stretching from the ring, the drop under it falling away. */
function Drip({ drip, progress, fill }: { drip: mark.Drip; progress: SharedValue<number>; fill: string }) {
  const [x, top] = mark.dripTop(drip)
  const r = mark.dropR(drip)
  const tongue = useAnimatedProps(() => {
    const { stretch } = mark.dripAt((progress.value + drip.phase) % 1)
    return { d: mark.dripPath(drip, stretch) }
  })
  const drop = useAnimatedProps(() => {
    const p = (progress.value + drip.phase) % 1
    const s = mark.dripAt(p)
    // While it forms it hangs from the tip; let go, from where the tip was, stretched full.
    const tip = top + (drip.length + 10) * (p >= mark.DRIP.letGo ? 1 : s.stretch)
    return { cy: tip + r * 0.7 * s.drop + mark.DROP_FALL * s.fall, r: r * s.drop, fillOpacity: s.opacity }
  })
  return (
    <>
      <AnimatedPath fill={fill} animatedProps={tongue} />
      <AnimatedCircle cx={x} fill={fill} animatedProps={drop} />
    </>
  )
}

/** Inky: the pet as dark glass jelly, hopping in place, its shadow shrinking under it, the sparks twinkling. */
function JellyMark({ size, sparks: spark, still }: { size: number; sparks: string; still: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const hop = useLoop(mark.JELLY_TIMING.hop, still, 0.9)
  const twinkle = useLoop(mark.JELLY_TIMING.twinkle, still, 0.25)
  const unit = size / V
  // Squashed onto its footprint: the scale about the foot, not the middle.
  const foot = (mark.JELLY_FOOT - C) * unit

  const body = useAnimatedStyle(() => {
    const h = mark.hopAt(hop.value)
    return {
      transform: [{ translateY: -h.rise * unit + foot * (1 - h.y) }, { scaleX: h.x }, { scaleY: h.y }],
    }
  })
  const shadow = useAnimatedStyle(() => {
    const up = mark.hopAt(hop.value).rise / mark.HOP_TOP
    return { opacity: 1 - 0.6 * up, transform: [{ scaleX: 1 - 0.4 * up }] }
  })
  const sparks = useAnimatedStyle(() => ({ opacity: 0.35 + 0.65 * Math.abs(Math.sin(twinkle.value * Math.PI)) }))

  const m = mark.weightAt(size)
  const layer = { position: 'absolute' as const, width: size, height: size }
  const svg = { width: size, height: size, viewBox: `0 0 ${V} ${V}` }
  return (
    <>
      <Animated.View style={[layer, shadow]}>
        <Svg {...svg}>
          <Defs>
            <RadialGradient id={`${id}-shadow`} cx="0.5" cy="0.5" r="0.5">
              <Stop offset="0" stopColor="#000" stopOpacity="0.45" />
              <Stop offset="1" stopColor="#000" stopOpacity="0" />
            </RadialGradient>
          </Defs>
          <Ellipse cx={C} cy={mark.JELLY_FOOT + 6} rx={340} ry={60} fill={`url(#${id}-shadow)`} />
        </Svg>
      </Animated.View>
      <Animated.View style={[layer, body]}>
        <Svg {...svg}>
          <Defs>
            <RadialGradient id={`${id}-fill`} cx="0.5" cy="0.78" r="0.75">
              <Stop offset="0" stopColor="#5a3a4e" />
              <Stop offset="0.45" stopColor="#2a1b2c" />
              <Stop offset="1" stopColor="#140d17" />
            </RadialGradient>
            <LinearGradient id={`${id}-bounce`} x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0.55" stopColor="#ffb98f" stopOpacity="0" />
              <Stop offset="1" stopColor="#ffb98f" stopOpacity="0.45" />
            </LinearGradient>
            <RadialGradient id={`${id}-sheen`} cx="0.5" cy="0.5" r="0.5">
              <Stop offset="0" stopColor="#fff" stopOpacity="0.35" />
              <Stop offset="1" stopColor="#fff" stopOpacity="0" />
            </RadialGradient>
          </Defs>
          <G transform={mark.JELLY_TRANSFORM}>
            <Path d={mark.JELLY} fill={`url(#${id}-fill)`} />
            <Path d={mark.JELLY} fill={`url(#${id}-bounce)`} />
            <Ellipse cx={490} cy={380} rx={210} ry={120} fill={`url(#${id}-sheen)`} />
            <Ellipse cx={372} cy={648} rx={44} ry={24} fill="#ff7a6a" fillOpacity={0.55} />
            <Ellipse cx={652} cy={648} rx={44} ry={24} fill="#ff7a6a" fillOpacity={0.55} />
            <Path d={mark.JELLY_FACE} fill="none" stroke="#ffe6d3" strokeWidth={22 * m} strokeLinecap="round" />
            <Path d={mark.JELLY} fill="none" stroke="#ffb98f" strokeWidth={6 * m} strokeOpacity={0.55} />
            <Path
              d={mark.JELLY_SPEC}
              fill="none"
              stroke="#fff"
              strokeWidth={28 * m}
              strokeLinecap="round"
              strokeOpacity={0.75}
            />
            <Ellipse cx={662} cy={380} rx={22} ry={14} rotation={35} origin="662, 380" fill="#fff" fillOpacity={0.85} />
          </G>
        </Svg>
      </Animated.View>
      <Animated.View style={[layer, sparks]}>
        <Svg {...svg}>
          <G transform={mark.JELLY_TRANSFORM}>
            <Path d={mark.JELLY_SPARKS} fill={spark} />
          </G>
        </Svg>
      </Animated.View>
    </>
  )
}
