// Aries's mark: the app icon's magic circle (assets/app-icon/gen_icon.py,
// the same geometry), drawn here so it is sharp at every size and can move.
// Still, it is the icon. Loading (`animate`), the circle is cast: the outer
// rings turn one way, the runes the other, the star is drawn in its one
// stroke, held, and let go, again. Reduced motion shows it still. With
// another icon picked (Settings › App icon) it is that icon's mark, on its
// backdrop: WorkingMark's drawing of it.

import { type CSSProperties, useId, useLayoutEffect, useRef, useState } from 'react'
import type { AppIconId } from '@aries/core/appIcons'
import * as small from '@aries/core/mark'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'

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
  const [c0, c1, c2] = small.markLook(icon).tile
  return (
    <div
      className="relative flex shrink-0 items-center justify-center overflow-hidden shadow-lg"
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.24,
        background: `radial-gradient(85% 85% at 50% 45%, ${c0} 0%, ${c1} 60%, ${c2} 100%)`,
      }}
      data-testid="mark"
      data-animate={animate || undefined}
      aria-hidden
    >
      <WorkingMark
        icon={icon}
        ground={small.tileIsDark(icon) ? 'dark' : 'light'}
        still={!animate}
        className="size-[76%]"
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
 * (Settings › App icon): the magic circle, the rings turning, the runes
 * between them the other way, the star cast in its one stroke, held, let go,
 * again; for the slime icons the circle as goo, wobbling, dripping; for Inky
 * the pet, hopping. In the icon's colours, the app's own icon's neon too (its
 * deeper stops on a light ground); on a dark ground each icon's neon. A colour in `className`
 * paints it the circle in that colour. Sized by `className` (16px by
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
  useLayoutEffect(() => {
    const w = ref.current?.getBoundingClientRect().width
    if (w) setPx(w)
  }, [className])
  const classes = cn('mark-working size-4 shrink-0 overflow-visible text-primary', className)
  // Its own colours only in the accent's place; given a colour, the circle in it.
  const themed = classes.split(/\s+/).includes('text-primary')
  const look = small.markLook(given ?? inUse)
  const motif = themed ? look.motif : 'circle'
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
      {motif === 'goo' ? (
        <GooDrawing paint={paint} m={m} />
      ) : motif === 'jelly' ? (
        <JellyDrawing id={id} m={m} />
      ) : (
        <CircleDrawing id={id} paint={paint} m={m} />
      )}
    </svg>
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
