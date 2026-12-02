// Aries's mark made small, for "the agent is at work": the app icon's magic
// circle itself (desktop's shell/Mark.tsx, assets/app-icon/gen_icon.py),
// scaled to fill its square. Its two rings with the runes written between
// them, the rings turning one way and the runes the other; the eight-pointed
// star {8/3}, its points on the inner ring, drawn in its one stroke, held
// and let go; the octagon at its heart and the fine dashed ring around it.
// Its lines grow thicker the smaller it is drawn (an optical size), so it
// stays a drawing at 16px. The Mac app draws it in SVG with CSS, the phone
// in react-native-svg with Reanimated, from these paths and timings.

/** The drawing's square side (viewBox 0 0 1024 1024). */
export const MARK_VIEW = 1024
const C = MARK_VIEW / 2
/** The icon's drawing (its outer ring at 350) grown to fill the square, its glow still inside it. */
const S = 1.28

const pol = (r: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180
  return [C + r * Math.cos(a), C + r * Math.sin(a)]
}
const at = (p: [number, number]) => p.map((v) => v.toFixed(1)).join(',')
/** A circle as a path, from its left, clockwise (the runes are written along it). */
export const circlePath = (r: number) => `M${C - r},${C} a${r},${r} 0 1,1 ${2 * r},0 a${r},${r} 0 1,1 ${-2 * r},0`

export const OUTER_R = 350 * S
export const INNER_R = 300 * S
/** Where the runes are written: between the two rings. */
export const RUNES_R = 325 * S
export const RUNES_PATH = circlePath(RUNES_R)
/** The fine dashed ring around the octagon. */
export const DASHED_R = 170 * S
export const DASHED_DASH = (() => {
  const step = (2 * Math.PI * DASHED_R) / 24
  return `${(step * 0.45).toFixed(1)} ${(step * 0.55).toFixed(1)}`
})()

const STAR_R = 300 * S
const POINTS = Array.from({ length: 8 }, (_, i) => pol(STAR_R, -90 + i * 45))
/** {8/3}: from the top, every third of the eight points, in one stroke; its points on the inner ring. */
export const STAR = 'M' + Array.from({ length: 9 }, (_, i) => at(POINTS[(i * 3) % 8])).join(' L')
/** The star's length: eight chords, each 2·r·sin(67.5°). */
export const STAR_LENGTH = Math.ceil(8 * 2 * STAR_R * Math.sin((67.5 * Math.PI) / 180))

/** The octagon at the star's heart. */
export const OCTAGON =
  'M' + Array.from({ length: 8 }, (_, i) => at(pol(150 * S, -90 + 22.5 + i * 45))).join(' L') + ' Z'

/** The runes, as the icon has them. */
export const RUNES = '</>  { }  λ  ⌘  0 1  ⟨ ⟩  ;  #  ∑  ⋯  =>  0 1 1  { }  </>  λ  ⌘  ;  #  ∑  =>  '.repeat(2)
export const RUNES_SPACING = 8

/** Each line's width when drawn large; `weightAt` thickens them for small sizes. */
export const WIDTHS = { outer: 30, inner: 14, star: 20, octagon: 12, dashed: 8 } as const
/** How much each line's opacity is, as the icon draws them. */
export const OPACITY = { inner: 0.7, dashed: 0.65, octagon: 0.8, runes: 0.85 } as const
/** The glow: under each line the same line wider and faint (a filter neither SVG renderer shares). */
export const HALO = { extra: 48, opacity: 0.14 } as const

/** The icon's neon, for a dark ground: its lines' gradient (top left to bottom right) and the runes' colour. */
export const NEON = ['#ffe6d3', '#f6a073', '#e06a40'] as const
export const NEON_RUNES = '#ffd2b4'

const WEIGHTS: [number, number][] = [
  [16, 2.4],
  [20, 2],
  [24, 1.7],
  [48, 1.25],
  [96, 1],
]
/** How much thicker the lines are at `px` (2.4× at 16px, as drawn large from 96px). */
export function weightAt(px: number): number {
  if (px <= WEIGHTS[0][0]) return WEIGHTS[0][1]
  for (let i = 1; i < WEIGHTS.length; i++) {
    const [x1, y1] = WEIGHTS[i]
    if (px <= x1) {
      const [x0, y0] = WEIGHTS[i - 1]
      return y0 + ((y1 - y0) * (px - x0)) / (x1 - x0)
    }
  }
  return 1
}
/** The runes' size at a line weight: a little larger when small, a texture there rather than letters. */
export const runesSize = (weight: number) => 41 + (weight - 1) * 8

/** How it moves (ms), as the icon: the rings turn, the runes and the dashed ring the other way, the star is cast. */
export const MARK_TIMING = { rings: 14000, runes: 22000, dashed: 30000, cast: 3200 } as const
/** The cast, as fractions of its cycle: drawn by `DRAWN`, held to `HELD`, gone by its end. */
export const CAST = { drawn: 0.45, held: 0.7 } as const

/** cubic-bezier(.65, 0, .35, 1), the Mac's easing, at `x` (a worklet: the phone runs it on the UI thread). */
export function ease(x: number): number {
  'worklet'
  const cx = 1.95
  const bx = -2.85
  const ax = 1.9
  const cy = 0
  const by = 3
  const ay = -2
  let t = x
  for (let i = 0; i < 8; i++) {
    const e = ((ax * t + bx) * t + cx) * t - x
    const d = (3 * ax * t + 2 * bx) * t + cx
    if (Math.abs(e) < 1e-6 || d === 0) break
    t -= e / d
  }
  t = Math.min(1, Math.max(0, t))
  return ((ay * t + by) * t + cy) * t
}

/** The star at `p` (0..1) of its cast: how much of it is drawn, and how much it shows. */
export function castAt(p: number): { drawn: number; opacity: number } {
  'worklet'
  const drawn = p < CAST.drawn ? ease(p / CAST.drawn) : 1
  const opacity = p <= CAST.held ? 1 : 1 - ease((p - CAST.held) / (1 - CAST.held))
  return { drawn, opacity }
}
