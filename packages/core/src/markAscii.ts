// The suspenders, typed out: whoever wears them drawn in a console's characters, a screen of text a frame
// as the dance goes (`asciiDance`). Each pose of the drawn mark (mark.ts's `dancePose`) is laid on a grid of
// character cells over its square; what each cell shows is whatever of the figure covers most of it:
// the hair '@', the top the code it runs (sing();dance();rap();basketball();, going on a step a frame),
// the trousers each leg's own slant, the shoes '=', the button 'o', the ball 'O'. The straps and the
// arms are lines, and the edge of each shape, too: each cell the character its line goes as there
// ('|', '/', '\', '-', '_', the hair's sides '(' and ')'). The frames step as the GIF does, 25 a second.

import {
  DANCE_FRAMES,
  dancePose,
  MARK_VIEW,
  SWAY_BALL,
  SWAY_CROWN,
  SWAY_HAIR,
  SWAY_TIMING,
  SWAY_WIDTHS,
  swayRest,
  type SwayPose,
} from './mark'

/** What a cell shows of the figure; ' ' nothing. */
export type AsciiPart = ' ' | 'hair' | 'neck' | 'top' | 'strap' | 'button' | 'arm' | 'pants' | 'shoe' | 'ball'

/** The grid: so many cells across and down the square, each about as wide as a monospace character is to its line. */
export const ASCII_GRID = { cols: 44, rows: 26 } as const
/** What the top is written with, going on a step each frame. */
export const ASCII_CODE = 'sing();dance();rap();basketball();'
/** How long a frame is shown (ms): the GIF's own. */
export const ASCII_FRAME = SWAY_TIMING.dance / DANCE_FRAMES

/** Each part's colour, for a dark ground and a light one; the straps stand out from the top, as the icon's Y. */
export const ASCII_INK: Record<'dark' | 'light', Record<Exclude<AsciiPart, ' '>, string>> = {
  dark: {
    hair: '#c9c9cf',
    neck: '#d9b49a',
    top: '#62626c',
    strap: '#ffffff',
    button: '#f0812e',
    arm: '#8a8a94',
    pants: '#9a9aa4',
    shoe: '#ffffff',
    ball: '#f0812e',
  },
  light: {
    hair: '#6e6e76',
    neck: '#b48a70',
    top: '#a2a2aa',
    strap: '#111114',
    button: '#e0661a',
    arm: '#7a7a84',
    pants: '#5e5e68',
    shoe: '#111114',
    ball: '#e0661a',
  },
}

/**
 * Below this size (px) a cell is well under a pixel, a character in it only a faint grey: the frame is
 * drawn as blocks (`asciiBlocks`), each cell of the figure filled whole, in `ASCII_BLOCK_INK`.
 */
export const ASCII_TYPED_MIN = 64

/**
 * Each part's colour as blocks: the same figure, its top and trousers apart as solid shapes and the
 * straps' Y on the top, so it reads as a figure at the size of a line of text.
 */
export const ASCII_BLOCK_INK: Record<'dark' | 'light', Record<Exclude<AsciiPart, ' '>, string>> = {
  dark: {
    hair: '#ececf0',
    neck: '#e3bda2',
    top: '#7c7c88',
    strap: '#ffffff',
    button: '#ff8a33',
    arm: '#c4c4cc',
    pants: '#c4c4cc',
    shoe: '#ffffff',
    ball: '#ff8a33',
  },
  light: {
    hair: '#2e2e34',
    neck: '#a97c60',
    top: '#8c8c96',
    strap: '#111114',
    button: '#e0661a',
    arm: '#46464e',
    pants: '#46464e',
    shoe: '#111114',
    ball: '#e0661a',
  },
}

type Pt = [number, number]
/** A shape: closed polygons (any of them holding a point holds it), or lines drawn `width` wide. */
interface Shape {
  part: Exclude<AsciiPart, ' '>
  polys: Pt[][]
  lines: Pt[][]
  width: number
  halfW2: number
  /** What it covers at most: left, top, right, bottom. */
  box: [number, number, number, number]
}

