// Aries's mark made small, for "the agent is at work": the app icon's horns,
// growing from the foot in to their tips and gone the same way (HORNS, below),
// or, with another icon picked, that icon's. Synthwave's is the magic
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
// pet hopping for Inky, whoever wears the suspenders swaying. The icon's
// colours are gen_icon.py's THEMES.

/** What the mark is drawn as: the horns (growing), the circle, the circle as goo (dripping), the pet as jelly (hopping), the lotus (growing), or the suspenders' wearer (swaying). */
export type MarkMotif = 'horns' | 'circle' | 'goo' | 'jelly' | 'lotus' | 'sway'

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
  // Ink on a light ground, white on a dark one.
  horns: {
    motif: 'horns',
    light: { lines: ['#17171a', '#17171a', '#17171a'], runes: '#17171a' },
    dark: { lines: ['#f6f6f8', '#f6f6f8', '#f6f6f8'], runes: '#f6f6f8' },
    tile: ['#3a3b41', '#28292d', '#17171a'],
  },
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
  // Whoever wears them is drawn in their own colours on either ground (SWAY_INK); the circle (the Live
  // Activity's) in the top's black, the hair's grey and the ball's orange.
  suspenders: {
    motif: 'sway',
    light: { lines: ['#121214', '#6e6e73', '#ff7a1a'], runes: '#ff7a1a' },
    dark: { lines: ['#f2f1ed', '#a3a3a8', '#ff7a1a'], runes: '#ff7a1a' },
    tile: ['#1c1c1f', '#121214', '#0a0a0b'],
  },
}

export const markLook = (icon: AppIconId): MarkLook => MARK_LOOKS[icon] ?? MARK_LOOKS[DEFAULT_APP_ICON]

/** Whether the icon's backdrop is dark (its mark drawn on it in its dark palette). */
export const tileIsDark = (icon: AppIconId) => icon !== 'ivory'

// The horns: the app's own icon. Worked out by gen_icon.py (`gen_icon.py - - horns` prints these; run it and
// copy them here, and HORNS_SMALL's points into the Live Activity's Swift, when its HORNS change).

/** The two horns' outline, one shape, filling the square. */
export const HORNS =
  'M512.0,265.1 C523.1,236.4 537.0,208.9 554.4,183.9 573.1,157.1 596.0,133.1 622.3,113.7 650.3,93.2 682.1,77.8 715.8,69.6 750.8,61.1 787.7,60.3 823.0,67.7 858.6,75.1 892.4,91.0 920.7,113.8 948.8,136.4 971.3,165.9 985.4,199.0 999.3,231.4 1005.1,267.4 1001.5,302.5 998.0,336.6 985.7,369.9 965.6,397.8 946.2,424.7 919.5,446.5 889.0,459.6 859.5,472.4 826.4,476.9 794.6,472.0 763.7,467.2 734.1,453.5 710.8,432.7 687.8,412.1 671.3,384.7 663.5,354.9 659.5,339.4 668.8,323.5 684.3,319.5 699.8,315.5 715.6,324.7 719.6,340.2 726.3,365.8 746.1,387.5 771.0,396.3 794.8,404.8 822.4,401.7 843.8,388.3 863.6,375.9 877.9,355.0 882.3,332.1 886.3,311.7 882.4,289.9 871.9,272.0 862.1,255.1 846.5,241.7 828.5,234.1 811.3,226.7 792.1,224.6 773.5,227.0 753.2,229.6 733.7,237.3 716.4,248.1 695.6,261.1 677.8,278.6 662.8,298.1 645.2,321.2 631.4,347.0 620.0,373.7 607.3,403.6 597.6,434.8 589.3,466.2 580.8,498.9 573.8,531.9 567.5,565.1 561.0,599.7 555.2,634.5 550.2,669.4 545.1,704.3 540.9,739.3 537.8,774.4 534.6,809.5 532.6,844.6 532.0,879.8 531.8,890.9 522.7,899.5 512.0,899.5 501.3,899.5 492.2,890.9 492.0,879.8 491.4,844.6 489.4,809.5 486.2,774.4 483.1,739.3 478.9,704.3 473.8,669.4 468.8,634.5 463.0,599.7 456.5,565.1 450.2,531.9 443.2,498.9 434.7,466.2 426.4,434.8 416.7,403.6 404.0,373.7 392.6,347.0 378.8,321.2 361.2,298.1 346.2,278.6 328.4,261.1 307.6,248.1 290.3,237.3 270.8,229.6 250.5,227.0 231.9,224.6 212.7,226.7 195.5,234.1 177.5,241.7 161.9,255.1 152.1,272.0 141.6,289.9 137.7,311.7 141.7,332.1 146.1,355.0 160.4,375.9 180.2,388.3 201.6,401.7 229.2,404.8 253.0,396.3 277.9,387.5 297.7,365.8 304.4,340.2 308.4,324.7 324.2,315.5 339.7,319.5 355.2,323.5 364.5,339.4 360.5,354.9 352.7,384.7 336.2,412.1 313.2,432.7 289.9,453.5 260.3,467.2 229.4,472.0 197.6,476.9 164.5,472.4 135.0,459.6 104.5,446.5 77.8,424.7 58.4,397.8 38.3,369.9 26.0,336.6 22.5,302.5 18.9,267.4 24.7,231.4 38.6,199.0 52.7,165.9 75.2,136.4 103.3,113.8 131.6,91.0 165.4,75.1 201.0,67.7 236.3,60.3 273.2,61.1 308.2,69.6 341.9,77.8 373.7,93.2 401.7,113.7 428.0,133.1 450.9,157.1 469.6,183.9 487.0,208.9 500.9,236.4 512.0,265.1 Z'
