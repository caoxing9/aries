// Aries's mark made small, for "the agent is at work": the app icon's magic
// circle itself (desktop's shell/Mark.tsx, assets/app-icon/gen_icon.py),
// scaled to fill its square. Its two rings with the runes written between
// them, the rings turning one way and the runes the other; the eight-pointed
// star {8/3}, its points on the inner ring, drawn in its one stroke, held
// and let go; the octagon at its heart and the fine dashed ring around it.
// Its lines grow thicker the smaller it is drawn (an optical size), so it
// stays a drawing at 16px. The Mac app draws it in SVG with CSS, the phone
// in react-native-svg with Reanimated, from these paths and timings.

import { type AppIconId, DEFAULT_APP_ICON } from './appIcons'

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

// ---- Each app icon its own mark ----
// Whoever picks an icon (Settings › App icon) sees its mark wait for them too:
// the circle in that icon's colours, as goo dripping for the slime ones, the
// pet hopping for Inky. The icon's colours are gen_icon.py's THEMES.

/** What the mark is drawn as: the circle, the circle as goo (dripping), the pet as jelly (hopping), or the lotus (growing). */
export type MarkMotif = 'circle' | 'goo' | 'jelly' | 'lotus'

/** Its lines' gradient (top left to bottom right) and the runes' ink. */
export interface MarkPalette {
  lines: readonly [string, string, string]
  runes: string
}

export interface MarkLook {
  motif: MarkMotif
  /** On a light ground; `null` the accent. */
  light: MarkPalette | null
  /** On a dark ground: the icon's own neon. */
  dark: MarkPalette
  /** The icon's backdrop (its radial gradient: centre, middle, edge), for the mark drawn as the icon. */
  tile: readonly [string, string, string]
}

const EMBER: MarkPalette = { lines: NEON, runes: NEON_RUNES }
/** The ember's neon on a light ground: its deeper stops, the palest left out. */
const EMBER_LIGHT: MarkPalette = { lines: ['#f59a6a', '#e06a40', '#b8482a'], runes: '#d0603a' }
const EMBER_TILE = ['#1d1514', '#0d0a0a', '#050404'] as const

/** Each icon's mark. On a light ground the neon's palest stop would vanish, so it is the deeper ones there. */
export const MARK_LOOKS: Record<AppIconId, MarkLook> = {
  ember: { motif: 'circle', light: EMBER_LIGHT, dark: EMBER, tile: EMBER_TILE },
  synthwave: {
    motif: 'circle',
    light: { lines: ['#ff3fb4', '#c04fe0', '#14a9d6'], runes: '#7c4ee0' },
    dark: { lines: ['#ff4fc8', '#ff6fae', '#38e1ff'], runes: '#9ff0ff' },
    tile: ['#121838', '#090c1f', '#04050d'],
  },
  slime: {
    motif: 'goo',
    light: { lines: ['#8ad83c', '#3cb44a', '#1f8a43'], runes: '#3cb44a' },
    dark: { lines: ['#eaffb0', '#8cf04a', '#2fbf5a'], runes: '#d8ff9e' },
    tile: ['#123a2a', '#0a1f17', '#04100b'],
  },
  jelly: {
    motif: 'goo',
    light: { lines: ['#ff6fc8', '#d46be6', '#9a55f5'], runes: '#d46be6' },
    dark: { lines: ['#ffd6f4', '#ff7ad0', '#a05cff'], runes: '#ffc6ee' },
    tile: ['#2c1240', '#170a24', '#0a0412'],
  },
  // The pet is drawn in its own colours (dark glass) on either ground; its sparks in the runes' ink.
  inky: { motif: 'jelly', light: { lines: NEON, runes: '#e06a40' }, dark: EMBER, tile: EMBER_TILE },
  // The lotus is drawn in its own colours on either ground (LOTUS_GLOW, LOTUS_INK).
  lotus: {
    motif: 'lotus',
    light: { lines: ['#f0a04a', '#8a6be0', '#3f86d8'], runes: '#4a78f0' },
    dark: { lines: ['#ffe9c0', '#e6dcff', '#a9e6ff'], runes: '#ffc45e' },
    tile: ['#0a1130', '#050819', '#010207'],
  },
  ivory: {
    motif: 'circle',
    light: { lines: ['#5a3a2c', '#3a2620', '#1c1310'], runes: '#5e4a40' },
    // On a dark ground the ivory itself, the ink on the icon turned light.
    dark: { lines: ['#fffdf8', '#f4efe6', '#d9cdbb'], runes: '#e6ddcf' },
    tile: ['#fffdf8', '#f4efe6', '#e6ddcf'],
  },
}