const HAIR_BASE = flatten(SWAY_HAIR)
const REST_BALL_CY = swayRest(1).ball.cy
const CIRCLE_COS = Array.from({ length: 20 }, (_, i) => Math.cos((i * Math.PI) / 10))
const CIRCLE_SIN = Array.from({ length: 20 }, (_, i) => Math.sin((i * Math.PI) / 10))

/** A path's lines, its curves cut into short straight steps; one list of points for each `M`. */
function flatten(d: string, map: (p: Pt) => Pt = (p) => p): Pt[][] {
  const out: Pt[][] = []
  let cur: Pt[] = []
  let at: Pt = [0, 0]
  for (const m of d.matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
    const n = [...m[2].matchAll(/-?[\d.]+/g)].map((q) => Number(q[0]))
    const op = m[1]
    if (op === 'M') {
      if (cur.length) out.push(cur)
      at = [n[0], n[1]]
      cur = [map(at)]
    } else if (op === 'L') {
      at = [n[0], n[1]]
      cur.push(map(at))
    } else if (op === 'Q') {
      const [c, e]: Pt[] = [
        [n[0], n[1]],
        [n[2], n[3]],
      ]
      for (let i = 1; i <= 6; i++) {
        const t = i / 6
        const u = 1 - t
        cur.push(
          map([u * u * at[0] + 2 * u * t * c[0] + t * t * e[0], u * u * at[1] + 2 * u * t * c[1] + t * t * e[1]]),
        )
      }
      at = e
    } else if (op === 'C') {
      const [c1, c2, e]: Pt[] = [
        [n[0], n[1]],
        [n[2], n[3]],
        [n[4], n[5]],
      ]
      for (let i = 1; i <= 8; i++) {
        const t = i / 8
        const u = 1 - t
        const a = u * u * u
        const b = 3 * u * u * t
        const c = 3 * u * t * t
        const e3 = t * t * t
        cur.push(map([a * at[0] + b * c1[0] + c * c2[0] + e3 * e[0], a * at[1] + b * c1[1] + c * c2[1] + e3 * e[1]]))
      }
      at = e
    }
  }
  if (cur.length) out.push(cur)
  return out
}

/** A circle, as a polygon. */
const circle = (cx: number, cy: number, r: number): Pt[] =>
  Array.from({ length: 20 }, (_, i) => [cx + r * CIRCLE_COS[i], cy + r * CIRCLE_SIN[i]])

function inside(poly: Pt[], x: number, y: number): boolean {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i]
    const pj = poly[j]
    const yi = pi[1]
    const yj = pj[1]
    if (yi > y !== yj > y && x < ((pj[0] - pi[0]) * (y - yi)) / (yj - yi) + pi[0]) hit = !hit
  }
  return hit
}

/** The nearest of a shape's edges to (x, y): how far, and the way it goes. */
function nearest(shape: Shape, x: number, y: number): { d: number; dx: number; dy: number } {
  let bestD2 = Infinity
  let bestDx = 1
  let bestDy = 0
  const each = (list: Pt[], closed: boolean) => {
    const n = list.length
    const limit = closed ? n : n - 1
    for (let i = 0; i < limit; i++) {
      const a = list[i]
      const b = list[i + 1 === n ? 0 : i + 1]
      const vx = b[0] - a[0]
      const vy = b[1] - a[1]
      const l2 = vx * vx + vy * vy
      if (!l2) continue
      let t = ((x - a[0]) * vx + (y - a[1]) * vy) / l2
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const rx = a[0] + vx * t - x
      const ry = a[1] + vy * t - y
      const d2 = rx * rx + ry * ry
      if (d2 < bestD2) {
        bestD2 = d2
        bestDx = vx
        bestDy = vy
      }
    }
  }
  for (const p of shape.polys) each(p, true)
  if (shape.lines !== shape.polys) {
    for (const l of shape.lines) each(l, false)
  }
  return { d: Math.sqrt(bestD2), dx: bestDx, dy: bestDy }
}

