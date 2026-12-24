// A thin wave of dots that runs once from right to left, bringing words along
// ahead of it, passing under them once they are in place and out at the left;
// then the water ebbs away and nothing is drawn any more (`rollIn`).
// Lengths along and up the wave (`u`) are in units of its height, from its
// crest: ahead of it negative, behind it positive.

/** The wave's height, and how far under its surface it is hollow. */
const HEIGHT = 36
const HOLLOW = 0.36
/** Where its front starts and its back ends. */
const FRONT = -2.6
const BACK = 5
/** How far ahead of its crest it carries what it pushes. */
const FACE = 1.08
/** Pixels a second. */
const SPEED = 135
const FRAME_MS = 48
/** The sea's own size: its box is as wide as its words need, at least this. */
const WIDTH = 440
export const SEA_HEIGHT = 76

// prettier-ignore
const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
]

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v))
const mix = (a: number, b: number, t: number): number => a + (b - a) * t
/** 0 at `from`, 1 at `to`, eased between; `from` may be the greater. */
const smooth = (from: number, to: number, v: number): number => {
  const t = clamp((v - from) / (to - from), 0, 1)
  return t * t * (3 - 2 * t)
}
const chance = (x: number): number => {
  const s = Math.sin(x * 127.1 + 2805.3) * 43758.5453
  return s - Math.floor(s)
}

/** How high the wave stands at `u`: steeper ahead than behind. */
export const surface = (u: number): number => (u < FRONT || u > BACK ? 0 : Math.exp(-((u / (u < 0 ? 1.15 : 2.3)) ** 2)))

/** How high what lies from `from` to `to` rides on it: felt a little before the wave is there, and rounded off. */
export function ride(from: number, to: number): number {
  const at = clamp(-0.24, from, to)
  let sum = 0
  for (let i = -4; i <= 4; i++) sum += surface(clamp(0, at + i * 0.12 - 0.48, at + i * 0.12 + 0.96))
  return sum / 9
}

/** How dark the wave is along it: dots crowd down its face and scatter along its back. */
const SHADE: [number, number][] = [
  [FRONT, 0.75],
  [mix(FRONT, -FACE, 0.9), 0.84],
  [0, 0.52],
  [BACK * 0.45, 0.24],
  [BACK, 0],
]

/** The ink (0–1) of a wave `height` px high at `u`, `up` px over the water. */
export function ink(u: number, up: number, height: number): number {
  const top = surface(u) * height
  if (up < 0 || up > top) return 0
  const next = SHADE.findIndex(([at]) => at >= u)
  if (next < 0) return 0
  const [b, dark] = SHADE[next]
  const [a, before] = SHADE[Math.max(0, next - 1)]
  let v = b > a ? mix(before, dark, (u - a) / (b - a)) : dark
  // The crest caught again at the top; then what is under the skin of water let go.
  v += (1 - v) * 0.42 * clamp((up / height - 0.66) / 0.36, 0, 1)
  return v * (1 - smooth(4.5, -4.5, up - (top - HOLLOW * height)))
}

export interface Sea {
  /** Where the wave's crest is, and how high it stands. */
  x: number
  height: number
  /** Seconds, for the ripples. */
  time: number
  /** How far the water has come up (0–1), and how much of it is there still. */
  level: number
  shown: number
}

