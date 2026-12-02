// Aries's mark made small, for "the agent is at work": the app icon's magic
// circle (desktop's shell/Mark.tsx, assets/app-icon/gen_icon.py) with what
// still reads at 16px: the outer ring, broken into runes, turning; the
// eight-pointed star {8/3}, drawn in its one stroke, held and let go; the
// octagon at its heart. The Mac app draws it in SVG with CSS, the phone in
// react-native-svg with Reanimated, from these paths and timings.

/** The drawing's square side (viewBox 0 0 1024 1024). */
export const MARK_VIEW = 1024
const C = MARK_VIEW / 2

const pol = (r: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180
  return [C + r * Math.cos(a), C + r * Math.sin(a)]
}
const at = (p: [number, number]) => p.map((v) => v.toFixed(1)).join(',')

export const RING_R = 448
/** The ring's stroke: thick enough to stay a line at 16px (about 1px there). */
export const RING_WIDTH = 64
/** The ring broken into its runes: dashes and gaps along its length. */
export const RING_DASH = '170 70'

const STAR_R = 372
const POINTS = Array.from({ length: 8 }, (_, i) => pol(STAR_R, -90 + i * 45))
/** {8/3}: from the top, every third of the eight points, in one stroke. */
export const STAR = 'M' + Array.from({ length: 9 }, (_, i) => at(POINTS[(i * 3) % 8])).join(' L')
/** The star's length: eight chords, each 2·r·sin(67.5°). */
export const STAR_LENGTH = Math.ceil(8 * 2 * STAR_R * Math.sin((67.5 * Math.PI) / 180))
export const STAR_WIDTH = 56

/** The octagon at the star's heart. */
export const OCTAGON = 'M' + Array.from({ length: 8 }, (_, i) => at(pol(170, -90 + 22.5 + i * 45))).join(' L') + ' Z'
export const OCTAGON_WIDTH = 40

/** How it moves (ms): the ring's turn, and the star's cast (drawn, held, let go). */
export const MARK_TIMING = { turn: 5000, cast: 2400 } as const