/** The same, a little fatter, for a drawing a few pixels across. */
export const HORNS_SMALL =
  'M512.0,238.7 C525.5,210.4 541.3,183.7 560.6,159.6 582.0,133.0 607.9,109.7 637.1,91.9 667.0,73.6 700.5,61.0 735.1,55.7 771.0,50.2 808.1,52.6 842.9,63.0 879.0,73.8 912.6,93.2 939.7,119.4 965.6,144.3 985.5,175.4 997.0,209.5 1008.2,242.7 1011.4,278.6 1005.6,313.2 999.8,347.8 985.0,380.9 962.7,408.0 941.9,433.1 914.6,452.9 884.0,464.3 854.6,475.2 822.2,478.3 791.3,472.6 760.4,466.9 731.1,452.4 708.3,430.8 686.6,410.4 671.0,383.7 663.5,354.9 659.5,339.4 668.8,323.5 684.3,319.5 699.8,315.5 715.6,324.7 719.6,340.2 726.3,365.7 746.3,387.3 771.2,395.8 794.9,403.7 822.1,400.1 842.9,386.2 861.7,373.6 874.9,352.9 878.1,330.4 881.0,311.0 876.4,290.6 865.6,274.2 855.7,259.2 840.8,247.7 823.9,241.4 808.2,235.6 790.8,234.4 774.2,236.8 755.7,239.5 737.9,246.4 722.0,256.2 702.2,268.4 685.2,284.8 670.9,303.1 653.4,325.3 639.7,350.2 628.3,376.1 615.4,405.5 605.4,436.2 597.0,467.3 588.1,499.7 580.9,532.6 574.3,565.6 567.5,600.1 561.4,634.8 556.1,669.7 550.8,704.5 546.4,739.5 543.1,774.6 539.8,809.6 537.7,844.7 537.1,879.9 536.8,893.8 525.4,904.6 512.0,904.6 498.6,904.6 487.2,893.8 486.9,879.9 486.3,844.7 484.2,809.6 480.9,774.6 477.6,739.5 473.2,704.5 467.9,669.7 462.6,634.8 456.5,600.1 449.7,565.6 443.1,532.6 435.9,499.7 427.0,467.3 418.6,436.2 408.6,405.5 395.7,376.1 384.3,350.2 370.6,325.3 353.1,303.1 338.8,284.8 321.8,268.4 302.0,256.2 286.1,246.4 268.3,239.5 249.8,236.8 233.2,234.4 215.8,235.6 200.1,241.4 183.2,247.7 168.3,259.2 158.4,274.2 147.6,290.6 143.0,311.0 145.9,330.4 149.1,352.9 162.3,373.6 181.1,386.2 201.9,400.1 229.1,403.7 252.8,395.8 277.7,387.3 297.7,365.7 304.4,340.2 308.4,324.7 324.2,315.5 339.7,319.5 355.2,323.5 364.5,339.4 360.5,354.9 353.0,383.7 337.4,410.4 315.7,430.8 292.9,452.4 263.6,466.9 232.7,472.6 201.8,478.3 169.4,475.2 140.0,464.3 109.4,452.9 82.1,433.1 61.3,408.0 39.0,380.9 24.2,347.8 18.4,313.2 12.6,278.6 15.8,242.7 27.0,209.5 38.5,175.4 58.4,144.3 84.3,119.4 111.4,93.2 145.0,73.8 181.1,63.0 215.9,52.6 253.0,50.2 288.9,55.7 323.5,61.0 357.0,73.6 386.9,91.9 416.1,109.7 442.0,133.0 463.4,159.6 482.7,183.7 498.5,210.4 512.0,238.7 Z'
/** The line down each horn's middle, from below the foot to past the tip: drawn along it, inside the outline, the horns grow. */
export const HORNS_LINE =
  'M511.2,924.5 C511.2,924.5 512.0,879.5 512.0,879.5 512.4,854.9 513.0,830.2 513.7,805.6 514.4,781.0 515.3,756.4 516.3,731.8 517.3,707.1 518.5,682.5 519.8,657.9 521.1,633.3 522.5,608.7 524.1,584.2 525.7,559.6 527.6,535.0 529.9,510.5 532.2,486.0 535.0,461.5 538.8,437.1 542.6,412.8 547.4,388.6 553.8,364.8 560.2,341.0 568.2,317.6 578.5,295.2 588.7,272.8 601.2,251.4 616.3,231.9 631.4,212.5 649.2,195.0 669.4,180.9 689.5,166.8 712.2,156.1 736.1,150.0 759.9,144.0 785.1,142.8 809.4,147.0 833.6,151.2 857.0,160.7 877.0,175.1 897.1,189.4 913.8,208.4 925.1,230.3 936.5,252.1 942.4,276.8 942.0,301.4 941.5,326.1 934.7,350.6 922.1,371.7 909.4,392.9 891.0,410.6 869.2,422.1 847.4,433.6 822.3,438.8 797.8,436.6 773.2,434.4 749.4,424.7 730.4,409.0 711.5,393.3 697.8,371.4 691.6,347.6 691.6,347.6 683.5,316.6 683.5,316.6 M512.8,924.5 C512.8,924.5 512.0,879.5 512.0,879.5 511.6,854.9 511.0,830.2 510.3,805.6 509.6,781.0 508.7,756.4 507.7,731.8 506.7,707.1 505.5,682.5 504.2,657.9 502.9,633.3 501.5,608.7 499.9,584.2 498.3,559.6 496.4,535.0 494.1,510.5 491.8,486.0 489.0,461.5 485.2,437.1 481.4,412.8 476.6,388.6 470.2,364.8 463.8,341.0 455.8,317.6 445.5,295.2 435.3,272.8 422.8,251.4 407.7,231.9 392.6,212.5 374.8,195.0 354.6,180.9 334.5,166.8 311.8,156.1 287.9,150.0 264.1,144.0 238.9,142.8 214.6,147.0 190.4,151.2 167.0,160.7 147.0,175.1 126.9,189.4 110.2,208.4 98.9,230.3 87.5,252.1 81.6,276.8 82.0,301.4 82.5,326.1 89.3,350.6 101.9,371.7 114.6,392.9 133.0,410.6 154.8,422.1 176.6,433.6 201.7,438.8 226.2,436.6 250.8,434.4 274.6,424.7 293.6,409.0 312.5,393.3 326.2,371.4 332.4,347.6 332.4,347.6 340.5,316.6 340.5,316.6'
/** The same line, stopping short of the tip. */
export const HORNS_BODY =
  'M511.2,924.5 C511.2,924.5 512.0,879.5 512.0,879.5 512.4,854.9 513.0,830.2 513.7,805.6 514.4,781.0 515.3,756.4 516.3,731.8 517.3,707.1 518.5,682.5 519.8,657.9 521.1,633.3 522.5,608.7 524.1,584.2 525.7,559.6 527.6,535.0 529.9,510.5 532.2,486.0 535.0,461.5 538.8,437.1 542.6,412.8 547.4,388.6 553.8,364.8 560.2,341.0 568.2,317.6 578.5,295.2 588.7,272.8 601.2,251.4 616.3,231.9 631.4,212.5 649.2,195.0 669.4,180.9 689.5,166.8 712.2,156.1 736.1,150.0 759.9,144.0 785.1,142.8 809.4,147.0 833.6,151.2 857.0,160.7 877.0,175.1 897.1,189.4 913.8,208.4 925.1,230.3 936.5,252.1 942.4,276.8 942.0,301.4 941.5,326.1 934.7,350.6 922.1,371.7 909.4,392.9 891.0,410.6 869.2,422.1 847.4,433.6 822.3,438.8 797.8,436.6 773.2,434.4 749.4,424.7 730.4,409.0 M512.8,924.5 C512.8,924.5 512.0,879.5 512.0,879.5 511.6,854.9 511.0,830.2 510.3,805.6 509.6,781.0 508.7,756.4 507.7,731.8 506.7,707.1 505.5,682.5 504.2,657.9 502.9,633.3 501.5,608.7 499.9,584.2 498.3,559.6 496.4,535.0 494.1,510.5 491.8,486.0 489.0,461.5 485.2,437.1 481.4,412.8 476.6,388.6 470.2,364.8 463.8,341.0 455.8,317.6 445.5,295.2 435.3,272.8 422.8,251.4 407.7,231.9 392.6,212.5 374.8,195.0 354.6,180.9 334.5,166.8 311.8,156.1 287.9,150.0 264.1,144.0 238.9,142.8 214.6,147.0 190.4,151.2 167.0,160.7 147.0,175.1 126.9,189.4 110.2,208.4 98.9,230.3 87.5,252.1 81.6,276.8 82.0,301.4 82.5,326.1 89.3,350.6 101.9,371.7 114.6,392.9 133.0,410.6 154.8,422.1 176.6,433.6 201.7,438.8 226.2,436.6 250.8,434.4 274.6,424.7 293.6,409.0'