export const markLook = (icon: AppIconId): MarkLook => MARK_LOOKS[icon] ?? MARK_LOOKS[DEFAULT_APP_ICON]

/** Whether the icon's backdrop is dark (its mark drawn on it in its dark palette). */
export const tileIsDark = (icon: AppIconId) => icon !== 'ivory'

/** A smoothstep, for the goo and the hop (a worklet). */
function smooth(x: number): number {
  'worklet'
  const t = Math.min(1, Math.max(0, x))
  return t * t * (3 - 2 * t)
}

// The goo: the circle drawn smaller and higher than the mark's, its lines fat,
// so what drips from it stays in the square.

/** The goo's centre (x is the square's). */
export const GOO_CY = 430
export const GOO_OUTER_R = 330
export const GOO_INNER_R = 160
const GOO_STAR_R = 280
const gooAt = (r: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180
  return [C + r * Math.cos(a), GOO_CY + r * Math.sin(a)]
}
const GOO_POINTS = Array.from({ length: 8 }, (_, i) => gooAt(GOO_STAR_R, -90 + i * 45))
export const GOO_STAR = 'M' + Array.from({ length: 9 }, (_, i) => at(GOO_POINTS[(i * 3) % 8])).join(' L')
export const GOO_STAR_LENGTH = Math.ceil(8 * 2 * GOO_STAR_R * Math.sin((67.5 * Math.PI) / 180))
/** A circle around the goo's centre, as a path. */
export const gooCircle = (r: number) => `M${C - r},${GOO_CY} a${r},${r} 0 1,1 ${2 * r},0 a${r},${r} 0 1,1 ${-2 * r},0`
export const GOO_WIDTHS = { outer: 52, inner: 24, star: 24 } as const
/** The goo's gloss: light on its top left, as the icon's. */
export const GOO_GLOSS = (() => {
  const [x0, y0] = gooAt(GOO_OUTER_R - 4, 192)
  const [x1, y1] = gooAt(GOO_OUTER_R - 4, 248)
  return `M${x0.toFixed(1)},${y0.toFixed(1)} A${GOO_OUTER_R - 4},${GOO_OUTER_R - 4} 0 0,1 ${x1.toFixed(1)},${y1.toFixed(1)}`
})()

export interface Drip {
  /** Where on the outer ring it hangs from (degrees, 90 straight down). */
  angle: number
  /** Its tongue's length, stretched full. */
  length: number
  /** Its tongue's half width where it leaves the ring. */
  width: number
  /** Where in the cycle it starts (0..1), so the three do not drip together. */
  phase: number
}
/** Three drips on the underside, as the icon's. */
export const DRIPS: Drip[] = [
  { angle: 66, length: 105, width: 30, phase: 0.55 },
  { angle: 96, length: 145, width: 36, phase: 0 },
  { angle: 124, length: 90, width: 28, phase: 0.3 },
]
/** How far a drop falls (view units) before it is gone. */
export const DROP_FALL = 70
/** Where a drip leaves the ring: its top (the tongue is scaled from there). */
export const dripTop = (d: Drip): [number, number] => {
  const [x, y] = gooAt(GOO_OUTER_R, d.angle)
  return [x, y - 10]
}
/** The tongue at `stretch` (0..1 of its length), as a path, from its top. */
export function dripPath(d: Drip, stretch: number): string {
  'worklet'
  const a = (d.angle * Math.PI) / 180
  const x = C + GOO_OUTER_R * Math.cos(a)
  const top = GOO_CY + GOO_OUTER_R * Math.sin(a) - 10
  const h = (d.length + 10) * stretch
  const w = d.width
  return `M${(x - w).toFixed(1)},${top.toFixed(1)} Q${(x - w * 0.7).toFixed(1)},${(top + h * 0.6).toFixed(1)} ${x.toFixed(1)},${(top + h).toFixed(1)} Q${(x + w * 0.7).toFixed(1)},${(top + h * 0.6).toFixed(1)} ${(x + w).toFixed(1)},${top.toFixed(1)} Z`
}
/** The drop's radius, full grown. */
export const dropR = (d: Drip) => d.width * 0.6

