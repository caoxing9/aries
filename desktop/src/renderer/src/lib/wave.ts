const HEIGHT = 36
const HOLLOW = 0.36
const FRONT = -2.6
const BACK = 5
const FACE = 1.08
const SPEED = 135
const FRAME_MS = 48
const WIDTH = 440
export const SEA_HEIGHT = 76

const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54,
  22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29,
  53, 21,
]

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v))
const mix = (a: number, b: number, t: number): number => a + (b - a) * t
const smooth = (from: number, to: number, v: number): number => {
  const t = clamp((v - from) / (to - from), 0, 1)
  return t * t * (3 - 2 * t)
}
const chance = (x: number): number => {
  const s = Math.sin(x * 127.1 + 2805.3) * 43758.5453
  return s - Math.floor(s)
}

function isMotionReduced(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced') return true
  return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

export const surface = (u: number): number => (u < FRONT || u > BACK ? 0 : Math.exp(-((u / (u < 0 ? 1.15 : 2.3)) ** 2)))

export function ride(from: number, to: number): number {
  const at = clamp(-0.24, from, to)
  let sum = 0
  for (let i = -4; i <= 4; i++) sum += surface(clamp(0, at + i * 0.12 - 0.48, at + i * 0.12 + 0.96))
  return sum / 9
}

const SHADE: [number, number][] = [
  [FRONT, 0.75],
  [mix(FRONT, -FACE, 0.9), 0.84],
  [0, 0.52],
  [BACK * 0.45, 0.24],
  [BACK, 0],
]

export function ink(u: number, up: number, height: number): number {
  const top = surface(u) * height
  if (up < 0 || up > top) return 0
  const next = SHADE.findIndex(([at]) => at >= u)
  if (next < 0) return 0
  const [b, dark] = SHADE[next]
  const [a, before] = SHADE[Math.max(0, next - 1)]
  let v = b > a ? mix(before, dark, (u - a) / (b - a)) : dark
  v += (1 - v) * 0.42 * clamp((up / height - 0.66) / 0.36, 0, 1)
  return v * (1 - smooth(4.5, -4.5, up - (top - HOLLOW * height)))
}

export interface Sea {
  x: number
  height: number
  time: number
  level: number
  shown: number
}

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
    if (top <= 3.5 && chance(col) < side * (0.5 + 0.24 * Math.sin(x * 0.045 + sea.time * 1.3)))
      dots.push([x, water * pitch])
  }
  return dots
}

interface WordMetric {
  el: HTMLElement
  left: number
  width: number
}

export function rollIn(
  { host, row, canvas }: { host: HTMLElement; row: HTMLElement; canvas: HTMLCanvasElement },
  lift: number,
  done: () => void,
): () => void {
  if (isMotionReduced() || (typeof document !== 'undefined' && document.hidden)) {
    done()
    return () => {}
  }

  const pen = canvas.getContext('2d')
  const born = performance.now()
  let last = 0
  let shown = 1
  let frame = 0
  let stopped = false

  let rowLeft = 0
  let right = 0
  let width = WIDTH
  let wordMetrics: WordMetric[] = []
  let scale = (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1
  let pitch = Math.max(2, Math.round(2.5 * scale))
  let dot = Math.max(1, Math.round(1.55 * scale))
  let canvasW = 0
  let canvasH = 0
  let fillColor = ''

  const measure = () => {
    rowLeft = row.offsetLeft
    right = rowLeft + row.offsetWidth
    width = Math.min(host.clientWidth, Math.max(WIDTH, right + 200))
    const children = [...row.children] as HTMLElement[]
    wordMetrics = children.map((el) => ({ el, left: el.offsetLeft, width: el.offsetWidth }))
    scale = (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1
    pitch = Math.max(2, Math.round(2.5 * scale))
    dot = Math.max(1, Math.round(1.55 * scale))
    if (pen) {
      const nextW = Math.round(width * scale)
      const nextH = Math.round(SEA_HEIGHT * scale)
      if (canvasW !== nextW || canvasH !== nextH) {
        canvasW = nextW
        canvasH = nextH
        canvas.style.width = `${width}px`
        canvas.width = nextW
        canvas.height = nextH
      }
      fillColor = getComputedStyle(canvas).color
    }
  }

  measure()

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
  ro?.observe(host)
  ro?.observe(row)

  const cleanup = () => {
    if (stopped) return
    stopped = true
    cancelAnimationFrame(frame)
    ro?.disconnect()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    host.style.removeProperty('--sea')
    row.style.opacity = ''
    for (const word of wordMetrics) word.el.style.transform = ''
    if (pen && canvasW > 0 && canvasH > 0) pen.clearRect(0, 0, canvasW, canvasH)
  }

  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      cleanup()
      done()
    }
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)

  const step = (now: number) => {
    if (stopped) return
    if (isMotionReduced() || (typeof document !== 'undefined' && document.hidden)) {
      cleanup()
      return done()
    }
    frame = requestAnimationFrame(step)
    if (last && now - last < FRAME_MS) return
    last = now
    const age = Math.max(0, now - born) / 1000
    const rolling = age < (width + 40 + BACK * HEIGHT + 20) / SPEED
    if (!rolling) shown *= 0.91
    if (shown < 0.02) {
      cleanup()
      return done()
    }
    const x = width + 40 - SPEED * age
    const height = rolling ? HEIGHT * smooth(width + 40, width - 50, x) : 0
    const ahead = rolling ? Math.max(0, x - (right + 26 + FACE * HEIGHT)) : 0
    const push = ahead < 14 ? (ahead * ahead) / 28 + ahead * 0.5 : ahead
    host.style.setProperty('--sea', (rolling ? smooth(0, 0.35, age) : shown).toFixed(3))
    row.style.opacity = rolling ? smooth(width + 30, width - 40, x).toFixed(3) : ''
    for (const word of wordMetrics) {
      const from = rowLeft + word.left + push - x
      const up = height > 2 ? Math.max(0, height * ride(from / height, (from + word.width) / height) - 22) : 0
      const bob = Math.sin(age * 5 + word.left * 0.03) * 1.5 * smooth(4, 60, push)
      word.el.style.transform = `translate(${(push - up * 0.25).toFixed(1)}px, ${(bob - up - lift * shown).toFixed(1)}px)`
    }

    if (!pen || canvasW <= 0 || canvasH <= 0) return
    pen.clearRect(0, 0, canvasW, canvasH)
    pen.fillStyle = fillColor
    const sea = { x, height, time: now / 1000, level: smooth(0, 0.7, age), shown }
    for (const [left, top] of seaDots(sea, width, pitch / scale, dot / scale))
      pen.fillRect(Math.round(left * scale), Math.round(top * scale), dot, dot)
  }

  step(born)
  return cleanup
}