/** That line's length (each horn's). */
export const HORNS_LENGTH = 1557
/** The brushes: the body's fills the outline at its fullest, the whole line's only the tip. One wide brush all the way
 *  would, going round the tip, touch the horn beside it (and going up, the tips). */
export const HORNS_BRUSH = { body: 183, line: 64 } as const
/** The whole horns, faint, under the growing ones: the mark is never gone from its place. */
export const HORNS_GHOST = 0.16
/** Which outline is drawn at `px`. */
export const hornsAt = (px: number) => (px <= 24 ? HORNS_SMALL : HORNS)

/** One round (ms), and as fractions of it: grown by `grown`, held to `held`, gone (from the foot up) by its end. */
export const HORNS_TIMING = 2400
export const HORNS_CAST = { grown: 0.42, held: 0.6 } as const
/** The line's dashes: one as long as the line, then nothing for twice that, so none follows it in. */
export const HORNS_DASH = `${HORNS_LENGTH} ${2 * HORNS_LENGTH}`
/** The dashes' offset at `p` (0..1) of the round; never below 0, which not every renderer takes. */
export function hornsOffset(p: number): number {
  'worklet'
  if (p < HORNS_CAST.grown) return HORNS_LENGTH * (1 - ease(p / HORNS_CAST.grown))
  if (p <= HORNS_CAST.held) return 0
  return HORNS_LENGTH * (3 - ease((p - HORNS_CAST.held) / (1 - HORNS_CAST.held)))
}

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

// The suspenders. The icon (gen_icon.py's suspenders_art) is the back of them: a white Y on a black top,
// buttoned to a grey waist. Waiting, whoever wears them is seen whole, from behind: grey hair parted in
// the middle, the black top with the Y across it (a leather patch where the straps meet, an orange button
// at the waist), the arms hanging, slim grey trousers over their shoes, a ball on the floor beside. Working,
// they dance the green-screen loop from the 2018 trainee clip, from behind as it is (`danceAt`): on one
// leg, the right knee up; the foot down wide, the hair whipped; down into a wide squat, the top thrown right
// and then left (铁山靠), the right strap slipping off its shoulder; up straight, the hair whipped again; down and right once more; and a hop back up
// onto one leg. Drawn on a grid of 120, set in the square. The apps show it typed out in a console's
// characters (markAscii.ts types these shapes); drawn, small (under SWAY_FINE_FROM px) it is its shapes
// alone, and from there up with what is fine in it: the seams, the folds, the strands of hair, the ball's lines.

/** A grid unit in the square; (67.75, 65) of the grid is the square's middle. */
export const SWAY_UNIT = 8.8
const SWAY_OX = C - 67.75 * SWAY_UNIT
const SWAY_OY = C - 65 * SWAY_UNIT
const swayX = (x: number) => SWAY_OX + x * SWAY_UNIT
const swayY = (y: number) => SWAY_OY + y * SWAY_UNIT
type SwayPoint = readonly [number, number]
type SwayLine = readonly [SwayPoint, SwayPoint]
/**
 * The figure is worked out on the grid with a big head, a broad top and short legs, and drawn as the
 * dancer is: the head made `SWAY_HEAD.k` as big about the foot of the hair (`swayHead`); above the waist
 * all of it `top` as tall about the top of the hair (`crown`, drawn at `to`) and `slim` as wide; below it
 * the legs drawn out to reach the floor, as narrow at the waist as the top and as wide as worked out at the
 * floor. So it can stand in an A and squat as the clip does.
 */
export const SWAY_LEGS = { top: 0.84, slim: 0.6, crown: 24, to: 12, waist: 85, floor: 115 } as const
const SWAY_WAIST_TO = SWAY_LEGS.to + (SWAY_LEGS.waist - SWAY_LEGS.crown) * SWAY_LEGS.top
/** Where a point worked out on the grid is drawn (on the grid). */
function swayWarp(x: number, y: number): SwayPoint {
  'worklet'
  const L = SWAY_LEGS
  if (y <= L.waist) return [60 + (x - 60) * L.slim, L.to + (y - L.crown) * L.top]
  const t = Math.min(1, (y - L.waist) / (L.floor - L.waist))
  const k = L.slim + (1 - L.slim) * t
  return [60 + (x - 60) * k, SWAY_WAIST_TO + ((y - L.waist) * (L.floor - SWAY_WAIST_TO)) / (L.floor - L.waist)]
}
/** The head, worked out big: drawn `k` as big about `at`, the foot of the hair, so it sits on the neck. */
export const SWAY_HEAD = { k: 0.68, at: [60, 44] } as const
/** Where a point of the head worked out on the grid is (on the grid, before `swayWarp`). */
function swayHead(x: number, y: number): SwayPoint {
  'worklet'
  const H = SWAY_HEAD
  return [H.at[0] + (x - H.at[0]) * H.k, H.at[1] + (y - H.at[1]) * H.k]
}
/** A grid point, drawn, in the square. */
function swaySquare(x: number, y: number): SwayPoint {
  'worklet'
  const q = swayWarp(x, y)
  return [SWAY_OX + q[0] * SWAY_UNIT, SWAY_OY + q[1] * SWAY_UNIT]
}
/** A path of the head written on the grid (its numbers in pairs: an x, then a y), drawn in the square. */
const swayPath = (d: string) =>
  d.replace(/(-?[\d.]+),(-?[\d.]+)/g, (_, x: string, y: string) => {
    const h = swayHead(Number(x), Number(y))
    const q = swaySquare(h[0], h[1])
    return `${f1(q[0])},${f1(q[1])}`
  })

/** From this size (px) it is drawn with what is fine in it. */
export const SWAY_FINE_FROM = 40