/** How long a drip takes (ms): it stretches, lets a drop go, springs back. The goo wobbles meanwhile. */
export const GOO_TIMING = { drip: 2600, wobble: 1800 } as const
/** The drip's cycle as fractions: stretched by `LET_GO` (the drop formed under it), back by `BACK`. */
export const DRIP = { rest: 0.35, letGo: 0.6, back: 0.75, gone: 0.92 } as const

/**
 * A drip at `p` (0..1 of its cycle): the tongue's stretch, the drop's scale,
 * how far it has fallen (0..1 of `DROP_FALL`) and how much it shows.
 */
export function dripAt(p: number): { stretch: number; drop: number; fall: number; opacity: number } {
  'worklet'
  if (p < DRIP.letGo) {
    const k = ease(p / DRIP.letGo)
    return { stretch: DRIP.rest + (1 - DRIP.rest) * k, drop: k, fall: 0, opacity: 1 }
  }
  const after = (p - DRIP.letGo) / (DRIP.gone - DRIP.letGo)
  const back = Math.min(1, (p - DRIP.letGo) / (DRIP.back - DRIP.letGo))
  const stretch = 1 - (1 - DRIP.rest) * (1 - (1 - back) * (1 - back))
  const f = Math.min(1, after)
  return { stretch, drop: 1 - 0.2 * f, fall: f * f, opacity: 1 - f }
}

/** The goo's wobble at `p` (0..1): its scale across and up, the one growing as the other shrinks. */
export function wobbleAt(p: number): { x: number; y: number } {
  'worklet'
  const s = Math.sin(p * 2 * Math.PI) * 0.025
  return { x: 1 + s, y: 1 - s }
}

// The jelly: the pet (gen_icon.py's jelly_art), hopping in place.

/** Its body: round shoulders, a belly sagging onto a flat footprint (gen_icon.py's JELLY). */
export const JELLY =
  'M512,290 C682,290 802,410 814,570 C824,700 762,782 662,790 L362,790 C262,782 200,700 210,570 C222,410 342,290 512,290 Z'
/** Its eyes, smiling shut, and its mouth. */
export const JELLY_FACE = 'M392,590 Q425,550 458,590 M566,590 Q599,550 632,590 M486,640 Q512,664 538,640'
/** The window's light on its shoulder. */
export const JELLY_SPEC = 'M297,520 C297,410 362,335 452,318'
export const JELLY_SPARKS =
  'M790,300 l8,22 22,8 -22,8 -8,22 -8,-22 -22,-8 22,-8z M230,380 l5,14 14,5 -14,5 -5,14 -5,-14 -14,-5 14,-5z'
/** The icon's drawing as the mark draws it: grown about its middle, set down so it can hop. */
export const JELLY_FIT = { scale: 1.18, cx: 512, cy: 560 } as const
export const JELLY_TRANSFORM = `translate(${JELLY_FIT.cx} ${JELLY_FIT.cy + 40}) scale(${JELLY_FIT.scale}) translate(-512 -540)`
/** Where its footprint is, in the square (it squashes onto it). */
export const JELLY_FOOT = JELLY_FIT.cy + 40 + (790 - 540) * JELLY_FIT.scale

