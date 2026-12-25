// Aries's mark: the app icon (assets/app-icon/gen_icon.py, the same
// geometry), drawn here so it is sharp at every size and can move. It is the
// picked icon's (Settings › App icon) mark on its backdrop, WorkingMark's
// drawing of it: the app's own is the horns, which grow. Ember's is drawn
// here, glow and all, the magic circle. Still, it is the icon. Loading
// (`animate`), the circle is cast: the outer
// rings turn one way, the runes the other, the star is drawn in its one
// stroke, held, and let go, again. Reduced motion shows it still.

import { type CSSProperties, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AppIconId } from '@aries/core/appIcons'
import * as small from '@aries/core/mark'
import * as ascii from '@aries/core/markAscii'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'
import { darkQuery } from '@/features/terminal/xtermTheme'

const C = 512
const pol = (r: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180
  return [C + r * Math.cos(a), C + r * Math.sin(a)]
}
const circle = (r: number) => `M${C - r},${C} a${r},${r} 0 1,1 ${2 * r},0 a${r},${r} 0 1,1 ${-2 * r},0`
const points = Array.from({ length: 8 }, (_, i) => pol(300, -90 + i * 45))
/** {8/3}: from the top, every third of eight points, in one stroke. */
const STAR =
  'M' + Array.from({ length: 9 }, (_, i) => points[(i * 3) % 8].map((v) => v.toFixed(1)).join(',')).join(' L')
const OCTAGON =
  'M' +
  Array.from({ length: 8 }, (_, i) =>
    pol(150, -90 + 22.5 + i * 45)
      .map((v) => v.toFixed(1))
      .join(','),
  ).join(' L') +
  ' Z'
const RUNES = small.RUNES
const RINGS = `${circle(350)} ${circle(318)} ${circle(170)}`

export function Mark({ size = 72, animate = false }: { size?: number; animate?: boolean }) {
  const icon = useSettings((s) => s.appIcon)
  if (icon !== 'ember') return <IconMark icon={icon} size={size} animate={animate} />
  return <EmberMark size={size} animate={animate} />
}

/** Another icon's mark, as the icon: its backdrop, its drawing on it. */
function IconMark({ icon, size, animate }: { icon: AppIconId; size: number; animate: boolean }) {
  const {
    motif,
    tile: [c0, c1, c2],
  } = small.markLook(icon)
  const horns = motif === 'horns'
  return (
    <div
      className="relative flex shrink-0 items-center justify-center overflow-hidden shadow-lg"
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.24,
        background: horns
          ? `linear-gradient(${c0}, ${c1}, ${c2})`
          : `radial-gradient(85% 85% at 50% 45%, ${c0} 0%, ${c1} 60%, ${c2} 100%)`,
      }}
      data-testid="mark"
      data-animate={animate || undefined}
      aria-hidden
    >
      <WorkingMark
        icon={icon}
        ground={small.tileIsDark(icon) ? 'dark' : 'light'}
        still={!animate}
        className={horns ? 'size-[72%] translate-y-[2.5%]' : 'size-[76%]'}
      />
    </div>
  )
}