/** The hair, from behind: two locks falling from the parting, their ends turned a little out. */
export const SWAY_HAIR = swayPath(
  'M60,23 C57,11.5 40,11.5 37,26 C35.5,32 35.5,38 36.5,42 Q48,45.5 60,41.5 Q72,45.5 83.5,42 C84.5,38 84.5,32 83,26 C80,11.5 63,11.5 60,23 Z',
)
/** Fine: the parting and a few strands, in the hair's shade; the light along the top of each lock. */
export const SWAY_HAIR_STRANDS = swayPath(
  'M60,23 L60,34 M52.5,16.5 C45.5,20 42.5,28 42.5,38 M57,19 C52,24.5 50,31.5 50.5,40 M67.5,16.5 C74.5,20 77.5,28 77.5,38 M63,19 C68,24.5 70,31.5 69.5,40',
)
export const SWAY_HAIR_SHINE = swayPath(
  'M41.5,24.5 C43.5,18.5 48.5,15.6 54,16.2 M78.5,24.5 C76.5,18.5 71.5,15.6 66,16.2',
)
/** Where the top's and the trousers' colours go from their first to their second: from this height to that. */
export const SWAY_SHADES = {
  top: [swaySquare(60, 43)[1], swaySquare(60, 88)[1]],
  pants: [swaySquare(60, 85)[1], swaySquare(60, 111)[1]],
} as const
/** What the hair swings from: the crown. */
export const SWAY_CROWN: SwayPoint = swaySquare(...swayHead(60, 22))
/** Fine: the figure's own shadow on the floor. */
export const SWAY_FLOOR = {
  cx: swayX(60),
  cy: swayY(115),
  rx: 39 * SWAY_UNIT,
  ry: 1.8 * SWAY_UNIT,
  opacity: 0.1,
} as const
/** The ball: where it is (out past the right foot at its widest), its radius, the floor under it and how high it would bounce. */
export const SWAY_BALL = { cx: swayX(112), r: 7 * SWAY_UNIT, floor: swayY(114.5), rise: 14 * SWAY_UNIT } as const
/** Fine: the ball's lines, drawn about (0, 0); they turn with it. */
export const SWAY_BALL_LINES = (() => {
  const r = SWAY_BALL.r
  const at = (x: number, y: number) => `${f1(x * r)},${f1(y * r)}`
  return (
    `M${at(0, -1)} L${at(0, 1)} M${at(-1, 0)} L${at(1, 0)} ` +
    `M${at(-0.7, -0.71)} Q${at(-0.22, 0)} ${at(-0.7, 0.71)} M${at(0.7, -0.71)} Q${at(0.22, 0)} ${at(0.7, 0.71)}`
  )
})()
/** Its shadow on the floor, full when it lands. */
export const SWAY_SHADOW = { cy: swayY(115.2), rx: 7 * SWAY_UNIT, ry: 1.6 * SWAY_UNIT, opacity: 0.2 } as const
/** How wide things are drawn: the arms, the shoes, the round edge of the top, a hand's and the button's radius, the fine lines. */
export const SWAY_WIDTHS = {
  arm: 7 * SWAY_UNIT,
  shoe: 5 * SWAY_UNIT,
  edge: 5 * SWAY_UNIT,
  hand: 2.8 * SWAY_UNIT,
  button: 2.1 * SWAY_UNIT,
  patch: 1.6 * SWAY_UNIT,
  line: 0.9 * SWAY_UNIT,
  shine: 1.5 * SWAY_UNIT,
  cuff: 2.2 * SWAY_UNIT,
  sole: 1.2 * SWAY_UNIT,
} as const
/** The strap's width (grid units); thicker drawn small, by `weightAt`, up to `SWAY_STRAP_MOST` times. */
const SWAY_STRAP = 5.5
const SWAY_STRAP_MOST = 1.9

/** How long the dance takes (ms), as the GIF it is drawn from. */
export const SWAY_TIMING = { dance: 2080 } as const
/**
 * The sway (grid units, degrees), what `swayFrame` takes for `s` and `step`: how far the chest goes across,
 * a shoulder up, the hips the other way, the knees down; the hair's swing; a step: how far the foot comes
 * off the floor and in under the knee, the knee out, the shin's lean.
 */
export const SWAY = {
  chest: 2,
  up: 5,
  hips: 2,
  dip: 1.6,
  hair: 4,
  step: 6,
  tuck: 1.5,
  knee: 3,
  lean: 8,
} as const

/**
 * What else the figure does dancing (grid units): how far it goes down at the deepest squat, how much wider
 * the feet go and how far the knees bow out. Standing wide, the crotch goes up this much for each unit the
 * feet go apart, so the legs stand as an A.
 */
export const DANCE_SQUAT = { drop: 8, spread: 4, knee: 8 } as const
export const DANCE_WIDE = { fork: 0.6 } as const
/** The trouser legs (the shoes with them) are this much as wide as worked out, so wide apart they read as legs, not a skirt. */
export const SWAY_SLIM = 0.58
/**
 * A knee drawn up (the clip's one-legged pose from behind): the thigh goes forward, so what shows is the
 * knee out to the side and the shin across, the hem up and in to the other leg: how far in and up the hem
 * goes, how far the shin turns (degrees, near across), how far the knee goes out and how low it sits.
 */
export const DANCE_KNEE = { in: 6, up: 19, lean: -62, out: 9, low: 2 } as const
/** The arms folded, the hands in front of the chest (hidden by the back): the elbow out by the side, the wrist in behind the top. */
export const DANCE_FOLD = { elbow: [7.5, 15], wrist: [-14, 17] } as const

/** What the figure does besides its sway (`swayFrame`), all zero standing. */
export interface SwayMore {
  /** Knees bent wide, the body down (0..1 of `DANCE_SQUAT`). */
  squat: number
  /** The feet further apart, the legs straight (grid units). */
  wide: number
  /** The top bent forward from the waist, so from behind its shoulders come down (grid units). */
  bow: number
  /** All of it off the floor (grid units). */
  lift: number
  /** The top tilted from the waist (degrees, to the right above zero). */
  lean: number
  /** A knee drawn up, the foot tucked in to the other leg (below zero the left, above it the right; 0..1). */
  knee: number
  /** The arms folded, the hands in front of the chest (0..1). */
  fold: number
  /** The hair swung further, flung up as it goes (degrees). */
  whip: number
  /** The right strap slipped off its shoulder: out onto the arm, then hanging down to the hip (0..1). */
  slip: number
  /** How far behind the top's lean what hangs off it is (degrees): the head, the hair, a slipped strap. */
  trail: number
}
const SWAY_STILL: SwayMore = {
  squat: 0,
  wide: 0,
  bow: 0,
  lift: 0,
  lean: 0,
  knee: 0,
  fold: 0,
  whip: 0,
  slip: 0,
  trail: 0,
}
/**
 * What comes after the top as it leans (`SwayMore.trail`): how many frames of the dance behind it, and how
 * far each part goes for each degree it is behind: the head (about the neck), the hair, a slipped strap.
 */
export const DANCE_FOLLOW = { lag: 2.5, head: 0.7, hair: 1.4, strap: 1.2 } as const
/**
 * A slipped strap: past the shoulder its end goes out over the arm (this far out and down from the
 * shoulder's corner) and comes to hang at the hip (this far in and up from the waist's corner).
 */
const SWAY_SLIP = { arm: [11, 4], hip: [-6, -2] } as const

function swayPt(q: SwayPoint): string {
  'worklet'
  const at = swaySquare(q[0], q[1])
  return `${at[0].toFixed(1)},${at[1].toFixed(1)}`
}
function swayShape(points: SwayPoint[]): string {
  'worklet'
  let d = ''
  for (let i = 0; i < points.length; i++) d += (i ? ' L' : 'M') + swayPt(points[i])
  return d + ' Z'
}
function swayBetween(a: SwayPoint, b: SwayPoint, k: number): SwayPoint {
  'worklet'
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]
}
function swayLine(a: SwayPoint, b: SwayPoint): string {
  'worklet'
  return `M${swayPt(a)} L${swayPt(b)}`
}
/**
 * A leg below the knee, `side` -1 the left and 1 the right, its foot `a` (0..1) of a step off the floor:
 * where something is `along` the shin from the hem's middle (down it) and `across` (outwards). Stepping,
 * the foot comes up and in, the shin leaning out to the knee. Its feet `spread` further apart, the whole of
 * it `lift` off the floor; its knee drawn up (`n`, 0..1) the foot comes up and in to the other leg.
 */