/** How long a hop takes (ms); the sparks twinkle meanwhile. */
export const JELLY_TIMING = { hop: 1500, twinkle: 1200 } as const
/** The hop's keys: [at, rise (view units up), scale across, scale up]. Crouch, off, the top, down, landed, settle. */
export const HOP: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 1.08, 0.9],
  [0.18, 40, 0.94, 1.08],
  [0.45, 120, 1, 1],
  [0.7, 40, 0.95, 1.06],
  [0.8, 0, 1.1, 0.88],
  [0.9, 0, 0.98, 1.03],
  [1, 0, 1.08, 0.9],
]
/** The highest it goes. */
export const HOP_TOP = 120

/** The hop at `p` (0..1): how high, and its squash. Each stretch between keys eased. */
export function hopAt(p: number): { rise: number; x: number; y: number } {
  'worklet'
  for (let i = 1; i < HOP.length; i++) {
    const b = HOP[i]
    if (p <= b[0]) {
      const a = HOP[i - 1]
      const k = smooth((p - a[0]) / (b[0] - a[0]))
      return { rise: a[1] + (b[1] - a[1]) * k, x: a[2] + (b[2] - a[2]) * k, y: a[3] + (b[3] - a[3]) * k }
    }
  }
  return { rise: 0, x: HOP[0][2], y: HOP[0][3] }
}

// The lotus (gen_icon.py's lotus_art, the same geometry and colours): seen from above, rings of pearly
// petals, each with a sheen of its own (no two neighbours shine alike), creased down the middle and lit on
// one side, round a coral heart; the ring before the last half clear, the last one glass; behind it a
// haze of blue light. Grown, not ruled: every ring and petal sits a little off its place. Waiting, it
// grows: the heart stays, each ring slides out from under the one inside it, a step after it, the light
// behind growing with it; held; then drawn back under, outermost first; a breath; again.

/** A petal ring's kind: pearl; pearl half clear; glass (the outermost); the heart's coral. */
export type LotusKind = 'petal' | 'half' | 'glass' | 'core'
/** A ring: petals, its roots' distance from the heart, length, half-width, turned (degrees), kind. */
type LotusSpec = readonly [number, number, number, number, number, LotusKind]

/** The rings, outer to inner (the order they are drawn in). */
export const LOTUS_FULL: readonly LotusSpec[] = [
  [20, 252, 208, 52, 0, 'glass'],
  [20, 204, 184, 47, 9, 'half'],
  [20, 156, 168, 42, 0, 'petal'],
  [16, 110, 150, 42, 11.25, 'petal'],
  [16, 68, 130, 34, 0, 'petal'],
  [12, 30, 112, 31, 15, 'petal'],
  [12, 0, 94, 22, 0, 'core'],
  [8, 0, 60, 19, 22.5, 'core'],
]
/** Drawn small (under LOTUS_SMALL_BELOW px): fewer, larger petals, so it stays a flower and not a smudge. */
export const LOTUS_SMALL: readonly LotusSpec[] = [
  [12, 200, 290, 84, 0, 'petal'],
  [12, 96, 250, 72, 15, 'petal'],
  [8, 0, 190, 56, 0, 'core'],
]
export const LOTUS_SMALL_BELOW = 40

const f1 = (v: number) => v.toFixed(1)

/** A petal on (0, 0), its point `length` up: a teardrop, full below its middle, drawn in to a point. */
export function lotusPetal(length: number, width: number): string {
  const [L, w] = [length, width]
  return (
    `M0,0 C${f1(0.55 * w)},${f1(-0.02 * L)} ${f1(1.08 * w)},${f1(-0.2 * L)} ${f1(w)},${f1(-0.44 * L)} ` +
    `C${f1(0.94 * w)},${f1(-0.68 * L)} ${f1(0.3 * w)},${f1(-0.8 * L)} 0,${f1(-L)} ` +
    `C${f1(-0.3 * w)},${f1(-0.8 * L)} ${f1(-0.94 * w)},${f1(-0.68 * L)} ${f1(-w)},${f1(-0.44 * L)} ` +
    `C${f1(-1.08 * w)},${f1(-0.2 * L)} ${f1(-0.55 * w)},${f1(-0.02 * L)} 0,0 Z`
  )
}

