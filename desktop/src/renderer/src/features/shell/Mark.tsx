// Aries's mark: the app icon's magic circle (assets/app-icon/gen_icon.py,
// the same geometry), drawn here so it is sharp at every size and can move.
// Still, it is the icon. Loading (`animate`), the circle is cast: the outer
// rings turn one way, the runes the other, the star is drawn in its one
// stroke, held, and let go, again. Reduced motion shows it still.

import { useId, useLayoutEffect, useRef, useState } from 'react'
import * as small from '@aries/core/mark'
import { cn } from '@/lib/utils'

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
 * running conversation) and whatever the app loads. The icon's magic circle
 * itself: the rings turn, the runes between them the other way, the star is
 * cast in its one stroke, held, let go, again. In the accent unless
 * `className` gives a colour; on a dark ground the accent is the icon's own
 * neon. Sized by `className` (16px by default), its lines thicker the smaller
 * it is. Still where motion is reduced. Its paths are `@aries/core/mark`'s,
 * as the phone's.
 */
export function WorkingMark({ className, label }: { className?: string; label?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const ref = useRef<SVGSVGElement>(null)
  const [px, setPx] = useState(16)
  useLayoutEffect(() => {
    const w = ref.current?.getBoundingClientRect().width
    if (w) setPx(w)
  }, [className])
  const m = small.weightAt(px)
  const W = small.WIDTHS
  const halo = (w: number) => w * m + small.HALO.extra
  const c = small.MARK_VIEW / 2
  const paint = `url(#${id}-paint)`
  return (
    <svg
      ref={ref}
      viewBox={`0 0 ${small.MARK_VIEW} ${small.MARK_VIEW}`}
      className={cn('mark-working size-4 shrink-0 overflow-visible text-primary', className)}
      style={{ ['--star' as string]: small.STAR_LENGTH }}
      data-testid="working-mark"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <defs>
        {/* The accent, or on a dark ground the icon's neon (styles.css sets --mark-0..2 there). */}
        <linearGradient id={`${id}-paint`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--mark-0, currentColor)' }} />
          <stop offset=".5" style={{ stopColor: 'var(--mark-1, currentColor)' }} />
          <stop offset="1" style={{ stopColor: 'var(--mark-2, currentColor)' }} />
        </linearGradient>
        <path id={`${id}-runes`} d={small.RUNES_PATH} />
      </defs>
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
    </svg>
  )
}