function swayShin(side: number, a: number, along: number, across: number, spread = 0, lift = 0, n = 0): SwayPoint {
  'worklet'
  const lean = ((SWAY.lean * a - DANCE_KNEE.lean * n) * Math.PI) / 180
  const sin = Math.sin(lean)
  const cos = Math.cos(lean)
  return [
    60 + side * (22 + spread - SWAY.tuck * a - DANCE_KNEE.in * n) - side * sin * along + side * cos * across,
    110.5 - SWAY.step * a - DANCE_KNEE.up * n - lift + cos * along + sin * across,
  ]
}
/** The line a→b moved `by` to its right, as one goes along it. */
function swayBeside(a: SwayPoint, b: SwayPoint, by: number): SwayLine {
  'worklet'
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const n = Math.sqrt(dx * dx + dy * dy)
  const nx = (-dy / n) * by
  const ny = (dx / n) * by
  return [
    [a[0] + nx, a[1] + ny],
    [b[0] + nx, b[1] + ny],
  ]
}
/** Where two lines cross. */
function swayCross(l1: SwayLine, l2: SwayLine): SwayPoint {
  'worklet'
  const rx = l1[1][0] - l1[0][0]
  const ry = l1[1][1] - l1[0][1]
  const sx = l2[1][0] - l2[0][0]
  const sy = l2[1][1] - l2[0][1]
  const t = ((l2[0][0] - l1[0][0]) * sy - (l2[0][1] - l1[0][1]) * sx) / (rx * sy - ry * sx)
  return [l1[0][0] + rx * t, l1[0][1] + ry * t]
}
/** A curve from `a` to `b` bent by `c`, at `t`: where it is, and the line it goes along there. */
function swayAlong(a: SwayPoint, c: SwayPoint, b: SwayPoint, t: number): SwayLine {
  'worklet'
  const u = 1 - t
  const x = u * u * a[0] + 2 * u * t * c[0] + t * t * b[0]
  const y = u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]
  return [
    [x, y],
    [x + u * (c[0] - a[0]) + t * (b[0] - c[0]), y + u * (c[1] - a[1]) + t * (b[1] - c[1])],
  ]
}

/** The figure at a moment, in the square's units: what moves of it. */
export interface SwayPose {
  /** The neck, under the hair and the top. */
  neck: string
  /** The top, its shoulders sloping from the neck (drawn with a round edge, `SWAY_WIDTHS.edge`). */
  torso: string
  /** The Y of the straps on it. */
  strap: string
  /** Fine: the leather where the straps meet (drawn with a round edge, `SWAY_WIDTHS.patch`), the folds above the waist. */
  patch: string
  folds: string
  /** Fine: the button the Y ends at, on the waistband. */
  button: { cx: number; cy: number }
  /** The arms, each two lines bent at the elbow (drawn `SWAY_WIDTHS.arm` wide, round ended and joined), a hand out of each sleeve. */
  armL: string
  armR: string
  handL: { cx: number; cy: number }
  handR: { cx: number; cy: number }
  /** The trousers; under their hems the shoes, each a line (drawn `SWAY_WIDTHS.shoe` wide, round ended). */
  pants: string
  shoes: string
  /** Fine: the soles' pale line, the hems' turn-ups; the waistband; the seam down the back and a crease down each leg. */
  soles: string
  cuffs: string
  band: string
  seams: string
  /** The hair: moved by (x, y), swung about `SWAY_CROWN` (degrees). */
  hair: { x: number; y: number; turn: number }
  /** The ball, pressed a little flat as it lands, turned (degrees); its shadow. */
  ball: { cy: number; rx: number; ry: number; turn: number }
  shadow: { rx: number; opacity: number }
}

/** Twice the area a shape closes, its sign the way it goes round. */
function swayArea(points: SwayPoint[]): number {
  'worklet'
  let a = 0
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    const q = points[(i + 1) % points.length]
    a += p[0] * q[1] - q[0] * p[1]
  }
  return a
}

/** `q` turned `deg` degrees about `o` (clockwise on the screen above zero). */
function swayTurn(q: SwayPoint, o: SwayPoint, deg: number): SwayPoint {
  'worklet'
  if (deg === 0) return q
  const a = (deg * Math.PI) / 180
  const c = Math.cos(a)
  const n = Math.sin(a)
  const dx = q[0] - o[0]
  const dy = q[1] - o[1]
  return [o[0] + dx * c - dy * n, o[1] + dx * n + dy * c]
}

/**
 * The figure with its sway at `s` (-1..1), the hair's at `behind`, the ball `up` (0 on the floor, 1 at
 * its top) and turned `turn` degrees, its strap as thick as line weight `m` asks; a foot
 * `step` off the floor (0..1 of a step; below zero the left, above it the right); whatever else it is
 * doing dancing in `more`. When `fine` is false, fine-only detail paths (`patch`, `folds`, `band`,
 * `seams`, `soles`, `cuffs`) are skipped and returned as empty strings.
 */