/** The same numbers every time (Lehmer's), so the flower is one flower: the icon's, the Mac's, the phone's. */
function lehmer(seed: number): () => number {
  let s = seed
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}
const LOTUS_SEED = 7
/** How many sheens there are to take from. */
export const LOTUS_SHEENS = 7

export interface LotusPetal {
  /** Where it points (degrees, 0 up), its ring's turn and its own drift in it. */
  angle: number
  /** About its own root: how it leans (degrees), how much wider and longer it is. */
  lean: number
  sx: number
  sy: number
  /** Its two sheens (lotusGradients' `x…` and `y…`). */
  sheen: readonly [number, number]
}
export interface LotusRing {
  /** Its place in the drawing order (0 the outermost). */
  index: number
  kind: LotusKind
  base: number
  length: number
  width: number
  path: string
  /** Its step in the growing: 1 the first ring outside the heart; 0 the heart's own, which stay. */
  step: number
  /** Its size tucked under the ring inside it, of its full size (for a ring grown as one, the phone's); 1 the heart's. */
  tuck: number
  petals: LotusPetal[]
}
export interface LotusFlower {
  rings: LotusRing[]
  /** How many rings grow (all but the heart's). */
  growing: number
}

/** Tucked under the ring inside it: slid in by this much of its length, this small, leaning this far (degrees). */
export const LOTUS_TUCK = { slide: 0.9, scale: 0.72, lean: -5 } as const

function lotusFlower(specs: readonly LotusSpec[]): LotusFlower {
  const rnd = lehmer(LOTUS_SEED)
  // The sheens' own numbers come first (lotusGradients).
  for (let i = 0; i < LOTUS_SHEENS * 2; i++) rnd()
  const drift = (by: number) => (rnd() - 0.5) * 2 * by
  const growing = specs.filter((s) => s[5] !== 'core').length
  const rings = specs.map(([n, base, length, width, turn, kind], index): LotusRing => {
    const k = kind === 'core' ? 0.5 : 1
    const off = kind === 'core' ? drift(2) : drift(360 / n / 8)
    const petals = Array.from({ length: n }, (_, i): LotusPetal => {
      const angle = turn + off + (i * 360) / n + drift((26 / n) * k)
      const lean = drift(2.4 * k)
      const sx = 1 + drift(0.04 * k)
      const sy = 1 + drift(0.045 * k)
      const sheen = [Math.floor(rnd() * LOTUS_SHEENS), Math.floor(rnd() * LOTUS_SHEENS)] as const
      return { angle, lean, sx, sy, sheen }
    })
    return {
      index,
      kind,
      base,
      length,
      width,
      path: lotusPetal(length, width),
      step: kind === 'core' ? 0 : growing - index,
      tuck: kind === 'core' ? 1 : (base - (LOTUS_TUCK.slide - LOTUS_TUCK.scale) * length) / (base + length),
      petals,
    }
  })
  return { rings, growing }
}

/** The flower, drawn large and drawn small. */
export const LOTUS = { full: lotusFlower(LOTUS_FULL), small: lotusFlower(LOTUS_SMALL) } as const
export const lotusAt = (px: number): LotusFlower => (px < LOTUS_SMALL_BELOW ? LOTUS.small : LOTUS.full)

/** A gradient's stop: offset, colour, opacity. */
export type LotusStop = readonly [number, string, number]