/** The dots of `sea` in a box of `width` × `SEA_HEIGHT`, on a grid of `pitch`; `dot`, their size. */
export function seaDots(sea: Sea, width: number, pitch: number, dot: number): [number, number][] {
  const dots: [number, number][] = []
  const lowest = Math.floor((SEA_HEIGHT - dot) / pitch)
  for (let col = 0; col * pitch + dot <= width; col++) {
    const x = col * pitch
    const side = smooth(0, 34, x) * smooth(0, 90, width - x) * sea.shown
    if (!side) continue
    const ripple = 4.4 + 1.6 * Math.sin(x * 0.052 + sea.time * 1.1) + 1.1 * Math.sin(x * 0.113 + sea.time * 1.7 + 2)
    const water = Math.min(lowest, Math.floor((SEA_HEIGHT - sea.level * ripple) / pitch))
    const u = sea.height > 2 ? (x - sea.x) / sea.height : Infinity
    const top = surface(u) * sea.height
    if (top > 0)
      for (let row = Math.max(0, Math.floor((SEA_HEIGHT - 3 - top) / pitch)); row < water; row++) {
        const v = ink(u, SEA_HEIGHT - 3 - row * pitch, sea.height) ** 0.8 * side
        if (v > (BAYER[(row & 7) * 8 + (col & 7)] + 0.5) / 64) dots.push([x, row * pitch])
      }
    // The still water is a row of glints, which leaves off where the wave lifts it.
    if (top <= 3.5 && chance(col) < side * (0.5 + 0.24 * Math.sin(x * 0.045 + sea.time * 1.3)))
      dots.push([x, water * pitch])
  }
  return dots
}

/**
 * Runs the wave once on `canvas`, moving each of `words` (children of `row`, laid out where they end up) with it,
 * then calls `done`. `--sea` on `host` says how much of the sea is there (0–1), for what makes room for it.
 * `lift`: how far over their place the words are while there is water under them. Returns its stop.
 */
export function rollIn(
  { host, row, canvas }: { host: HTMLElement; row: HTMLElement; canvas: HTMLCanvasElement },
  lift: number,
  done: () => void,
): () => void {
  const pen = canvas.getContext('2d')
  const words = () => [...row.children] as HTMLElement[]
  const born = performance.now()
  let last = 0
  let shown = 1
  let frame = 0

  const stop = () => {
    cancelAnimationFrame(frame)
    host.style.removeProperty('--sea')
    row.style.opacity = ''
    for (const word of words()) word.style.transform = ''
    pen?.clearRect(0, 0, canvas.width, canvas.height)
  }
  const step = (now: number) => {
    frame = requestAnimationFrame(step)
    if (now - last < FRAME_MS) return
    last = now
    const age = Math.max(0, now - born) / 1000
    const right = row.offsetLeft + row.offsetWidth
    const width = Math.min(host.clientWidth, Math.max(WIDTH, right + 200))
    const rolling = age < (width + 40 + BACK * HEIGHT + 20) / SPEED
    if (!rolling) shown *= 0.91
    if (shown < 0.02) {
      stop()
      return done()
    }
    const x = width + 40 - SPEED * age
    const height = rolling ? HEIGHT * smooth(width + 40, width - 50, x) : 0
    // The words ahead of it, until they are in place.
    const ahead = rolling ? Math.max(0, x - (right + 26 + FACE * HEIGHT)) : 0
    const push = ahead < 14 ? (ahead * ahead) / 28 + ahead * 0.5 : ahead
    host.style.setProperty('--sea', (rolling ? smooth(0, 0.35, age) : shown).toFixed(3))
    row.style.opacity = rolling ? smooth(width + 30, width - 40, x).toFixed(3) : ''
    for (const word of words()) {
      const from = row.offsetLeft + word.offsetLeft + push - x
      const up = height > 2 ? Math.max(0, height * ride(from / height, (from + word.offsetWidth) / height) - 22) : 0
      const bob = Math.sin(age * 5 + word.offsetLeft * 0.03) * 1.5 * smooth(4, 60, push)
      word.style.transform = `translate(${(push - up * 0.25).toFixed(1)}px, ${(bob - up - lift * shown).toFixed(1)}px)`
    }

    if (!pen) return
    // Whole pixels of the screen, so that each dot is sharp.
    const scale = devicePixelRatio || 1
    const pitch = Math.max(2, Math.round(2.5 * scale))
    const dot = Math.max(1, Math.round(1.55 * scale))
    canvas.style.width = `${width}px`
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(SEA_HEIGHT * scale)
    pen.fillStyle = getComputedStyle(canvas).color
    const sea = { x, height, time: now / 1000, level: smooth(0, 0.7, age), shown }
    for (const [left, top] of seaDots(sea, width, pitch / scale, dot / scale))
      pen.fillRect(Math.round(left * scale), Math.round(top * scale), dot, dot)
  }
  step(born)
  return stop
}
