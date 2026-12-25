// Aries's mark made small, for waiting, as the Mac app's: an agent at work
// (the live line, a running conversation's row) and whatever loads. It is
// the Home Screen icon's own (Settings › App icon): the horns, growing from
// the foot in to their tips, held, gone the same way, again; for Synthwave,
// Ember and Ivory the magic circle, its
// rings turning, the runes between them and the dashed ring the other way,
// the star cast in its one stroke, held, let go, again; for the slime icons
// the circle as goo, wobbling, dripping; for Inky the pet, hopping; for the
// lotus its rings of petals, growing from the heart out and drawn back in again; for the
// suspenders whoever wears them, from behind, typed out in a console's characters, dancing. In the
// icon's colours: its neon's deeper stops on a light ground, its neon on a
// dark one. Its lines thicker the smaller it is. Still when
// the system asks for less motion. Paths and timings: @aries/core/mark.

import {
  createContext,
  Fragment,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from 'react'
import { Platform, Text, View } from 'react-native'
import { NavigationContext } from 'expo-router/react-navigation'
import Animated, {
  cancelAnimation,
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
  ClipPath,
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
import * as ascii from '@aries/core/markAscii'
import { useAppActive } from '@/lib/app'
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

/** Visibility gate for containers kept mounted offscreen outside React Navigation (e.g. collapsed/closed Sidebar). */
const VisibilityContext = createContext(true)

export function MarkVisibility({ visible, children }: { visible: boolean; children: ReactNode }) {
  return <VisibilityContext.Provider value={visible}>{children}</VisibilityContext.Provider>
}

/** Safe screen-focus check via NavigationContext: returns `true` when rendered outside a navigation screen. */
function useScreenFocused(): boolean {
  const navigation = useContext(NavigationContext)
  const [focused, setFocused] = useState(() =>
    navigation && typeof navigation.isFocused === 'function' ? navigation.isFocused() : true,
  )
  useEffect(() => {
    if (!navigation || typeof navigation.addListener !== 'function' || typeof navigation.isFocused !== 'function') {
      setFocused(true)
      return
    }
    setFocused(navigation.isFocused())
    const offFocus = navigation.addListener('focus', () => setFocused(true))
    const offBlur = navigation.addListener('blur', () => setFocused(false))
    return () => {
      offFocus()
      offBlur()
    }
  }, [navigation])
  return focused
}

export const WorkingMark = memo(function WorkingMark({ size = 16 }: { size?: number }) {
  const icon = useAppIcon((s) => s.id)
  const look = mark.markLook(icon)
  const primary = useCSSVariable('--color-primary')
  const accent = typeof primary === 'string' ? primary : '#d97757'
  const { theme } = useUniwind()
  const palette = theme === 'dark' ? look.dark : look.light
  const paint: Paint = palette
    ? { lines: palette.lines, solid: palette.lines[1], runes: palette.runes }
    : { lines: null, solid: accent, runes: accent }
  const reducedMotion = useReducedMotion()
  const active = useAppActive()
  const focused = useScreenFocused()
  const visible = useContext(VisibilityContext)
  const still = reducedMotion || !active || !focused || !visible
  const box = { width: size, height: size }
  return (
    <View style={box} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {look.motif === 'horns' ? (
        <HornsMark size={size} color={paint.solid} still={still} />
      ) : look.motif === 'goo' ? (
        <GooMark size={size} paint={paint} still={still} />
      ) : look.motif === 'jelly' ? (
        <JellyMark size={size} sparks={paint.runes} still={still} />
      ) : look.motif === 'lotus' ? (
        <LotusMark size={size} still={still} dark={theme === 'dark'} />
      ) : look.motif === 'sway' ? (
        <SwayMark size={size} still={still} dark={theme === 'dark'} />
      ) : (
        <CircleMark size={size} paint={paint} still={still} />
      )}
    </View>
  )
})

/** A value going 0 → `to` over `ms`, again and again (left at `rest` when still). */
function useLoop(ms: number, still: boolean, rest = 0, to = 1): SharedValue<number> {
  const v = useSharedValue(still ? rest : 0)
  useEffect(() => {
    if (still) {
      cancelAnimation(v)
      v.value = rest
      return
    }
    v.value = 0
    v.value = withRepeat(withTiming(to, { duration: ms, easing: Easing.linear }), -1, false)
    return () => cancelAnimation(v)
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

/** The app's own icon: the horns, faint, and over them the same growing, a line drawn along their middles and seen
 *  only inside them. */
function HornsMark({ size, color, still }: { size: number; color: string; still: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const round = useLoop(mark.HORNS_TIMING, still, mark.HORNS_CAST.grown)
  const line = useAnimatedProps(() => ({ strokeDashoffset: mark.hornsOffset(round.value) }))
  const horns = mark.hornsAt(size)
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${V} ${V}`}>
      <Defs>
        <ClipPath id={`${id}-horns`}>
          <Path d={horns} />
        </ClipPath>
      </Defs>
      <Path d={horns} fill={color} fillOpacity={mark.HORNS_GHOST} />
      <G clipPath={`url(#${id}-horns)`}>
        <AnimatedPath
          d={mark.HORNS_BODY}
          fill="none"
          stroke={color}
          strokeWidth={mark.HORNS_BRUSH.body}
          strokeDasharray={mark.HORNS_DASH}
          animatedProps={line}
        />
        <AnimatedPath
          d={mark.HORNS_LINE}
          fill="none"
          stroke={color}
          strokeWidth={mark.HORNS_BRUSH.line}
          strokeDasharray={mark.HORNS_DASH}
          animatedProps={line}
        />
      </G>
    </Svg>
  )
}

/** The magic circle: Synthwave, Ember, Ivory. */
function CircleMark({ size, paint, still }: { size: number; paint: Paint; still: boolean }) {
  const { id, fill, defs } = useGradient(paint)
  const showRunes = size > 20
  const showHalo = size > 20
  const rings = useLoop(mark.MARK_TIMING.rings, still, 0, 360)
  const dashed = useLoop(mark.MARK_TIMING.dashed, still, 0, 360)
  const cast = useLoop(mark.MARK_TIMING.cast, still, mark.CAST.drawn)

  const ringsStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${rings.value}deg` }] }))
  const dashedStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${-dashed.value}deg` }] }))
  const star = useAnimatedProps(() => {
    const { drawn, opacity } = mark.castAt(cast.value)
    return { strokeDashoffset: L * (1 - drawn), strokeOpacity: opacity }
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
          {showHalo && (
            <Circle
              cx={C}
              cy={C}
              r={mark.OUTER_R}
              fill="none"
              stroke={fill('rings')}
              strokeWidth={halo(W.outer)}
              strokeOpacity={mark.HALO.opacity}
            />
          )}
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
      {showRunes && <CircleRunesLayer id={id} size={size} paint={paint} m={m} still={still} />}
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
        {showHalo && (
          <Path
            d={mark.OCTAGON}
            fill="none"
            stroke={fill('heart')}
            strokeWidth={halo(W.octagon)}
            strokeOpacity={mark.HALO.opacity * mark.OPACITY.octagon}
            strokeLinejoin="round"
          />
        )}
        <Path
          d={mark.OCTAGON}
          fill="none"
          stroke={fill('heart')}
          strokeWidth={W.octagon * m}
          strokeOpacity={mark.OPACITY.octagon}
          strokeLinejoin="round"
        />
        {showHalo && <CircleStarHalo cast={cast} stroke={fill('heart')} strokeWidth={halo(W.star)} />}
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

/** Mounted only when `size > 20` so compact marks skip the runes loop and TextPath layer. */
function CircleRunesLayer({
  id,
  size,
  paint,
  m,
  still,
}: {
  id: string
  size: number
  paint: Paint
  m: number
  still: boolean
}) {
  const runes = useLoop(mark.MARK_TIMING.runes, still, 0, 360)
  const runesStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${-runes.value}deg` }] }))
  return (
    <Animated.View style={[{ position: 'absolute', width: size, height: size }, runesStyle]}>
      <Svg width={size} height={size} viewBox={`0 0 ${V} ${V}`}>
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
  )
}

/** Mounted only when `size > 20` so compact marks skip the extra per-frame `castAt` halo pass. */
function CircleStarHalo({
  cast,
  stroke,
  strokeWidth,
}: {
  cast: SharedValue<number>
  stroke: string
  strokeWidth: number
}) {
  const starHalo = useAnimatedProps(() => {
    const { drawn, opacity } = mark.castAt(cast.value)
    return { strokeDashoffset: L * (1 - drawn), strokeOpacity: opacity * mark.HALO.opacity }
  })
  return (
    <AnimatedPath
      d={mark.STAR}
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinejoin="round"
      strokeLinecap="round"
      strokeDasharray={`${L} ${L}`}
      animatedProps={starHalo}
    />
  )
}

/** The circle as goo (Slime, Jelly): fat, glossy, wobbling, the star cast in it, drips stretching and letting go. */
function GooMark({ size, paint, still }: { size: number; paint: Paint; still: boolean }) {
  const { fill, defs } = useGradient(paint)
  const showDrips = size > 24
  const wobble = useLoop(mark.GOO_TIMING.wobble, still)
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
        {showDrips && <GooDrips still={still} fill={fill('goo')} />}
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

/** Mounted only when `size > 24` so compact marks avoid 3 per-frame Bezier drip paths and 6 `useAnimatedProps`. */
function GooDrips({ still, fill }: { still: boolean; fill: string }) {
  const drip = useLoop(mark.GOO_TIMING.drip, still, 0.45)
  return (
    <>
      {mark.DRIPS.map((d) => (
        <Drip key={d.angle} drip={d} progress={drip} fill={fill} />
      ))}
    </>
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

/**
 * The typed dance's clock: one timer for all the marks, a step every frame of the GIF, so they dance
 * together; running only while some mark is watching it.
 */
const typing = (() => {
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | undefined
  let tick = ascii.asciiTick(Date.now())
  return {
    subscribe(onChange: () => void) {
      listeners.add(onChange)
      timer ??= setInterval(() => {
        tick = ascii.asciiTick(Date.now())
        listeners.forEach((l) => l())
      }, ascii.ASCII_FRAME)
      return () => {
        listeners.delete(onChange)
        if (!listeners.size) {
          clearInterval(timer)
          timer = undefined
        }
      }
    },
    now: () => tick,
  }
})()
const typingStill = () => () => {}
const stillTick = () => -1
/** How wide a monospace character is, of its size (Menlo's, and Android's monospace near enough). */
const MONO_ADVANCE = 0.602

/**
 * The suspenders, typed out: whoever wears them in a console's characters, from behind (the hair '@',
 * the top the code it runs, the Y of the straps in bold slashes, the legs' own slants, the shoes '=', a
 * ball by them), dancing the trainee clip's green-screen loop a frame at a time, as the GIF does: on one
 * leg; down wide, the hair whipped; the deep squat, the top thrown right and left, the right strap
 * slipping off; up, the hair whipped again; down once more and a hop back onto one leg
 * (@aries/core/markAscii, from mark's danceAt). Still, it stands, typed out. One text, a line a row of
 * the grid, its size such that a row is as wide as the square. Small (under ASCII_TYPED_MIN, a character
 * well under a pixel and only a faint grey), each cell is a block instead.
 */
function SwayMark({ size, still, dark }: { size: number; still: boolean; dark: boolean }) {
  const tick = useSyncExternalStore(still ? typingStill : typing.subscribe, still ? stillTick : typing.now)
  const frame = tick < 0 ? ascii.asciiRest() : ascii.asciiDanceAt(tick)
  if (size < ascii.ASCII_TYPED_MIN) {
    const ink = ascii.ASCII_BLOCK_INK[dark ? 'dark' : 'light']
    return (
      <Svg width={size} height={size} viewBox={`0 0 ${mark.MARK_VIEW} ${mark.MARK_VIEW}`}>
        {ascii.asciiBlocks(frame).map((b) => (
          <Path key={b.part} d={b.d} fill={ink[b.part]} />
        ))}
      </Svg>
    )
  }
  const ink = ascii.ASCII_INK[dark ? 'dark' : 'light']
  const { cols, rows } = ascii.ASCII_GRID
  const type = {
    fontFamily: MONO,
    fontSize: size / cols / MONO_ADVANCE,
    lineHeight: size / rows,
    // Wider than the square, so no row wraps; the square cuts off nothing (each row is as wide as it).
    width: size * 2,
    includeFontPadding: false,
  } as const
  return (
    <View style={{ width: size, height: size, overflow: 'hidden' }}>
      <Text allowFontScaling={false} style={type}>
        {frame.runs.map((runs, r) => (
          <Fragment key={r}>
            {runs.map((run, k) =>
              run.part === ' ' ? (
                run.text
              ) : (
                <Text
                  key={k}
                  style={{
                    color: ink[run.part],
                    fontWeight: run.part === 'strap' || run.part === 'shoe' ? '700' : undefined,
                  }}
                >
                  {run.text}
                </Text>
              ),
            )}
            {r < rows - 1 ? '\n' : null}
          </Fragment>
        ))}
      </Text>
    </View>
  )
}

/**
 * The lotus, growing: the coral heart stays; each ring of petals comes out from under the ring inside it, a
 * step after it, the light behind growing with them; held; then drawn back under, the outermost first; again
 * (lotusRingAt, lotusLightAt). The heart beats. Still, it is full grown. A ring grows here as one (from its
 * `tuck`), not petal by petal as on the Mac: at these sizes the same to the eye, and one view to move.
 */
function LotusMark({ size, still, dark }: { size: number; still: boolean; dark: boolean }) {
  const look = mark.lotusPalette(dark)
  const flower = mark.lotusAt(size)
  const tiny = size < mark.LOTUS_SMALL_BELOW
  const compact = size <= 24
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const { growing } = flower
  const times = mark.lotusTimes(growing)
  // The time into the cycle, ms.
  const at = useLoop(times.cycle, still, times.held, times.cycle)
  const beat = useLoop(mark.LOTUS_BEAT, still, 0)
  const lightStyle = useAnimatedStyle(() => {
    const g = still ? 1 : mark.lotusLightAt(growing, at.value)
    const L = mark.LOTUS_LIGHT
    return { opacity: L.dim + (1 - L.dim) * g, transform: [{ scale: L.small + (1 - L.small) * g }] }
  })
  const heartStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 + 0.1 * Math.sin(beat.value * Math.PI) }] }))
  const layer = { position: 'absolute' as const, width: size, height: size }
  const svg = { width: size, height: size, viewBox: `0 0 ${V} ${V}` }
  return (
    <>
      <Animated.View style={[layer, lightStyle]}>
        <Svg {...svg}>
          <LotusDefs id={id} look={look} only={LOTUS_HAZE} />
          <Circle cx={C} cy={C} r={mark.LOTUS_HAZE_R.far} fill={`url(#${id}-haze)`} />
          <Circle cx={C} cy={C} r={mark.LOTUS_HAZE_R.near} fill={`url(#${id}-haze2)`} />
        </Svg>
      </Animated.View>
      {flower.rings.map((ring) => (
        <LotusRing
          key={ring.index}
          id={`${id}-r${ring.index}`}
          ring={ring}
          look={look}
          size={size}
          tiny={tiny}
          compact={compact}
          growing={growing}
          at={at}
          still={still}
        />
      ))}
      <Animated.View style={[layer, heartStyle]}>
        <Svg {...svg}>
          <LotusDefs id={id} look={look} only={LOTUS_HEART} />
          <Circle cx={C} cy={C} r={mark.LOTUS_HEART_R[tiny ? 'small' : 'full']} fill={`url(#${id}-heart)`} />
        </Svg>
      </Animated.View>
    </>
  )
}

/** The gradients a drawing needs, of the lotus's (each Svg has its own): the lights', a petal's. */
const LOTUS_HAZE = /^(haze|haze2)$/
const LOTUS_HEART = /^heart$/
const LOTUS_CORE = /^(core|fold)$/
const LOTUS_CORE_COMPACT = /^core$/
const LOTUS_PETAL = /^(pearl|edge|core|glass|glass-edge|gold|occl|fold|tip|[xy]\d+)$/
const LOTUS_PETAL_COMPACT = /^pearl$/
const LOTUS_GLASS_COMPACT = /^glass$/

function LotusDefs({ id, look, only }: { id: string; look: mark.LotusPalette; only: RegExp }) {
  return (
    <Defs>
      {mark
        .lotusGradients(look)
        .filter((g) => only.test(g.id))
        .map((g) => {
          const stops = g.stops.map(([o, color, a], i) => <Stop key={i} offset={o} stopColor={color} stopOpacity={a} />)
          return g.line ? (
            <LinearGradient key={g.id} id={`${id}-${g.id}`} x1={g.line[0]} y1={g.line[1]} x2={g.line[2]} y2={g.line[3]}>
              {stops}
            </LinearGradient>
          ) : (
            <RadialGradient key={g.id} id={`${id}-${g.id}`} cx={g.disc?.[0]} cy={g.disc?.[1]} r={g.disc?.[2]}>
              {stops}
            </RadialGradient>
          )
        })}
    </Defs>
  )
}

/**
 * One ring of the lotus's petals: pearl under two sheens of its own, gold at its middle under a milky veil,
 * shaded where the ring inside lies over its root, creased, lit at its tip, edged; the outermost glass, the
 * heart's coral. Coming out from under the ring inside it in its step (the heart's stay).
 */
function LotusRing({
  id,
  ring,
  look,
  size,
  tiny,
  compact,
  growing,
  at,
  still,
}: {
  id: string
  ring: mark.LotusRing
  look: mark.LotusPalette
  size: number
  tiny: boolean
  compact: boolean
  growing: number
  at: SharedValue<number>
  still: boolean
}) {
  const { step, tuck, kind } = ring
  const style = useAnimatedStyle(() => {
    if (still || !step) return { opacity: 1, transform: [{ rotate: '0deg' }, { scale: 1 }] }
    const r = mark.lotusRingAt(growing, step, at.value)
    return {
      opacity: r.opacity,
      transform: [{ rotate: `${mark.LOTUS_TUCK.lean * (1 - r.out)}deg` }, { scale: tuck + (1 - tuck) * r.out }],
    }
  })
  const fill = (g: string) => `url(#${id}-${g})`
  const sheen = kind === 'glass' ? 0.6 : 1
  const defsOnly = compact
    ? kind === 'core'
      ? LOTUS_CORE_COMPACT
      : kind === 'glass'
        ? LOTUS_GLASS_COMPACT
        : LOTUS_PETAL_COMPACT
    : kind === 'core'
      ? LOTUS_CORE
      : LOTUS_PETAL
  return (
    <Animated.View style={[{ position: 'absolute', width: size, height: size }, style]}>
      <Svg width={size} height={size} viewBox={`0 0 ${V} ${V}`}>
        <LotusDefs id={id} look={look} only={defsOnly} />
        {ring.petals.map((petal, i) => (
          <G
            key={i}
            transform={`translate(${C} ${C}) rotate(${petal.angle.toFixed(2)}) translate(0 ${-ring.base}) rotate(${petal.lean.toFixed(2)}) scale(${petal.sx.toFixed(3)} ${petal.sy.toFixed(3)})`}
          >
            {kind === 'core' ? (
              <>
                <Path d={ring.path} fill={fill('core')} />
                {!compact && <Path d={ring.path} fill={fill('fold')} />}
                <Path
                  d={ring.path}
                  fill="none"
                  stroke={look.coreEdge}
                  strokeWidth={tiny ? 6 : 2.4}
                  strokeLinejoin="round"
                />
              </>
            ) : compact ? (
              <>
                <Path
                  d={ring.path}
                  fill={fill(kind === 'glass' ? 'glass' : 'pearl')}
                  opacity={kind === 'half' ? 0.82 : 1}
                />
                <Path
                  d={ring.path}
                  fill="none"
                  stroke={kind === 'glass' ? look.glassEdge[1] : look.edge[1]}
                  strokeWidth={kind === 'glass' ? 6 : tiny ? 9 : 7}
                  strokeLinejoin="round"
                  opacity={kind === 'glass' ? 0.9 : 1}
                />
              </>
            ) : (
              <>
                <Path
                  d={ring.path}
                  fill={fill(kind === 'glass' ? 'glass' : 'pearl')}
                  opacity={kind === 'half' ? 0.82 : 1}
                />
                <Path d={ring.path} fill={fill(`x${petal.sheen[0]}`)} opacity={sheen} />
                <Path d={ring.path} fill={fill(`y${petal.sheen[1]}`)} opacity={sheen} />
                {kind !== 'glass' && <Path d={ring.path} fill={fill('gold')} />}
                <Path d={ring.path} fill="#fff" opacity={kind === 'glass' ? 0.1 : 0.16} />
                {kind !== 'glass' && <Path d={ring.path} fill={fill('occl')} />}
                <Path d={ring.path} fill={fill('fold')} opacity={kind === 'glass' ? 0.55 : 0.8} />
                <Path d={ring.path} fill={fill('tip')} opacity={kind === 'glass' ? 0.7 : 1} />
                <Path
                  d={ring.path}
                  fill="none"
                  stroke={fill(kind === 'glass' ? 'glass-edge' : 'edge')}
                  strokeWidth={kind === 'glass' ? 6 : tiny ? 9 : 7}
                  strokeLinejoin="round"
                  opacity={kind === 'glass' ? 0.9 : 1}
                />
              </>
            )}
          </G>
        ))}
      </Svg>
    </Animated.View>
  )
}