/** The lotus's colours on a ground. */
export interface LotusPalette {
  /** A petal, root to tip. */
  pearl: readonly LotusStop[]
  /** Its edge, root to tip. */
  edge: readonly [string, string, string]
  /** What the sheens are made of, and how strong they are. */
  rainbow: readonly string[]
  sheen: number
  /** The gold at a petal's middle (a radial). */
  gold: readonly LotusStop[]
  /** The glass ring, root to tip, and its rim. */
  glass: readonly LotusStop[]
  glassEdge: readonly [string, string, string]
  /** The heart's petals, root to tip, and their rim. */
  core: readonly LotusStop[]
  coreEdge: string
  /** The light behind: far and near. */
  haze: string
  haze2: string
  /** Under a ring; round a petal; where the ring inside lies over it; its shaded side. */
  shadow: string
  contour: string
  occl: string
  shade: string
}
/** On a dark ground (its own tile, a dark window): pearl, rose gold, a rainbow of pastels. */
export const LOTUS_GLOW: LotusPalette = {
  pearl: [
    [0, '#f2cf9c', 1],
    [0.22, '#fff3de', 1],
    [0.55, '#ffffff', 1],
    [1, '#f3eeff', 1],
  ],
  edge: ['#8a4a2a', '#d8975a', '#ffe9c0'],
  rainbow: ['#5fe6ff', '#a488ff', '#ff86cc', '#ffe45e', '#84ffc4', '#74a2ff', '#ffa870'],
  sheen: 1,
  gold: [
    [0, '#ffc45e', 0.75],
    [0.45, '#ffdc9a', 0.45],
    [1, '#ffffff', 0],
  ],
  glass: [
    [0, '#7f6dff', 0.6],
    [0.45, '#8fbcff', 0.34],
    [1, '#e4f4ff', 0.2],
  ],
  glassEdge: ['#a493ff', '#cfe0ff', '#ffffff'],
  core: [
    [0, '#ff5630', 1],
    [0.6, '#ff8a62', 1],
    [1, '#ffc8ac', 1],
  ],
  coreEdge: '#ffe6d2',
  haze: '#2a47d8',
  haze2: '#5a7cff',
  shadow: 'rgba(3,2,20,.8)',
  contour: '#1c0f3a',
  occl: '#5a2a9a',
  shade: '#4530c8',
}
/** In ink, for a light ground (a light window), where pearl would vanish: deeper, its rim dark. */
export const LOTUS_INK: LotusPalette = {
  pearl: [
    [0, '#f0a04a', 1],
    [0.35, '#f7c9a0', 1],
    [0.7, '#c9b2f2', 1],
    [1, '#8cc4f0', 1],
  ],
  edge: ['#7a4410', '#9a5e18', '#b07a26'],
  rainbow: ['#1fb4e6', '#7a55e0', '#f04e98', '#f0b020', '#2cc48c', '#4a78f0', '#f08040'],
  sheen: 0.7,
  gold: [
    [0, '#f0a030', 0.7],
    [0.45, '#f6c070', 0.4],
    [1, '#ffffff', 0],
  ],
  glass: [
    [0, '#6a55d8', 0.62],
    [0.45, '#5a9ae8', 0.45],
    [1, '#8ac8f0', 0.34],
  ],
  glassEdge: ['#4a3ab0', '#5a78d0', '#6a9ae0'],
  core: [
    [0, '#f0431c', 1],
    [0.6, '#ff7a4e', 1],
    [1, '#ffb090', 1],
  ],
  coreEdge: '#c2401a',
  haze: '#9fb2ff',
  haze2: '#b9c8ff',
  shadow: 'rgba(50,30,90,.45)',
  contour: '#4a2a12',
  occl: '#4a2a8a',
  shade: '#3a2080',
}
/** Its palette on a ground. */
export const lotusPalette = (dark: boolean): LotusPalette => (dark ? LOTUS_GLOW : LOTUS_INK)

/** One of the lotus's gradients, of the box of what it fills: along a line (x1, y1, x2, y2) or a disc (cx, cy, r). */
export interface LotusGradient {
  id: string
  line?: readonly [number, number, number, number]
  disc?: readonly [number, number, number]
  stops: readonly LotusStop[]
}
const UP = [0, 1, 0, 0] as const
const ACROSS = [0, 0, 1, 0] as const
const DISC = [0.5, 0.5, 0.5] as const
/** How strong a sheen's bands are, in turn. */
const BANDS = [0.9, 0.3, 0.8, 0.15, 0.85, 0.45] as const
const r3 = (v: number) => Math.round(v * 1000) / 1000