function withinDist2(lists: Pt[][], closed: boolean, x: number, y: number, maxD2: number): boolean {
  for (let p = 0; p < lists.length; p++) {
    const list = lists[p]
    const n = list.length
    const limit = closed ? n : n - 1
    for (let i = 0; i < limit; i++) {
      const a = list[i]
      const b = list[i + 1 === n ? 0 : i + 1]
      const vx = b[0] - a[0]
      const vy = b[1] - a[1]
      const l2 = vx * vx + vy * vy
      if (!l2) continue
      let t = ((x - a[0]) * vx + (y - a[1]) * vy) / l2
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const rx = a[0] + vx * t - x
      const ry = a[1] + vy * t - y
      if (rx * rx + ry * ry <= maxD2) return true
    }
  }
  return false
}

function holds(shape: Shape, x: number, y: number): boolean {
  const b = shape.box
  if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return false
  for (let i = 0; i < shape.polys.length; i++) if (inside(shape.polys[i], x, y)) return true
  if (shape.lines.length) {
    if (shape.polys.length && withinDist2(shape.polys, true, x, y, shape.halfW2)) return true
    if (shape.lines !== shape.polys && withinDist2(shape.lines, false, x, y, shape.halfW2)) return true
  }
  return false
}

/** The figure's shapes, the topmost first. */
function shapesOf(pose: SwayPose, ballCy: number): Shape[] {
  const W = SWAY_WIDTHS
  const turn = (pose.hair.turn * Math.PI) / 180
  const cosT = Math.cos(turn)
  const sinT = Math.sin(turn)
  const [cx, cy] = SWAY_CROWN
  const hx = pose.hair.x
  const hy = pose.hair.y
  const hairPolys: Pt[][] = HAIR_BASE.map((poly) =>
    poly.map((p): Pt => {
      const dx = p[0] - cx
      const dy = p[1] - cy
      return [cx + dx * cosT - dy * sinT + hx, cy + dx * sinT + dy * cosT + hy]
    }),
  )
  const shape = (part: Shape['part'], polys: Pt[][], lines: Pt[][] = [], width = 0): Shape => {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const scan = (lists: Pt[][]) => {
      for (let i = 0; i < lists.length; i++) {
        const list = lists[i]
        for (let j = 0; j < list.length; j++) {
          const px = list[j][0]
          const py = list[j][1]
          if (px < minX) minX = px
          if (px > maxX) maxX = px
          if (py < minY) minY = py
          if (py > maxY) maxY = py
        }
      }
    }
    scan(polys)
    if (lines !== polys) scan(lines)
    const pad = width / 2
    return { part, polys, lines, width, halfW2: pad * pad, box: [minX - pad, minY - pad, maxX + pad, maxY + pad] }
  }
  const torso = flatten(pose.torso)
  return [
    shape('hair', hairPolys),
    shape('button', [circle(pose.button.cx, pose.button.cy, W.button * 1.6)]),
    shape('strap', flatten(pose.strap)),
    // The top drawn with its round edge: its outline, as wide again as half that edge.
    shape('top', torso, torso, W.edge),
    shape('neck', flatten(pose.neck)),
    shape('arm', [], flatten(pose.armL).concat(flatten(pose.armR)), W.arm),
    shape('pants', flatten(pose.pants)),
    shape('shoe', [], flatten(pose.shoes), W.shoe),
    shape('ball', [circle(SWAY_BALL.cx, ballCy, SWAY_BALL.r)]),
  ]
}

/** The character a line going (dx, dy) on the screen is drawn with, in cells `w` wide and `h` tall. */
function slant(dx: number, dy: number, w: number, h: number): string {
  let a = (Math.atan2(dy / h, dx / w) * 180) / Math.PI
  a = ((a % 180) + 180) % 180
  if (a < 22.5 || a >= 157.5) return '-'
  if (a < 67.5) return '\\'
  if (a < 112.5) return '|'
  return '/'
}