export function swayFrame(
  s: number,
  behind: number,
  up: number,
  m: number,
  turn = 0,
  step = 0,
  fine = true,
  more: SwayMore = SWAY_STILL,
): SwayPose {
  'worklet'
  const dip = SWAY.dip * s * s
  const chest = SWAY.chest * s
  const hips = -SWAY.hips * s
  const lift = more.lift
  // How far the body is down: by its sway, its squat, its feet apart, less what it is off the floor.
  const squat = DANCE_SQUAT.drop * more.squat + 0.25 * more.wide
  const drop = dip + squat - lift
  const spread = DANCE_SQUAT.spread * more.squat + more.wide
  // The top leans from the middle of its waist, its shoulders down as far as it bows.
  const pivot: SwayPoint = [60 + hips, 84 + drop]
  const lean = more.lean
  const bow = more.bow
  const tl = swayTurn([33 + chest, 48 + drop + bow + SWAY.up * s], pivot, lean)
  const tr = swayTurn([87 + chest, 48 + drop + bow - SWAY.up * s], pivot, lean)
  const br: SwayPoint = [80 + hips + spread * 0.2, 84 + drop]
  const bl: SwayPoint = [40 + hips - spread * 0.2, 84 + drop]
  // The shoulders slope from the neck: the top's upper edge bends up at its middle.
  const nape = swayBeside(tl, tr, -2.6)
  const collar = swayBetween(nape[0], nape[1], 0.5)
  const sideL: SwayPoint = [(tl[0] + bl[0]) / 2 - 1.2, (tl[1] + bl[1]) / 2]
  const sideR: SwayPoint = [(tr[0] + br[0]) / 2 + 1.2, (tr[1] + br[1]) / 2]
  const torso = `M${swayPt(tl)} Q${swayPt(collar)} ${swayPt(tr)} Q${swayPt(sideR)} ${swayPt(br)} L${swayPt(bl)} Q${swayPt(sideL)} ${swayPt(tl)} Z`
  // The Y: its arms from the shoulders' edge to the middle of the back, its stem down to the waist, cut
  // where the top's round edge ends.
  const w = (SWAY_STRAP * Math.min(m, SWAY_STRAP_MOST)) / 2
  const e = SWAY_WIDTHS.edge / SWAY_UNIT / 2
  const overL = swayAlong(tl, collar, tr, 0.22)
  const overR = swayAlong(tl, collar, tr, 0.78)
  const cutL = swayBeside(overL[0], overL[1], -e)
  const cutR = swayBeside(overR[0], overR[1], -e)
  const waist = swayBeside(bl, br, e)
  const end = swayBetween(bl, br, 0.5)
  const spine = swayAlong(tl, collar, tr, 0.5)[0]
  const join = swayBetween(spine, end, 0.46)
  // Slipped, the right strap's end goes off the shoulder out over the arm, then down to hang at the hip,
  // swinging behind as the top leans; once off the shoulder its end is cut square.
  const slip = more.slip
  const overArm: SwayPoint = [tr[0] + SWAY_SLIP.arm[0], tr[1] + SWAY_SLIP.arm[1]]
  const atHip: SwayPoint = [br[0] + SWAY_SLIP.hip[0], br[1] + SWAY_SLIP.hip[1]]
  const topR =
    slip > 0
      ? swayTurn(swayAlong(overR[0], overArm, atHip, slip)[0], join, DANCE_FOLLOW.strap * more.trail * slip)
      : overR[0]
  const lOut = swayBeside(overL[0], join, w)
  const lIn = swayBeside(overL[0], join, -w)
  const rOut = swayBeside(topR, join, -w)
  const rIn = swayBeside(topR, join, w)
  const stemL = swayBeside(join, end, w)
  const stemR = swayBeside(join, end, -w)
  // The right strap's end: the shoulder's edge on it, turning to square across it as it slips off.
  const square = Math.min(1, slip * 4)
  const ax = topR[0] - join[0]
  const ay = topR[1] - join[1]
  const al = Math.sqrt(ax * ax + ay * ay)
  const ex = cutR[1][0] - cutR[0][0]
  const ey = cutR[1][1] - cutR[0][1]
  const el = Math.sqrt(ex * ex + ey * ey)
  // Across the strap, the way the shoulder's edge goes.
  const flip = ex * -ay + ey * ax < 0 ? -1 : 1
  const cx = (ex / el) * (1 - square) + ((flip * -ay) / al) * square
  const cy = (ey / el) * (1 - square) + ((flip * ax) / al) * square
  // Through the shoulder's edge (the strap's end set in from it as on the shoulder), then through its end.
  const cutX = topR[0] + (cutR[0][0] - overR[0][0]) * (1 - square)
  const cutY = topR[1] + (cutR[0][1] - overR[0][1]) * (1 - square)
  const cutEnd: SwayLine = [
    [cutX, cutY],
    [cutX + cx, cutY + cy],
  ]
  // Square across the strap where it meets the others.
  const atJoin: SwayLine = [join, [join[0] - ay, join[1] + ax]]
  // The left strap and the stem, one shape; the right strap its own, over them, wound the same way.
  const left: SwayPoint[] = [
    swayCross(lOut, cutL),
    swayCross(lIn, cutL),
    swayCross(lIn, stemR),
    swayCross(stemR, waist),
    swayCross(stemL, waist),
    swayCross(lOut, stemL),
  ]
  const right: SwayPoint[] = [
    swayCross(rIn, cutEnd),
    swayCross(rOut, cutEnd),
    swayCross(rOut, atJoin),
    swayCross(rIn, atJoin),
  ]
  if (swayArea(left) * swayArea(right) < 0) right.reverse()
  const strap = `${swayShape(left)} ${swayShape(right)}`
  let patch = ''
  let folds = ''
  if (fine) {
    // The leather: a shield over the join, its point down the stem.
    const k = w * 1.05
    const len = Math.sqrt((end[0] - join[0]) ** 2 + (end[1] - join[1]) ** 2)
    const ux = (end[0] - join[0]) / len
    const uy = (end[1] - join[1]) / len
    patch = swayShape([
      [join[0] + uy * k - ux * k * 0.8, join[1] - ux * k - uy * k * 0.8],
      [join[0] - uy * k - ux * k * 0.8, join[1] + ux * k - uy * k * 0.8],
      [join[0] + ux * k * 1.5, join[1] + uy * k * 1.5],
    ])
    // Tucked in: a crease each side, running into the waist.
    folds =
      `M${swayPt([bl[0] + 2.5, bl[1] - 13])} Q${swayPt([bl[0] + 4, bl[1] - 7])} ${swayPt([bl[0] + 7.5, bl[1] - 2.5])} ` +
      `M${swayPt([br[0] - 2.5, br[1] - 13])} Q${swayPt([br[0] - 4, br[1] - 7])} ${swayPt([br[0] - 7.5, br[1] - 2.5])}`
  }
  // An arm from the shoulder to the wrist, the hand a little past it; hanging, the wrist rides with the
  // shoulder a little less than all the way. Folded, the elbow comes out by the side and the forearm goes
  // in front, the hand behind the top; each arm is two lines, from the shoulder to the elbow and on to the
  // wrist (hanging, the elbow halfway).
  const fromL: SwayPoint = [tl[0] - 0.5, tl[1] + 5]
  const fromR: SwayPoint = [tr[0] + 0.5, tr[1] + 5]
  const hangL: SwayPoint = [fromL[0] - 5.5 - chest * 0.5, fromL[1] + 27 - SWAY.up * s * 0.3]
  const hangR: SwayPoint = [fromR[0] + 9.5 - chest * 0.5, fromR[1] + 25 + SWAY.up * s * 0.3]
  const fold = more.fold
  const elbowL = swayBetween(
    swayBetween(fromL, hangL, 0.5),
    [fromL[0] - DANCE_FOLD.elbow[0], fromL[1] + DANCE_FOLD.elbow[1]],
    fold,
  )
  const elbowR = swayBetween(
    swayBetween(fromR, hangR, 0.5),
    [fromR[0] + DANCE_FOLD.elbow[0], fromR[1] + DANCE_FOLD.elbow[1]],
    fold,
  )
  const wristL = swayBetween(hangL, [fromL[0] - DANCE_FOLD.wrist[0], fromL[1] + DANCE_FOLD.wrist[1]], fold)
  const wristR = swayBetween(hangR, [fromR[0] + DANCE_FOLD.wrist[0], fromR[1] + DANCE_FOLD.wrist[1]], fold)
  const reachL = 1 + 3.4 / Math.sqrt((wristL[0] - elbowL[0]) ** 2 + (wristL[1] - elbowL[1]) ** 2)
  const reachR = 1 + 3.4 / Math.sqrt((wristR[0] - elbowR[0]) ** 2 + (wristR[1] - elbowR[1]) ** 2)
  const handL = swayBetween(elbowL, wristL, reachL)
  const handR = swayBetween(elbowR, wristR, reachR)
  // The trousers hang from the hips to their hems, which stay on the shoes: a foot off the floor takes
  // its hem up with it, the knee above it going out. Squatting, the knees go out and the feet apart;
  // kicked, a leg swings out to its side.
  const stepL = Math.max(0, -step)
  const stepR = Math.max(0, step)
  const bowed = DANCE_SQUAT.knee * more.squat
  const upL = Math.max(0, -more.knee)
  const upR = Math.max(0, more.knee)
  const kneeL = SWAY.knee * stepL
  const kneeR = SWAY.knee * stepR
  // How far each leg's outer side bows out past the straight line from the hip to the hem.
  const outL = 2.25 + kneeL + bowed + DANCE_KNEE.out * upL
  const outR = 2.25 + kneeR + bowed + DANCE_KNEE.out * upR
  const shinL = (along: number, across: number) => swayShin(-1, stepL, along, across * SWAY_SLIM, spread, lift, upL)
  const shinR = (along: number, across: number) => swayShin(1, stepR, along, across * SWAY_SLIM, spread, lift, upR)
  const wl: SwayPoint = [36 + hips - spread * 0.2, 85 + drop]
  const wr: SwayPoint = [84 + hips + spread * 0.2, 85 + drop]
  const fork: SwayPoint = [60 + hips * 0.55, 97.5 + dip * 0.5 + squat * 0.5 - DANCE_WIDE.fork * more.wide - lift]
  const knees = 97 + dip * 0.5 + squat * 0.6 - lift
  const inL = shinL(0, -12.5)
  const inR = shinR(0, -12.5)
  const hemOutL = shinL(0, 12.5)
  const hemOutR = shinR(0, 12.5)
  const pants =
    `M${swayPt(wl)} L${swayPt(wr)} ` +
    `Q${swayPt([(wr[0] + hemOutR[0]) / 2 + outR, knees - kneeR + DANCE_KNEE.low * upR])} ${swayPt(hemOutR)} ` +
    `L${swayPt(inR)} Q${swayPt([(fork[0] + inR[0]) / 2 + kneeR + bowed, (fork[1] + inR[1]) / 2])} ${swayPt(fork)} ` +
    `Q${swayPt([(fork[0] + inL[0]) / 2 - kneeL - bowed, (fork[1] + inL[1]) / 2])} ${swayPt(inL)} ` +
    `L${swayPt(hemOutL)} ` +
    `Q${swayPt([(wl[0] + hemOutL[0]) / 2 - outL, knees - kneeL + DANCE_KNEE.low * upL])} ${swayPt(wl)} Z`
  let band = ''
  let seams = ''
  if (fine) {
    band = swayShape([wl, wr, [wr[0] + 1.3, wr[1] + 3.2], [wl[0] - 1.3, wl[1] + 3.2]])
    const creaseL: SwayPoint = [46.5 + hips * 0.8 - spread * 0.3, 92 + drop]
    const creaseR: SwayPoint = [73.5 + hips * 0.8 + spread * 0.3, 92 + drop]
    const hemL = shinL(-3.5, -0.5)
    const hemR = shinR(-3.5, -0.5)
    seams =
      `M${swayPt([60 + hips, 88.2 + drop])} L${swayPt(fork)} ` +
      `M${swayPt(creaseL)} Q${swayPt([(creaseL[0] + hemL[0]) / 2 - kneeL * 0.3 - bowed * 0.5, (creaseL[1] + hemL[1]) / 2])} ${swayPt(hemL)} ` +
      `M${swayPt(creaseR)} Q${swayPt([(creaseR[0] + hemR[0]) / 2 + kneeR * 0.3 + bowed * 0.5, (creaseR[1] + hemR[1]) / 2])} ${swayPt(hemR)}`
  }
  // Each leg's own line across it: `along` its shin from the hem, from `inner` to `outer` across.
  const across = (along: number, inner: number, outer: number) =>
    `${swayLine(shinL(along, inner), shinL(along, outer))} ` + swayLine(shinR(along, inner), shinR(along, outer))
  // The head goes with the top: the hair's crown and the neck's top, behind by the hair's sway, leaning with
  // it; whipped, the hair is flung up a little as it swings.
  const headX = SWAY.chest * behind
  const headY = drop - dip + bow
  // Trailing the top, the head turns about the neck's foot, after it.
  const nod = DANCE_FOLLOW.head * more.trail
  const top = swayHead(60, 22)
  const crown = swayTurn(
    swayTurn([top[0] + headX, top[1] + SWAY.dip * behind * behind + headY], pivot, lean),
    collar,
    nod,
  )
  const napeY = swayHead(60, 38)[1] + headY
  const napeL = swayTurn(swayTurn([56 + headX, napeY], pivot, lean), collar, nod)
  const napeR = swayTurn(swayTurn([64 + headX, napeY], pivot, lean), collar, nod)
  const flung = DANCE_WHIP_FLING * Math.abs(more.whip)
  // The ball, on the floor at `up` 0, pressed flat as it lands: a little wider, a little lower.
  const flat = 1 - Math.min(1, up / 0.12)
  const ry = SWAY_BALL.r * (1 - 0.08 * flat)
  const buttonAt = swaySquare(end[0], end[1] + 1.7)
  const handLAt = swaySquare(handL[0], handL[1])
  const handRAt = swaySquare(handR[0], handR[1])
  const crownAt = swaySquare(crown[0], crown[1] - flung)
  return {
    neck: swayShape([napeL, napeR, [collar[0] + 5, collar[1] + 3], [collar[0] - 5, collar[1] + 3]]),
    torso,
    strap,
    patch,
    folds,
    button: { cx: buttonAt[0], cy: buttonAt[1] },
    armL: `M${swayPt(fromL)} L${swayPt(elbowL)} L${swayPt(wristL)}`,
    armR: `M${swayPt(fromR)} L${swayPt(elbowR)} L${swayPt(wristR)}`,
    handL: { cx: handLAt[0], cy: handLAt[1] },
    handR: { cx: handRAt[0], cy: handRAt[1] },
    pants,
    shoes: across(1.5, -8.5, 7.5),
    soles: fine ? across(3.3, -9, 8) : '',
    cuffs: fine ? across(-1.2, -13.2, 11.7) : '',
    band,
    seams,
    hair: {
      x: crownAt[0] - SWAY_CROWN[0],
      y: crownAt[1] - SWAY_CROWN[1],
      turn: -SWAY.hair * behind + lean + more.whip + DANCE_FOLLOW.hair * more.trail,
    },
    ball: {
      cy: SWAY_BALL.floor - ry - SWAY_BALL.rise * up,
      rx: SWAY_BALL.r * (1 + 0.06 * flat),
      ry,
      turn,
    },
    shadow: {
      rx: SWAY_SHADOW.rx * (1 - 0.55 * up),
      opacity: SWAY_SHADOW.opacity * (1 - 0.7 * up),
    },
  }
}