/**
 * Every gradient the drawing fills with, by id: `pearl`, `edge`, `core`, `glass`, `glass-edge` (root to
 * tip); `gold` (a petal's middle); `occl` (the shade of the ring lying over its root); `fold` (across: its
 * crease, one side lit, one shaded); `tip`, `rim` (light toward the tip); `gloss` (the soft light on its
 * lit side); `x0…`, `y0…` (the sheens: bands at an angle, and a pool of colour); `haze`, `haze2`, `heart`.
 */
export function lotusGradients(p: LotusPalette): LotusGradient[] {
  const thirds = (c: readonly string[]) => c.map((color, i): LotusStop => [i / 2, color, 1])
  const white = (stops: readonly (readonly [number, number])[]) => stops.map(([o, a]): LotusStop => [o, '#ffffff', a])
  const out: LotusGradient[] = [
    { id: 'pearl', line: UP, stops: p.pearl },
    { id: 'edge', line: UP, stops: thirds(p.edge) },
    { id: 'core', line: UP, stops: p.core },
    { id: 'glass', line: UP, stops: p.glass },
    { id: 'glass-edge', line: UP, stops: thirds(p.glassEdge) },
    { id: 'gold', disc: [0.5, 0.6, 0.5], stops: p.gold },
    {
      id: 'occl',
      line: UP,
      stops: [
        [0, p.occl, 0.5],
        [0.4, p.occl, 0.22],
        [0.7, p.occl, 0],
      ],
    },
    {
      id: 'fold',
      line: ACROSS,
      stops: [
        [0, p.shade, 0.26],
        [0.16, p.shade, 0],
        [0.3, '#ffffff', 0],
        [0.485, '#ffffff', 0.55],
        [0.5, '#ffffff', 0.1],
        [0.515, p.shade, 0.24],
        [0.8, p.shade, 0.07],
        [1, p.shade, 0.32],
      ],
    },
    {
      id: 'tip',
      line: UP,
      stops: white([
        [0, 0],
        [0.6, 0],
        [1, 0.55],
      ]),
    },
    {
      id: 'rim',
      line: UP,
      stops: white([
        [0, 0],
        [0.5, 0.3],
        [1, 0.9],
      ]),
    },
    {
      id: 'gloss',
      disc: DISC,
      stops: white([
        [0, 0.5],
        [1, 0],
      ]),
    },
    {
      id: 'haze',
      disc: DISC,
      stops: [
        [0, p.haze, 0.75],
        [0.62, p.haze, 0.5],
        [1, p.haze, 0],
      ],
    },
    {
      id: 'haze2',
      disc: DISC,
      stops: [
        [0, p.haze2, 0.85],
        [0.6, p.haze2, 0.4],
        [1, p.haze2, 0],
      ],
    },
    {
      id: 'heart',
      disc: DISC,
      stops: [
        [0, '#ffffff', 1],
        [0.3, '#fffbe8', 1],
        [0.6, '#ffe2a8', 0.85],
        [1, '#ffb070', 0],
      ],
    },
  ]
  const rnd = lehmer(LOTUS_SEED)
  for (let k = 0; k < LOTUS_SHEENS; k++) {
    const color = (m: number) => p.rainbow[(k * 3 + m) % p.rainbow.length]
    const at = ((k * 47 + 20) * Math.PI) / 180
    const [dx, dy] = [0.5 * Math.cos(at), 0.5 * Math.sin(at)]
    out.push({
      id: `x${k}`,
      line: [r3(0.5 - dx), r3(0.5 - dy), r3(0.5 + dx), r3(0.5 + dy)],
      stops: [0, 0.2, 0.4, 0.6, 0.8, 1].map((o, m): LotusStop => [
        o,
        color(m),
        r3(BANDS[(m + k) % BANDS.length] * p.sheen),
      ]),
    })
    out.push({
      id: `y${k}`,
      disc: [r3(0.15 + 0.7 * rnd()), r3(0.12 + 0.55 * rnd()), 0.6],
      stops: [
        [0, color(4), r3(0.85 * p.sheen)],
        [0.45, color(6), r3(0.5 * p.sheen)],
        [1, color(1), 0],
      ],
    })
  }
  return out
}