/** A stretch of a row all of one part, for a renderer that colours them. */
export interface AsciiRun {
  text: string
  part: AsciiPart
}
/** One frame: the grid's rows, each its characters, the part each one is of and the two as runs. */
export interface AsciiFrame {
  text: string[]
  parts: AsciiPart[][]
  runs: AsciiRun[][]
}

/** The figure `pose` typed out, its top's code gone on `tick` steps. */
export function asciiFrame(pose: SwayPose, tick = 0, grid: { cols: number; rows: number } = ASCII_GRID): AsciiFrame {
  const { cols, rows } = grid
  const w = MARK_VIEW / cols
  const h = MARK_VIEW / rows
  const ballCy = REST_BALL_CY
  const shapes = shapesOf(pose, ballCy)
  // The legs' slants: from the middle of each hip to its hem's.
  const pts = [...pose.pants.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((q): Pt => [Number(q[1]), Number(q[2])])
  const [wl, wr, , hemOutR, inR, , fork, , inL, hemOutL] = pts
  const legL = slant(
    (hemOutL[0] + inL[0]) / 2 - (wl[0] + fork[0]) / 2,
    (hemOutL[1] + inL[1]) / 2 - (wl[1] + fork[1]) / 2,
    w,
    h,
  )
  const legR = slant(
    (hemOutR[0] + inR[0]) / 2 - (wr[0] + fork[0]) / 2,
    (hemOutR[1] + inR[1]) / 2 - (wr[1] + fork[1]) / 2,
    w,
    h,
  )
  const band = Math.max(wl[1], wr[1]) + h * 0.6
  const text: string[] = []
  const parts: AsciiPart[][] = []
  const S = 3
  const counts = new Int32Array(shapes.length)
  for (let r = 0; r < rows; r++) {
    let line = ''
    const row: AsciiPart[] = []
    for (let c = 0; c < cols; c++) {
      // What covers each of a few points across the cell: the topmost shape there.
      counts.fill(0)
      let total = 0
      // How low in the cell what covers it is, on the whole (0 its top row of points, S - 1 its bottom).
      let low = 0
      for (let i = 0; i < S; i++) {
        const x = (c + (i + 0.5) / S) * w
        for (let j = 0; j < S; j++) {
          const y = (r + (j + 0.5) / S) * h
          for (let si = 0; si < shapes.length; si++) {
            if (holds(shapes[si], x, y)) {
              counts[si]++
              total++
              low += j
              break
            }
          }
        }
      }
      if (total < 3) {
        line += ' '
        row.push(' ')
        continue
      }
      let topIdx = 0
      let most = -1
      for (let si = 0; si < shapes.length; si++) {
        const k = counts[si]
        if (k > most) {
          most = k
          topIdx = si
        }
      }
      const top = shapes[topIdx]
      const x = (c + 0.5) * w
      const y = (r + 0.5) * h
      // Whole: nothing of the ground in the cell, so it is inside the figure rather than on its edge.
      const whole = total === S * S
      let ch: string
      // An edge going across: along the cell's foot where the shape is below it, else through its middle.
      const below = low / total > (S - 1) / 2
      const edge = () => {
        const e = nearest(top, x, y)
        const s = slant(e.dx, e.dy, w, h)
        return s === '-' && below ? '_' : s
      }
      switch (top.part) {
        case 'strap':
        case 'arm':
          ch = edge()
          break
        case 'shoe':
          ch = '='
          break
        case 'button':
          ch = 'o'
          break
        case 'ball': {
          // Round: its top . - - . and its foot ' - - ', its sides ( and ).
          const off = Math.abs(x - SWAY_BALL.cx) > SWAY_BALL.r * 0.5
          if (whole) ch = 'O'
          else if (y < ballCy - SWAY_BALL.r * 0.4) ch = off ? '.' : '-'
          else if (y > ballCy + SWAY_BALL.r * 0.4) ch = off ? "'" : '-'
          else ch = x < SWAY_BALL.cx ? '(' : ')'
          break
        }
        case 'hair': {
          if (whole) ch = '@'
          else {
            const s = edge()
            ch = s === '|' ? (x < pose.hair.x + SWAY_CROWN[0] ? '(' : ')') : s
          }
          break
        }
        case 'top':
          ch = whole
            ? ASCII_CODE[(((r * 7 + c + tick) % ASCII_CODE.length) + ASCII_CODE.length) % ASCII_CODE.length]
            : edge()
          break
        case 'pants':
          ch = whole ? (y < band ? '=' : x < fork[0] ? legL : legR) : edge()
          break
        default:
          ch = ':'
      }
      line += ch
      row.push(top.part)
    }
    text.push(line)
    parts.push(row)
  }
  return { text, parts, runs: text.map((line, r) => runsOf(line, parts[r])) }
}

function runsOf(line: string, parts: AsciiPart[]): AsciiRun[] {
  const runs: AsciiRun[] = []
  for (let c = 0; c < line.length; c++) {
    const last = runs[runs.length - 1]
    if (last && last.part === parts[c]) last.text += line[c]
    else runs.push({ text: line[c], part: parts[c] })
  }
  return runs
}

/** The dance typed out: a frame for each of the GIF's, at line weight `m`. */
export const asciiDance = (m = 1, grid: { cols: number; rows: number } = ASCII_GRID): AsciiFrame[] =>
  Array.from({ length: DANCE_FRAMES }, (_, i) => asciiFrame(dancePose(i / DANCE_FRAMES, m), i, grid))

const typed: AsciiFrame[] = []
let still: AsciiFrame | null = null
/** The dance's frame `i` (any whole number, going round), typed out once and kept. */
export function asciiDanceAt(i: number): AsciiFrame {
  const k = ((Math.floor(i) % DANCE_FRAMES) + DANCE_FRAMES) % DANCE_FRAMES
  typed[k] ??= asciiFrame(dancePose(k / DANCE_FRAMES, 1), k)
  return typed[k]
}
/** Standing still, typed out (kept). */
export function asciiRest(): AsciiFrame {
  still ??= asciiFrame(swayRest(1))
  return still
}
/** Which frame of the dance it is at `ms` (a clock all the marks share, so they dance together). */
export const asciiTick = (ms: number) => Math.floor(ms / ASCII_FRAME)

/** A part of a frame as blocks: every cell of it, as one path over the square (`MARK_VIEW` across). */
export interface AsciiBlock {
  part: Exclude<AsciiPart, ' '>
  d: string
}
const blocked = new WeakMap<AsciiFrame, AsciiBlock[]>()
/**
 * The frame as blocks: for each part a path, each row's run of it a rectangle. One path a part, so the
 * cells side by side meet without a seam between them.
 */
export function asciiBlocks(frame: AsciiFrame): AsciiBlock[] {
  const kept = blocked.get(frame)
  if (kept) return kept
  const rows = frame.runs.length
  const cols = frame.text[0]?.length ?? 1
  const w = MARK_VIEW / cols
  const h = MARK_VIEW / rows
  const paths = new Map<AsciiBlock['part'], string[]>()
  const n = (v: number) => Number(v.toFixed(2))
  frame.runs.forEach((runs, r) => {
    let c = 0
    for (const run of runs) {
      if (run.part !== ' ') {
        const list = paths.get(run.part) ?? []
        list.push(`M${n(c * w)},${n(r * h)}h${n(run.text.length * w)}v${n(h)}h${n(-run.text.length * w)}z`)
        paths.set(run.part, list)
      }
      c += run.text.length
    }
  })
  const blocks = [...paths].map(([part, d]) => ({ part, d: d.join('') }))
  blocked.set(frame, blocks)
  return blocks
}