/** Standing still: upright, the ball on the floor. */
export const swayRest = (m: number, fine = true): SwayPose => swayFrame(0, 0, 0, m, 0, 0, fine)

// ---- The dance ----
// The green-screen loop from the trainee clip (偶像练习生, 2018): 2.08 s, `DANCE_FRAMES` frames of 40 ms,
// seen from behind as the mark is, the arms folded in front all the way through:
//   0–3    on the left leg, the right knee up and its foot tucked in behind the left knee (金鸡独立)
//   3–7    the right foot down and out, landing wide
//   7–12   wide, the legs straight, the hair whipped
//   9–26   the right strap pulled out over the arm, caught on the shoulder's edge, then off it, hanging
//   12–25  down into a deep wide squat, bent forward, the top thrown right, then left (铁山靠)
//   25–36  up straight and wide again, the hair whipped again
//   36–46  down once more, the top thrown right
//   46–52  a hop off the left foot, the right knee coming up: on one leg again, the strap back on
// Each move is a track of keys (frame, value, frame, value, …) from 0 to `DANCE_FRAMES`, eased between;
// the frames are the GIF's own. The head, the hair and a slipped strap come after the top as it leans
// (`DANCE_FOLLOW`). The ball waits on the floor.

export const DANCE_FRAMES = 52
/** How far the hair is flung up for each degree it is whipped (grid units). */
const DANCE_WHIP_FLING = 0.05