/** The light behind (its far and near discs' radii) and the heart's (drawn large, drawn small). */
export const LOTUS_HAZE_R = { far: 500, near: 470 } as const
export const LOTUS_HEART_R = { full: 64, small: 120 } as const
/** The light before anything has grown: this dim, this small; with every ring out, `grown` of its full. */
export const LOTUS_LIGHT = { dim: 0.06, small: 0.42, grown: 0.8 } as const

/**
 * The growing (ms): after `first` each ring takes `grow` to slide out, a `step` after the one inside it
 * (overshooting by LOTUS_OVERSHOOT, settling); grown, `hold`; then each takes `retract` to be drawn back,
 * the outermost first, the next `back` after it; `rest`; again. The heart beats meanwhile.
 */
export const LOTUS_GROW = { first: 250, step: 300, grow: 620, hold: 1100, back: 200, retract: 450, rest: 250 } as const
export const LOTUS_OVERSHOOT = 1.4
export const LOTUS_BEAT = 1200
/** A ring shows over the first `in` of its growing, and is gone over what follows `out` of its retracting. */
export const LOTUS_FADE = { in: 0.08, out: 0.8 } as const

/** When (ms into the cycle) every ring is out, when they start back, when the last is gone, and the cycle's length. */
export function lotusTimes(growing: number): { grown: number; held: number; gone: number; cycle: number } {
  'worklet'
  const grown = LOTUS_GROW.first + (growing - 1) * LOTUS_GROW.step + LOTUS_GROW.grow
  const held = grown + LOTUS_GROW.hold
  const gone = held + (growing - 1) * LOTUS_GROW.back + LOTUS_GROW.retract
  return { grown, held, gone, cycle: gone + LOTUS_GROW.rest }
}

/** A ring's own times (ms): it starts out at `from`, is out by `out`, starts back at `back`, is gone by `gone`. */
export function lotusRingTimes(
  growing: number,
  step: number,
): { from: number; out: number; back: number; gone: number } {
  'worklet'
  const from = LOTUS_GROW.first + (step - 1) * LOTUS_GROW.step
  const back = lotusTimes(growing).held + (growing - step) * LOTUS_GROW.back
  return { from, out: from + LOTUS_GROW.grow, back, gone: back + LOTUS_GROW.retract }
}

/** Out past its place and settling back: cubic-bezier(1/3, (c + 3)/3, 2/3, 1), c LOTUS_OVERSHOOT. */
function overshoot(x: number): number {
  'worklet'
  const t = Math.min(1, Math.max(0, x)) - 1
  return 1 + (LOTUS_OVERSHOOT + 1) * t * t * t + LOTUS_OVERSHOOT * t * t
}

/** A ring at `t` ms of the cycle: how far out it is (0 tucked, 1 in its place, a little over as it arrives) and how much it shows. */
export function lotusRingAt(growing: number, step: number, t: number): { out: number; opacity: number } {
  'worklet'
  const at = lotusRingTimes(growing, step)
  if (t <= at.from || t >= at.gone) return { out: 0, opacity: 0 }
  if (t < at.back) {
    const x = (t - at.from) / LOTUS_GROW.grow
    return { out: overshoot(x), opacity: Math.min(1, x / LOTUS_FADE.in) }
  }
  const x = (t - at.back) / LOTUS_GROW.retract
  return { out: 1 - ease(x), opacity: Math.min(1, (1 - x) / (1 - LOTUS_FADE.out)) }
}

/** The light behind at `t` ms (0..1): growing with the rings, a little more while they are held, gone as they go. */
export function lotusLightAt(growing: number, t: number): number {
  'worklet'
  const at = lotusTimes(growing)
  if (t <= LOTUS_GROW.first || t >= at.gone) return 0
  if (t < at.grown) return (LOTUS_LIGHT.grown * (t - LOTUS_GROW.first)) / (at.grown - LOTUS_GROW.first)
  if (t < at.held) return LOTUS_LIGHT.grown + ((1 - LOTUS_LIGHT.grown) * (t - at.grown)) / LOTUS_GROW.hold
  return 1 - ease((t - at.held) / (at.gone - at.held))
}