function EmberMark({ size, animate }: { size: number; animate: boolean }) {
  // Ids of its own: two marks on a page must not share gradients.
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const neon = `url(#${id}-neon)`
  return (
    <div
      className="relative shrink-0 overflow-hidden shadow-lg"
      style={{ width: size, height: size, borderRadius: size * 0.24 }}
      data-testid="mark"
      data-animate={animate || undefined}
      aria-hidden
    >
      <svg viewBox="0 0 1024 1024" className={animate ? 'mark-cast size-full' : 'size-full'}>
        <defs>
          <radialGradient id={`${id}-bg`} cx=".5" cy=".45" r=".85">
            <stop offset="0" stopColor="#1d1514" />
            <stop offset=".6" stopColor="#0d0a0a" />
            <stop offset="1" stopColor="#050404" />
          </radialGradient>
          <linearGradient id={`${id}-neon`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ffe6d3" />
            <stop offset=".5" stopColor="#f6a073" />
            <stop offset="1" stopColor="#e06a40" />
          </linearGradient>
          <filter id={`${id}-b5`} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="5" />
          </filter>
          <filter id={`${id}-b18`} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="18" />
          </filter>
          <filter id={`${id}-b90`} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="90" />
          </filter>
          <path id={`${id}-runes`} d={circle(325)} />
        </defs>
        <rect width="1024" height="1024" fill={`url(#${id}-bg)`} />
        <circle cx={C} cy={C} r="330" fill="#e2683f" opacity=".22" filter={`url(#${id}-b90)`} />
        {/* The glow: the rings still, the star drawn with the line it lights. */}
        <g fill="none" stroke={neon} strokeLinejoin="round">
          <path d={RINGS} strokeWidth="26" opacity=".45" filter={`url(#${id}-b18)`} />
          <g opacity=".45">
            <path d={STAR} className="mark-star" strokeWidth="26" filter={`url(#${id}-b18)`} />
          </g>
          <path d={RINGS} strokeWidth="9" opacity=".8" filter={`url(#${id}-b5)`} />
          <g opacity=".8">
            <path d={STAR} className="mark-star" strokeWidth="9" filter={`url(#${id}-b5)`} />
          </g>
        </g>
        <g className="mark-turn" fill="none" stroke={neon}>
          <path d={circle(350)} strokeWidth="7" />
          <path d={circle(300)} strokeWidth="3" opacity=".7" />
        </g>
        <g className="mark-turn-back">
          <text
            fontFamily="SF Mono, Menlo, monospace"
            fontSize="30"
            fontWeight="600"
            fill="#ffd2b4"
            letterSpacing="6"
            opacity=".85"
          >
            <textPath href={`#${id}-runes`}>{RUNES}</textPath>
          </text>
        </g>
        <path
          d={STAR}
          className="mark-star"
          fill="none"
          stroke={neon}
          strokeWidth="9"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <path
          d={circle(170)}
          className="mark-turn-back slow"
          fill="none"
          stroke={neon}
          strokeWidth="4"
          opacity=".65"
          strokeDasharray={animate ? '14 18' : undefined}
        />
        <path d={OCTAGON} fill="none" stroke={neon} strokeWidth="5" opacity=".8" />
      </svg>
    </div>
  )
}

/**
 * The mark made small, for waiting: an agent at work (the live line under a
 * running conversation) and whatever the app loads. The Dock icon's own
 * (Settings › App icon): the horns, growing from the foot in to their tips, held, gone the same way, again; for
 * Synthwave, Ember and Ivory the magic circle, the rings turning, the runes
 * between them the other way, the star cast in its one stroke, held, let go,
 * again; for the slime icons it as goo, wobbling, dripping; for Inky
 * the pet, hopping; for the lotus its rings of petals, growing from the heart; for the suspenders
 * whoever wears them, from behind, typed out in a console's characters, dancing. In the icon's
 * colours: its neon's deeper stops on a light ground, its neon on a dark one. A colour in `className`
 * paints it the horns, or for any other icon the circle, in that colour. Sized by `className` (16px by
 * default), its lines thicker the smaller it is. Still where motion is
 * reduced. Its paths and timings are `@aries/core/mark`'s, as the phone's.
 */
export function WorkingMark({
  className,
  label,
  icon: given,
  ground,
  still,
}: {
  className?: string
  label?: string
  /** Whose mark (the icon in use by default). */
  icon?: AppIconId
  /** The ground it is drawn on, when not the window's (the icon's own backdrop). */
  ground?: 'dark' | 'light'
  /** Not moving: the icon as it is. */
  still?: boolean
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const ref = useRef<SVGSVGElement>(null)
  const [px, setPx] = useState(16)
  const inUse = useSettings((s) => s.appIcon)
  const prefersDark = useSyncExternalStore(subscribeDark, () => darkQuery.matches)
  useLayoutEffect(() => {
    const w = ref.current?.getBoundingClientRect().width
    if (w) setPx(w)
  }, [className])
  const classes = cn('mark-working size-4 shrink-0 overflow-visible text-primary', className)
  // Its own colours only in the accent's place; given a colour, the horns or the circle in it.
  const themed = classes.split(/\s+/).includes('text-primary')
  const look = small.markLook(given ?? inUse)
  const motif = themed || look.motif === 'horns' ? look.motif : 'circle'
  const style: Record<string, string | number> = { ['--star']: small.STAR_LENGTH }
  let lookAttr: string | undefined
  if (themed && ground) {
    const p = ground === 'dark' ? look.dark : (look.light ?? look.dark)
    Object.assign(style, {
      '--mark-0': p.lines[0],
      '--mark-1': p.lines[1],
      '--mark-2': p.lines[2],
      '--mark-runes': p.runes,
    })
  } else if (themed && look.light) {
    // styles.css takes the dark ones on a dark ground.
    lookAttr = 'icon'
    Object.assign(style, {
      '--look-0': look.light.lines[0],
      '--look-1': look.light.lines[1],
      '--look-2': look.light.lines[2],
      '--look-runes': look.light.runes,
      '--look-dark-0': look.dark.lines[0],
      '--look-dark-1': look.dark.lines[1],
      '--look-dark-2': look.dark.lines[2],
      '--look-dark-runes': look.dark.runes,
    })
  }
  const m = small.weightAt(px)
  const paint = `url(#${id}-paint)`
  return (
    <svg
      ref={ref}
      viewBox={`0 0 ${small.MARK_VIEW} ${small.MARK_VIEW}`}
      className={cn(classes, still && 'mark-still')}
      style={style as CSSProperties}
      data-testid="working-mark"
      data-look={lookAttr}
      data-motif={motif}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <defs>
        {/* The accent, or the icon's colours (styles.css sets --mark-0..2; on a dark ground its neon). */}
        <linearGradient id={`${id}-paint`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--mark-0, currentColor)' }} />
          <stop offset=".5" style={{ stopColor: 'var(--mark-1, currentColor)' }} />
          <stop offset="1" style={{ stopColor: 'var(--mark-2, currentColor)' }} />
        </linearGradient>
        <path id={`${id}-runes`} d={small.RUNES_PATH} />
      </defs>
      {motif === 'horns' ? (
        <HornsDrawing id={id} paint={paint} px={px} />
      ) : motif === 'goo' ? (
        <GooDrawing paint={paint} m={m} />
      ) : motif === 'jelly' ? (
        <JellyDrawing id={id} m={m} />
      ) : motif === 'lotus' ? (
        <LotusDrawing id={id} px={px} dark={ground ? ground === 'dark' : prefersDark} />
      ) : motif === 'sway' ? (
        <SwayDrawing dark={ground ? ground === 'dark' : prefersDark} still={!!still} px={px} />
      ) : (
        <CircleDrawing id={id} paint={paint} m={m} />
      )}
    </svg>
  )
}

/** The horns, faint, and over them the same growing: a line drawn along their middles, seen only inside them. */
function HornsDrawing({ id, paint, px }: { id: string; paint: string; px: number }) {
  const horns = small.hornsAt(px)
  return (
    <>
      <clipPath id={`${id}-horns`}>
        <path d={horns} />
      </clipPath>
      <path d={horns} fill={paint} opacity={small.HORNS_GHOST} />
      <g
        clipPath={`url(#${id}-horns)`}
        fill="none"
        stroke={paint}
        strokeDasharray={small.HORNS_DASH}
        style={{ ['--horns' as string]: small.HORNS_LENGTH } as CSSProperties}
      >
        <path className="mark-horns" d={small.HORNS_BODY} strokeWidth={small.HORNS_BRUSH.body} />
        <path className="mark-horns" d={small.HORNS_LINE} strokeWidth={small.HORNS_BRUSH.line} />
      </g>
    </>
  )
}

function CircleDrawing({ id, paint, m }: { id: string; paint: string; m: number }) {
  const W = small.WIDTHS
  const halo = (w: number) => w * m + small.HALO.extra
  const c = small.MARK_VIEW / 2
  return (
    <>
      <g fill="none" stroke={paint} strokeLinejoin="round" strokeLinecap="round">
        <g className="mark-working-rings">
          <circle cx={c} cy={c} r={small.OUTER_R} strokeWidth={halo(W.outer)} opacity={small.HALO.opacity} />
          <circle cx={c} cy={c} r={small.OUTER_R} strokeWidth={W.outer * m} />
          <circle cx={c} cy={c} r={small.INNER_R} strokeWidth={W.inner * m} opacity={small.OPACITY.inner} />
        </g>
        <circle
          className="mark-working-dashed"
          cx={c}
          cy={c}
          r={small.DASHED_R}
          strokeWidth={W.dashed * m}
          strokeDasharray={small.DASHED_DASH}
          strokeLinecap="butt"
          opacity={small.OPACITY.dashed}
        />
        <path d={small.OCTAGON} strokeWidth={halo(W.octagon)} opacity={small.HALO.opacity * small.OPACITY.octagon} />
        <path d={small.OCTAGON} strokeWidth={W.octagon * m} opacity={small.OPACITY.octagon} />
        <g opacity={small.HALO.opacity}>
          <path className="mark-working-star" d={small.STAR} strokeWidth={halo(W.star)} />
        </g>
        <path className="mark-working-star" d={small.STAR} strokeWidth={W.star * m} />
      </g>
      <g className="mark-working-runes">
        <text
          fontFamily="SF Mono, Menlo, monospace"
          fontSize={small.runesSize(m)}
          fontWeight={700}
          letterSpacing={small.RUNES_SPACING}
          opacity={small.OPACITY.runes}
          style={{ fill: 'var(--mark-runes, currentColor)' }}
        >
          <textPath href={`#${id}-runes`}>{small.RUNES}</textPath>
        </text>
      </g>
    </>
  )
}

/** The circle as goo (Slime, Jelly): fat, glossy, wobbling, the star cast in it, drips stretching and letting go. */
function GooDrawing({ paint, m }: { paint: string; m: number }) {
  const GW = small.GOO_WIDTHS
  const cycle = small.GOO_TIMING.drip
  return (
    <g className="mark-goo" fill={paint} stroke={paint}>
      {small.DRIPS.map((d) => {
        const [x, top] = small.dripTop(d)
        const r = small.dropR(d)
        const vars = {
          animationDelay: `${-d.phase * cycle}ms`,
          ['--rise' as string]: `${(-(1 - small.DRIP.rest) * (d.length + 10)).toFixed(1)}px`,
        } as CSSProperties
        return (
          <g key={d.angle} stroke="none">
            <path className="mark-goo-tongue" d={small.dripPath(d, 1)} style={vars} />
            <circle className="mark-goo-drop" cx={x} cy={top + d.length + 10 + r * 0.7} r={r} style={vars} />
          </g>
        )
      })}
      <g fill="none">
        <path d={small.gooCircle(small.GOO_OUTER_R)} strokeWidth={GW.outer * Math.min(m, 1.6)} />
        <path d={small.gooCircle(small.GOO_INNER_R)} strokeWidth={GW.inner * m} opacity={0.85} />
        <path
          className="mark-goo-star"
          d={small.GOO_STAR}
          strokeWidth={GW.star * m}
          strokeLinejoin="round"
          strokeLinecap="round"
          style={{ ['--star' as string]: small.GOO_STAR_LENGTH } as CSSProperties}
        />
        <path d={small.GOO_GLOSS} stroke="#fff" strokeWidth={10 * m} strokeLinecap="round" opacity={0.8} />
      </g>
    </g>
  )
}

/** Inky: the pet as dark glass jelly, hopping in place, its shadow shrinking under it, the sparks twinkling. */
function JellyDrawing({ id, m }: { id: string; m: number }) {
  const c = small.MARK_VIEW / 2
  return (
    <>
      <defs>
        <radialGradient id={`${id}-shadow`}>
          <stop offset="0" stopColor="#000" stopOpacity=".45" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-fill`} cx=".5" cy=".78" r=".75">
          <stop offset="0" stopColor="#5a3a4e" />
          <stop offset=".45" stopColor="#2a1b2c" />
          <stop offset="1" stopColor="#140d17" />
        </radialGradient>
        <linearGradient id={`${id}-bounce`} x1="0" y1="0" x2="0" y2="1">
          <stop offset=".55" stopColor="#ffb98f" stopOpacity="0" />
          <stop offset="1" stopColor="#ffb98f" stopOpacity=".45" />
        </linearGradient>
        <radialGradient id={`${id}-sheen`}>
          <stop offset="0" stopColor="#fff" stopOpacity=".35" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse
        className="mark-jelly-shadow"
        cx={c}
        cy={small.JELLY_FOOT + 6}
        rx={340}
        ry={60}
        fill={`url(#${id}-shadow)`}
      />
      <g className="mark-jelly-hop">
        <g transform={small.JELLY_TRANSFORM}>
          <path d={small.JELLY} fill={`url(#${id}-fill)`} />
          <path d={small.JELLY} fill={`url(#${id}-bounce)`} />
          <ellipse cx={490} cy={380} rx={210} ry={120} fill={`url(#${id}-sheen)`} />
          <ellipse cx={372} cy={648} rx={44} ry={24} fill="#ff7a6a" opacity={0.55} />
          <ellipse cx={652} cy={648} rx={44} ry={24} fill="#ff7a6a" opacity={0.55} />
          <path d={small.JELLY_FACE} fill="none" stroke="#ffe6d3" strokeWidth={22 * m} strokeLinecap="round" />
          <path d={small.JELLY} fill="none" stroke="#ffb98f" strokeWidth={6 * m} opacity={0.55} />
          <path
            d={small.JELLY_SPEC}
            fill="none"
            stroke="#fff"
            strokeWidth={28 * m}
            strokeLinecap="round"
            opacity={0.75}
          />
          <ellipse cx={662} cy={380} rx={22} ry={14} transform="rotate(35 662 380)" fill="#fff" opacity={0.85} />
        </g>
      </g>
      <g className="mark-jelly-sparks" transform={small.JELLY_TRANSFORM}>
        <path d={small.JELLY_SPARKS} style={{ fill: 'var(--mark-runes, currentColor)' }} />
      </g>
    </>
  )
}

/** Whether less motion is asked for: by the system, or of the page (`html[data-motion]`). */
const lessMotion: MediaQueryList =
  typeof window === 'undefined'
    ? ({ matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList)
    : window.matchMedia('(prefers-reduced-motion: reduce)')
const subscribeMotion = (onChange: () => void) => {
  lessMotion.addEventListener('change', onChange)
  return () => lessMotion.removeEventListener('change', onChange)
}
const motionReduced = () => lessMotion.matches || document.documentElement.dataset.motion === 'reduced'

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

/**
 * The suspenders' mark, typed out: whoever wears them in a console's characters, from behind (the hair
 * '@', the top the code it runs, the Y of the straps in bold slashes, the legs' own slants, the shoes
 * '=', a ball by them), dancing the trainee clip's green-screen loop a frame at a time, as the GIF does:
 * on one leg; down wide, the hair whipped; the deep squat, the top thrown right and left, the right strap
 * slipping off; up, the hair whipped again; down once more and a hop back onto one leg (@aries/core's
 * markAscii, from mark's danceAt). Still (or where less motion is asked for) it stands, typed out. Each
 * row is stretched across the square, so it is the same in any monospace font. Small (under
 * ASCII_TYPED_MIN, a character well under a pixel and only a faint grey), each cell is a block instead.
 */
function SwayDrawing({ dark, still, px }: { dark: boolean; still: boolean; px: number }) {
  const reduced = useSyncExternalStore(subscribeMotion, motionReduced)
  const moving = !still && !reduced
  const tick = useSyncExternalStore(moving ? typing.subscribe : typingStill, moving ? typing.now : () => -1)
  const frame = tick < 0 ? ascii.asciiRest() : ascii.asciiDanceAt(tick)
  if (px < ascii.ASCII_TYPED_MIN) {
    const ink = ascii.ASCII_BLOCK_INK[dark ? 'dark' : 'light']
    return (
      <g>
        {ascii.asciiBlocks(frame).map((b) => (
          <path key={b.part} d={b.d} fill={ink[b.part]} />
        ))}
      </g>
    )
  }
  const ink = ascii.ASCII_INK[dark ? 'dark' : 'light']
  const h = small.MARK_VIEW / ascii.ASCII_GRID.rows
  return (
    <g fontFamily="Menlo, ui-monospace, SFMono-Regular, monospace" fontSize={h * 0.98} style={{ whiteSpace: 'pre' }}>
      {frame.runs.map((runs, r) =>
        runs.length === 1 && runs[0].part === ' ' ? null : (
          <text
            key={r}
            x={0}
            y={(r + 0.78) * h}
            textLength={small.MARK_VIEW}
            lengthAdjust="spacingAndGlyphs"
            xmlSpace="preserve"
          >
            {runs.map((run, k) =>
              run.part === ' ' ? (
                <tspan key={k}>{run.text}</tspan>
              ) : (
                <tspan
                  key={k}
                  fill={ink[run.part]}
                  fontWeight={run.part === 'strap' || run.part === 'shoe' ? 700 : undefined}
                >
                  {run.text}
                </tspan>
              ),
            )}
          </text>
        ),
      )}
    </g>
  )
}

/** Whether the window is dark (the lotus is drawn in ink on a light one). */
const subscribeDark = (onChange: () => void) => {
  darkQuery.addEventListener('change', onChange)
  return () => darkQuery.removeEventListener('change', onChange)
}

/** The growing's two easings: out past its place and settling (lotusRingAt's overshoot), and back in. */
const LOTUS_OUT = `cubic-bezier(0.3333, ${((small.LOTUS_OVERSHOOT + 3) / 3).toFixed(4)}, 0.6667, 1)`
const LOTUS_BACK = 'cubic-bezier(0.65, 0, 0.35, 1)'

/**
 * The growing as CSS, from @aries/core/mark's times: each ring's petals sliding out from under the ring
 * inside it (`…-slide`), the ring leaning into place and showing (`…-lean`), the light behind growing
 * with them (`…-light`). Only where motion is not reduced; still, everything is in its place.
 */
function lotusCss(tier: 'small' | 'full'): string {
  const flower = small.LOTUS[tier]
  const times = small.lotusTimes(flower.growing)
  const at = (ms: number) => `${((ms / times.cycle) * 100).toFixed(3)}%`
  const run = (name: string) => `animation:${name} ${times.cycle}ms linear infinite`
  const T = small.LOTUS_TUCK
  let css = ''
  for (const ring of flower.rings) {
    if (!ring.step) continue
    const name = `mark-lotus-${tier}-${ring.step}`
    const t = small.lotusRingTimes(flower.growing, ring.step)
    const tucked = `transform:translateY(${(T.slide * ring.length - (1 - T.scale) * ring.base).toFixed(1)}px) scale(${T.scale})`
    const placed = 'transform:translateY(0) scale(1)'
    css +=
      `@keyframes ${name}-slide{0%,${at(t.from)}{${tucked};animation-timing-function:${LOTUS_OUT}}` +
      `${at(t.out)}{${placed}}${at(t.back)}{${placed};animation-timing-function:${LOTUS_BACK}}` +
      `${at(t.gone)},100%{${tucked}}}`
    const shown = at(t.from + small.LOTUS_FADE.in * small.LOTUS_GROW.grow)
    const going = at(t.back + small.LOTUS_FADE.out * small.LOTUS_GROW.retract)
    css +=
      `@keyframes ${name}-lean{0%,${at(t.from)}{transform:rotate(${T.lean}deg);opacity:0;animation-timing-function:${LOTUS_OUT}}` +
      `${shown}{opacity:1}${at(t.out)}{transform:rotate(0deg)}` +
      `${at(t.back)}{transform:rotate(0deg);opacity:1;animation-timing-function:${LOTUS_BACK}}` +
      `${going}{opacity:1;animation-timing-function:linear}` +
      `${at(t.gone)},100%{transform:rotate(${T.lean}deg);opacity:0}}`
    css += `.${name}{${run(`${name}-lean`)}}.${name} .mark-lotus-petal{${run(`${name}-slide`)}}`
  }
  const L = small.LOTUS_LIGHT
  const light = (g: number) =>
    `opacity:${(L.dim + (1 - L.dim) * g).toFixed(3)};transform:scale(${(L.small + (1 - L.small) * g).toFixed(3)})`
  const name = `mark-lotus-${tier}-light`
  css +=
    `@keyframes ${name}{0%,${at(small.LOTUS_GROW.first)}{${light(0)}}${at(times.grown)}{${light(L.grown)}}` +
    `${at(times.held)}{${light(1)};animation-timing-function:${LOTUS_BACK}}${at(times.gone)},100%{${light(0)}}}` +
    `.${name}{${run(name)}}`
  return `@media (prefers-reduced-motion:no-preference){${css}}`
}

/** The growing's CSS, in the page once (its keyframes are worked out from the shared times, not written by hand). */
let lotusStyled = false
function useLotusStyles() {
  useLayoutEffect(() => {
    if (lotusStyled) return
    lotusStyled = true
    const style = document.createElement('style')
    style.dataset.mark = 'lotus'
    style.textContent = lotusCss('small') + lotusCss('full')
    document.head.append(style)
  }, [])
}

/**
 * The lotus, growing: the coral heart stays; each ring of petals slides out from under the ring inside
 * it, a step after it, the light behind growing with them; held; then drawn back under, the outermost
 * first; again (@aries/core/mark's lotusRingAt, lotusLightAt). The heart beats. Still, it is full grown.
 * Drawn small (under LOTUS_SMALL_BELOW px) it is fewer, larger petals, without the finer light.
 */
function LotusDrawing({ id, px, dark }: { id: string; px: number; dark: boolean }) {
  useLotusStyles()
  const c = small.MARK_VIEW / 2
  const tier = px < small.LOTUS_SMALL_BELOW ? 'small' : 'full'
  const tiny = tier === 'small'
  const flower = small.LOTUS[tier]
  const look = small.lotusPalette(dark)
  const paint = (g: string) => `url(#${id}-${g})`
  return (
    <>
      <defs>
        {small.lotusGradients(look).map((g) => {
          const stops = g.stops.map(([o, color, a], i) => <stop key={i} offset={o} stopColor={color} stopOpacity={a} />)
          return g.line ? (
            <linearGradient key={g.id} id={`${id}-${g.id}`} x1={g.line[0]} y1={g.line[1]} x2={g.line[2]} y2={g.line[3]}>
              {stops}
            </linearGradient>
          ) : (
            <radialGradient key={g.id} id={`${id}-${g.id}`} cx={g.disc?.[0]} cy={g.disc?.[1]} r={g.disc?.[2]}>
              {stops}
            </radialGradient>
          )
        })}
        {flower.rings.map((ring) => (
          <LotusPetalArt key={ring.index} id={id} ring={ring} look={look} tiny={tiny} />
        ))}
      </defs>
      <g className={`mark-lotus-light mark-lotus-${tier}-light`}>
        <circle cx={c} cy={c} r={small.LOTUS_HAZE_R.far} fill={paint('haze')} />
        <circle cx={c} cy={c} r={small.LOTUS_HAZE_R.near} fill={paint('haze2')} />
      </g>
      {flower.rings.map((ring) => {
        const shape = `#${id}-d${ring.index}`
        const sheen = ring.kind === 'glass' ? 0.6 : undefined
        return (
          <g key={ring.index} className={cn('mark-lotus-ring', ring.step > 0 && `mark-lotus-${tier}-${ring.step}`)}>
            <g
              style={tiny || ring.kind === 'glass' ? undefined : { filter: `drop-shadow(0 16px 16px ${look.shadow})` }}
            >
              {ring.petals.map((petal, i) => (
                <g key={i} transform={`translate(${c} ${c}) rotate(${petal.angle.toFixed(2)})`}>
                  <g className="mark-lotus-petal">
                    <g
                      transform={`translate(0 ${-ring.base}) rotate(${petal.lean.toFixed(2)}) scale(${petal.sx.toFixed(3)} ${petal.sy.toFixed(3)})`}
                    >
                      <use href={`#${id}-u${ring.index}`} />
                      {ring.kind !== 'core' && (
                        <>
                          <use href={shape} fill={paint(`x${petal.sheen[0]}`)} opacity={sheen} />
                          <use href={shape} fill={paint(`y${petal.sheen[1]}`)} opacity={sheen} />
                        </>
                      )}
                      <use href={`#${id}-o${ring.index}`} />
                    </g>
                  </g>
                </g>
              ))}
            </g>
          </g>
        )
      })}
      <g className="mark-lotus-heart">
        <circle cx={c} cy={c} r={small.LOTUS_HEART_R[tier]} fill={paint('heart')} />
      </g>
    </>
  )
}

/** How wide the light inside a petal's rim is (of its half-width), and how strong, from the widest in. */
const LOTUS_LIT = [
  [0.8, 0.08],
  [0.56, 0.1],
  [0.34, 0.13],
  [0.18, 0.17],
] as const

/**
 * One ring's petal, for its petals to use: its shape (`-d`), what is under its sheens (`-u`: its dark
 * contour, its pearl) and what is over them (`-o`: the gold at its middle, a milky veil, the shade of the
 * ring lying over its root, its crease, the light at its tip, the light inside its rim and a soft gloss
 * (frosted glass), its edge). The glass ring keeps only a sheen and a pale rim; the heart's are coral.
 */
function LotusPetalArt({
  id,
  ring,
  look,
  tiny,
}: {
  id: string
  ring: small.LotusRing
  look: small.LotusPalette
  tiny: boolean
}) {
  const shape = `#${id}-d${ring.index}`
  const fill = (g: string, opacity?: number) => <use href={shape} fill={`url(#${id}-${g})`} opacity={opacity} />
  const line = (stroke: string, width: number, opacity?: number) => (
    <use href={shape} fill="none" stroke={stroke} strokeWidth={width} strokeLinejoin="round" opacity={opacity} />
  )
  const veil = (opacity: number) => <use href={shape} fill="#fff" opacity={opacity} />
  const { kind, length: L, width: w } = ring
  const contour = !tiny && kind !== 'glass' && line(look.contour, 16, kind === 'core' ? 0.45 : 0.8)
  const lit = (k: number) =>
    !tiny && (
      <g clipPath={`url(#${id}-c${ring.index})`}>
        {LOTUS_LIT.map(([width, a]) => (
          <use
            key={width}
            href={shape}
            fill="none"
            stroke="#fff"
            strokeWidth={width * w}
            strokeLinejoin="round"
            opacity={a * k}
          />
        ))}
      </g>
    )
  const gloss = !tiny && <ellipse cx={-0.4 * w} cy={-0.5 * L} rx={0.34 * w} ry={0.25 * L} fill={`url(#${id}-gloss)`} />
  return (
    <>
      <path id={`${id}-d${ring.index}`} d={ring.path} />
      {!tiny && (
        <clipPath id={`${id}-c${ring.index}`}>
          <use href={shape} />
        </clipPath>
      )}
      <g id={`${id}-u${ring.index}`}>
        {contour}
        {kind === 'core'
          ? fill('core')
          : kind === 'glass'
            ? fill('glass')
            : fill('pearl', kind === 'half' ? 0.82 : undefined)}
      </g>
      <g id={`${id}-o${ring.index}`}>
        {kind === 'core' ? (
          <>
            {fill('fold')}
            {line(look.coreEdge, tiny ? 6 : 2.4)}
          </>
        ) : kind === 'glass' ? (
          <>
            {veil(0.1)}
            {fill('fold', 0.55)}
            {fill('tip', 0.7)}
            {lit(1.3)}
            {gloss}
            {line(`url(#${id}-glass-edge)`, 6, 0.9)}
          </>
        ) : (
          <>
            {fill('gold')}
            {veil(0.16)}
            {fill('occl')}
            {fill('fold', 0.8)}
            {fill('tip')}
            {lit(1)}
            {gloss}
            {line(`url(#${id}-edge)`, tiny ? 9 : 7)}
          </>
        )}
      </g>
    </>
  )
}