/**
 * A track ready to play: each key as (frame, value, slope), the slopes such that the value goes on through
 * a key it passes rather than stopping there, never overshooting it, and comes to rest only where it turns
 * or holds (monotone cubic); the loop going round, the first key's slope is the last's.
 */
function danceTrack(keys: readonly number[]): number[] {
  const n = keys.length / 2
  const slope: number[] = []
  for (let i = 0; i + 1 < n; i++) slope.push((keys[2 * i + 3] - keys[2 * i + 1]) / (keys[2 * i + 2] - keys[2 * i]))
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    const a = i === 0 ? slope[n - 2] : slope[i - 1]
    const b = i === n - 1 ? slope[0] : slope[i]
    out.push(keys[2 * i], keys[2 * i + 1], a * b <= 0 ? 0 : (2 * a * b) / (a + b))
  }
  return out
}

const DANCE_KNEE_KEYS = danceTrack([0, 1, 3, 1, 6.5, 0, 46, 0, 50, 1, 52, 1])
const DANCE_WIDE_KEYS = danceTrack([0, 0, 3, 0, 6.5, 9, 45.5, 9, 49, 0, 52, 0])
const DANCE_LIFT = danceTrack([0, 0, 46, 0, 48.5, 3, 51, 0, 52, 0])
// Held down in the squat, the body comes up a little as the top is thrown from one side to the other.
const DANCE_SQUAT_KEYS = danceTrack([
  0, 0, 6.5, 0.2, 8.5, 0, 11, 0, 16.5, 1, 20.5, 0.9, 25, 1, 29.5, 0.1, 35.5, 0, 42.5, 1, 46, 0.8, 48.5, 0, 52, 0,
])
const DANCE_BOW = danceTrack([0, 0, 11, 0, 16.5, 5, 20.5, 4, 25, 5, 29.5, 0, 36, 0, 42.5, 5, 46, 4, 48.5, 0, 52, 0])
const DANCE_LEAN = danceTrack([
  0, 0, 9, 0, 15, 14, 19, 16, 24, -14, 27.5, -5, 30, 0, 36, 0, 42.5, 15, 46, 13, 49, 5, 52, 0,
])
const DANCE_WHIP = danceTrack([0, 0, 7, 0, 8.5, -22, 10.5, 16, 12.5, 0, 31, 0, 32.5, -22, 34.5, 16, 36.5, 0, 52, 0])
// The right strap: pulled out over the arm as the hair is whipped, caught on the shoulder's edge, off it
// with the squat's first throw and hanging by the next; back on with the hop.
const DANCE_SLIP = danceTrack([0, 0, 9, 0, 12.5, 0.42, 15, 0.38, 19, 0.5, 22, 0.72, 26, 1, 47.5, 1, 51, 0, 52, 0])

/** A track's value at frame `f` (0..`DANCE_FRAMES`): a cubic from each key to the next, by their slopes. */
function danceKey(track: readonly number[], f: number): number {
  'worklet'
  for (let i = 0; i + 5 < track.length; i += 3) {
    if (f <= track[i + 3]) {
      const h = track[i + 3] - track[i]
      const t = (f - track[i]) / h
      const t2 = t * t
      const t3 = t2 * t
      return (
        (2 * t3 - 3 * t2 + 1) * track[i + 1] +
        (t3 - 2 * t2 + t) * h * track[i + 2] +
        (3 * t2 - 2 * t3) * track[i + 4] +
        (t3 - t2) * h * track[i + 5]
      )
    }
  }
  return track[track.length - 2]
}

/** What the figure does at `p` (0..1) of the dance: what `swayFrame` takes besides its sway, all of which is still. */
export function danceAt(p: number): SwayMore {
  'worklet'
  const f = (((p % 1) + 1) % 1) * DANCE_FRAMES
  const lean = danceKey(DANCE_LEAN, f)
  const before = danceKey(DANCE_LEAN, (f - DANCE_FOLLOW.lag + DANCE_FRAMES) % DANCE_FRAMES)
  return {
    squat: danceKey(DANCE_SQUAT_KEYS, f),
    wide: danceKey(DANCE_WIDE_KEYS, f),
    bow: danceKey(DANCE_BOW, f),
    lift: danceKey(DANCE_LIFT, f),
    lean,
    knee: danceKey(DANCE_KNEE_KEYS, f),
    fold: 1,
    whip: danceKey(DANCE_WHIP, f),
    slip: Math.min(1, Math.max(0, danceKey(DANCE_SLIP, f))),
    trail: before - lean,
  }
}

/** The figure at `p` (0..1) of the dance. */
export function dancePose(p: number, m: number, fine = true): SwayPose {
  'worklet'
  return swayFrame(0, 0, 0, m, 0, 0, fine, danceAt(p))
}

/** How many poses the film has for each frame of the GIF: between them a renderer goes evenly. */
export const DANCE_FILM_STEPS = 2
/**
 * The dance as poses, `DANCE_FILM_STEPS` for each frame of the GIF, for a renderer with no clock of its own:
 * the last the first again.
 */
export const danceFilm = (m: number): SwayPose[] => {
  const n = DANCE_FRAMES * DANCE_FILM_STEPS
  return Array.from({ length: n + 1 }, (_, i) => dancePose((i % n) / n, m))
}

/**
 * What whoever wears them is drawn in. Each of hair, top, trousers and ball goes from its first colour
 * (lit, above) to its second (below); `…Shade` is what is drawn on it. On a dark ground the top is light
 * and its straps dark.
 */
export interface SwayInk {
  hair: readonly [string, string]
  hairShade: string
  hairShine: string
  skin: string
  top: readonly [string, string]
  topShade: string
  strap: string
  patch: string
  button: string
  pants: readonly [string, string]
  pantsShade: string
  shoes: string
  soles: string
  ball: readonly [string, string]
  ballShade: string
}
export const SWAY_INK: { light: SwayInk; dark: SwayInk } = {
  light: {
    hair: ['#c2c2c8', '#a2a2a9'],
    hairShade: '#8b8b93',
    hairShine: '#e2e2e6',
    skin: '#f0c4a0',
    top: ['#26262b', '#111113'],
    topShade: '#34343a',
    strap: '#ffffff',
    patch: '#74757e',
    button: '#ff7a1a',
    pants: ['#cfd0d7', '#b6b8c1'],
    pantsShade: '#9fa1ab',
    shoes: '#17171a',
    soles: '#ecebe6',
    ball: ['#ff9a4a', '#f06a10'],
    ballShade: '#a8470c',
  },
  dark: {
    hair: ['#b9b9bf', '#93939a'],
    hairShade: '#77777f',
    hairShine: '#dcdce0',
    skin: '#e8bb96',
    top: ['#fbfaf7', '#e4e3de'],
    topShade: '#cfcec8',
    strap: '#1b1b1e',
    patch: '#5c5d66',
    button: '#ff7a1a',
    pants: ['#6c6d77', '#53545d'],
    pantsShade: '#43444c',
    shoes: '#f2f1ed',
    soles: '#a9a9af',
    ball: ['#ff9a4a', '#f06a10'],
    ballShade: '#a8470c',
  },
}
export const swayInk = (dark: boolean): SwayInk => (dark ? SWAY_INK.dark : SWAY_INK.light)
