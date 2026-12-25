import { deflateSync, inflateSync } from 'node:zlib'
import type { MenuBarSide } from '../shared/island'

const SCALE = 2
const HEIGHT = 22
const PAD = 8
const MARK = 18
const ICON = 15
const DIGIT_ADVANCE = 9
const DIGIT_GAP = 1
const DIGIT_W = 8
const DIGIT_H = 11.5

type Tone = [number, number, number]

const TONES: Record<'waiting' | 'running' | 'failed' | 'limited' | 'done', Tone> = {
  waiting: [0xfc, 0xd3, 0x4d],
  running: [0x7d, 0xd3, 0xfc],
  failed: [0xf8, 0x71, 0x71],
  limited: [0xd4, 0xd4, 0xd8],
  done: [0x6e, 0xe7, 0xb7],
}

export interface TrayCounts {
  waiting: number
  running: number
  failed: number
  limited: number
  done: number
  side: MenuBarSide
}

export interface DecodedAlpha {
  width: number
  height: number
  alpha: Uint8Array
}

interface Segment {
  x1: number
  y1: number
  x2: number
  y2: number
}

interface Arc {
  cx: number
  cy: number
  r: number
  a0: number
  a1: number
}

interface Shape {
  segments: Segment[]
  arcs?: Arc[]
  dots?: [number, number][]
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  out.set(data, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const stride = width * 4
  const raw = Buffer.allocUnsafe((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1)
    raw[rowAt] = 0
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowAt + 1)
  }
  const idat = deflateSync(raw, { level: 6 })
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

export function decodePngAlpha(png: Buffer): DecodedAlpha | null {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) return null
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idats: Buffer[] = []
  let pos = 8
  while (pos + 12 <= png.length) {
    const len = png.readUInt32BE(pos)
    const type = png.toString('ascii', pos + 4, pos + 8)
    if (pos + 12 + len > png.length) break
    const data = png.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR' && len >= 13) {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idats.push(data)
    } else if (type === 'IEND') {
      break
    }
    pos += 12 + len
  }
  if (!width || !height || bitDepth !== 8 || (colorType !== 6 && colorType !== 4 && colorType !== 2 && colorType !== 0))
    return null
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1
  const stride = width * bpp
  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idats))
  } catch {
    return null
  }
  if (raw.length < (stride + 1) * height) return null
  const prev = new Uint8Array(stride)
  const curr = new Uint8Array(stride)
  const alpha = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    const rowOffset = y * (stride + 1)
    const filter = raw[rowOffset]
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOffset + 1 + i]
      const a = i >= bpp ? curr[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      let v = x
      if (filter === 1) v = (x + a) & 0xff
      else if (filter === 2) v = (x + b) & 0xff
      else if (filter === 3) v = (x + ((a + b) >>> 1)) & 0xff
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff
      curr[i] = v
    }
    for (let x = 0; x < width; x++) {
      alpha[y * width + x] = colorType === 6 ? curr[x * 4 + 3] : colorType === 4 ? curr[x * 2 + 1] : 255
    }
    prev.set(curr)
  }
  return { width, height, alpha }
}

function polyline(points: [number, number][]): Segment[] {
  const out: Segment[] = []
  for (let i = 1; i < points.length; i++) {
    out.push({ x1: points[i - 1][0], y1: points[i - 1][1], x2: points[i][0], y2: points[i][1] })
  }
  return out
}

function sampleArc(cx: number, cy: number, r: number, a0: number, a1: number, steps = 16): Segment[] {
  const pts: [number, number][] = []
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r])
  }
  return polyline(pts)
}

function sampleEllipse(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number, steps = 20): Segment[] {
  const pts: [number, number][] = []
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps
    pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry])
  }
  return polyline(pts)
}

const ICONS: Record<'waiting' | 'running' | 'failed' | 'limited' | 'done', { shape: Shape; width: number }> = {
  done: {
    width: 3,
    shape: {
      segments: polyline([
        [20, 6],
        [9, 17],
        [4, 12],
      ]),
    },
  },
  running: {
    width: 2.8,
    shape: {
      segments: [
        { x1: 12, y1: 3, x2: 12, y2: 21 },
        { x1: 3, y1: 12, x2: 21, y2: 12 },
        { x1: 5.64, y1: 5.64, x2: 18.36, y2: 18.36 },
        { x1: 18.36, y1: 5.64, x2: 5.64, y2: 18.36 },
      ],
    },
  },
  limited: {
    width: 2.6,
    shape: {
      segments: polyline([
        [12, 6],
        [12, 12],
        [16, 14],
      ]),
      arcs: [{ cx: 12, cy: 12, r: 10, a0: 0, a1: Math.PI * 2 }],
    },
  },
  failed: {
    width: 2.6,
    shape: {
      segments: [
        ...polyline([
          [12, 3.3],
          [21.3, 19.6],
          [2.7, 19.6],
          [12, 3.3],
        ]),
        { x1: 12, y1: 9, x2: 12, y2: 13 },
      ],
      dots: [[12, 17]],
    },
  },
  waiting: {
    width: 2.5,
    shape: {
      segments: [
        { x1: 18, y1: 11, x2: 18, y2: 6 },
        ...sampleArc(16, 6, 2, 0, -Math.PI, 8),
        { x1: 14, y1: 10, x2: 14, y2: 4 },
        ...sampleArc(12, 4, 2, 0, -Math.PI, 8),
        { x1: 10, y1: 4, x2: 10, y2: 10.5 },
        ...sampleArc(8, 6, 2, 0, -Math.PI, 8),
        { x1: 6, y1: 6, x2: 6, y2: 14 },
        ...sampleArc(20, 8, 2, -Math.PI, 0, 8),
        { x1: 22, y1: 8, x2: 22, y2: 14 },
        ...sampleArc(14, 14, 8, 0, Math.PI / 2, 12),
        { x1: 14, y1: 22, x2: 12, y2: 22 },
        ...polyline([
          [12, 22],
          [8, 21.1],
          [6, 19.7],
          [2.4, 16.1],
        ]),
        ...sampleArc(3.8, 14.7, 2, (Math.PI * 3) / 4, -Math.PI / 4, 8),
        { x1: 5.2, y1: 13.3, x2: 7, y2: 15 },
      ],
    },
  },
}

const DIGITS: Record<string, Shape> = {
  '0': {
    segments: [
      ...sampleEllipse(4, 3.6, 3.1, 3.1, -Math.PI, 0, 12),
      { x1: 7.1, y1: 3.6, x2: 7.1, y2: 7.9 },
      ...sampleEllipse(4, 7.9, 3.1, 3.1, 0, Math.PI, 12),
      { x1: 0.9, y1: 7.9, x2: 0.9, y2: 3.6 },
    ],
  },
  '1': {
    segments: [
      ...polyline([
        [1.8, 3.1],
        [4.5, 0.7],
        [4.5, 10.8],
      ]),
      { x1: 2.0, y1: 10.8, x2: 7.0, y2: 10.8 },
    ],
  },
  '2': {
    segments: [
      ...sampleEllipse(4.0, 3.3, 3.0, 2.7, -Math.PI * 0.92, Math.PI * 0.12, 14),
      ...polyline([
        [6.9, 4.1],
        [1.0, 10.8],
        [7.2, 10.8],
      ]),
    ],
  },
  '3': {
    segments: [
      ...sampleEllipse(4.0, 3.0, 2.8, 2.4, -Math.PI * 0.85, Math.PI * 0.5, 14),
      ...sampleEllipse(4.0, 8.1, 3.1, 2.8, -Math.PI * 0.5, Math.PI * 0.88, 14),
    ],
  },
  '4': {
    segments: [
      ...polyline([
        [5.6, 0.8],
        [0.8, 7.9],
        [7.4, 7.9],
      ]),
      { x1: 5.6, y1: 0.8, x2: 5.6, y2: 10.8 },
    ],
  },
  '5': {
    segments: [
      ...polyline([
        [6.7, 0.8],
        [1.6, 0.8],
        [1.3, 5.2],
      ]),
      ...sampleEllipse(4.0, 7.7, 3.1, 3.1, -Math.PI * 0.72, Math.PI * 0.88, 16),
    ],
  },
  '6': {
    segments: [
      ...sampleEllipse(4.2, 3.4, 3.0, 2.8, -Math.PI * 0.15, -Math.PI, 12),
      { x1: 1.0, y1: 3.6, x2: 1.0, y2: 7.7 },
      ...sampleEllipse(4.1, 7.7, 3.1, 3.1, 0, Math.PI * 2, 20),
    ],
  },
  '7': {
    segments: [
      { x1: 1.0, y1: 0.8, x2: 7.2, y2: 0.8 },
      ...polyline([
        [7.2, 0.8],
        [4.8, 5.6],
        [3.0, 10.8],
      ]),
    ],
  },
  '8': {
    segments: [
      ...sampleEllipse(4.0, 3.1, 2.6, 2.4, 0, Math.PI * 2, 18),
      ...sampleEllipse(4.0, 8.1, 3.1, 2.8, 0, Math.PI * 2, 20),
    ],
  },
  '9': {
    segments: [
      ...sampleEllipse(3.9, 3.8, 3.1, 3.1, 0, Math.PI * 2, 20),
      { x1: 7.0, y1: 3.8, x2: 7.0, y2: 7.6 },
      ...sampleEllipse(3.8, 7.9, 3.0, 2.9, 0, Math.PI * 0.85, 12),
    ],
  },
}

function distToSegment(px: number, py: number, s: Segment): number {
  const dx = s.x2 - s.x1
  const dy = s.y2 - s.y1
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return Math.hypot(px - s.x1, py - s.y1)
  const t = Math.max(0, Math.min(1, ((px - s.x1) * dx + (py - s.y1) * dy) / lenSq))
  return Math.hypot(px - (s.x1 + t * dx), py - (s.y1 + t * dy))
}

function distToShape(x: number, y: number, shape: Shape): number {
  let min = Infinity
  for (let i = 0; i < shape.segments.length; i++) {
    const d = distToSegment(x, y, shape.segments[i])
    if (d < min) min = d
  }
  if (shape.arcs) {
    for (let i = 0; i < shape.arcs.length; i++) {
      const a = shape.arcs[i]
      const d = Math.abs(Math.hypot(x - a.cx, y - a.cy) - a.r)
      if (d < min) min = d
    }
  }
  if (shape.dots) {
    for (let i = 0; i < shape.dots.length; i++) {
      const [dx, dy] = shape.dots[i]
      const d = Math.hypot(x - dx, y - dy)
      if (d < min) min = d
    }
  }
  return min
}

function blendPixel(
  rgba: Uint8Array,
  pw: number,
  ph: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  cov: number,
): void {
  if (cov <= 0 || x < 0 || y < 0 || x >= pw || y >= ph) return
  const a = Math.min(1, cov)
  const idx = (y * pw + x) * 4
  const dstA = rgba[idx + 3] / 255
  const outA = a + dstA * (1 - a)
  if (outA <= 0) return
  rgba[idx] = Math.round((r * a + rgba[idx] * dstA * (1 - a)) / outA)
  rgba[idx + 1] = Math.round((g * a + rgba[idx + 1] * dstA * (1 - a)) / outA)
  rgba[idx + 2] = Math.round((b * a + rgba[idx + 2] * dstA * (1 - a)) / outA)
  rgba[idx + 3] = Math.round(outA * 255)
}

function drawShape(
  rgba: Uint8Array,
  pw: number,
  ph: number,
  shape: Shape,
  ox: number,
  oy: number,
  scaleX: number,
  scaleY: number,
  strokeWidth: number,
  boxW: number,
  boxH: number,
  color: Tone,
): void {
  const half = strokeWidth / 2
  const padPx = Math.ceil(half * Math.max(scaleX, scaleY)) + 2
  const x0 = Math.max(0, Math.floor(ox) - padPx)
  const y0 = Math.max(0, Math.floor(oy) - padPx)
  const x1 = Math.min(pw - 1, Math.ceil(ox + boxW * scaleX) + padPx)
  const y1 = Math.min(ph - 1, Math.ceil(oy + boxH * scaleY) + padPx)
  const avgScale = (scaleX + scaleY) / 2
  for (let py = y0; py <= y1; py++) {
    const sy = (py + 0.5 - oy) / scaleY
    for (let px = x0; px <= x1; px++) {
      const sx = (px + 0.5 - ox) / scaleX
      const distPx = (distToShape(sx, sy, shape) - half) * avgScale
      const cov = 0.5 - distPx
      if (cov > 0) blendPixel(rgba, pw, ph, px, py, color[0], color[1], color[2], cov)
    }
  }
}

function drawPill(rgba: Uint8Array, pw: number, ph: number): void {
  const rad = ph / 2
  const left = rad
  const right = pw - rad
  for (let py = 0; py < ph; py++) {
    const cy = py + 0.5 - rad
    for (let px = 0; px < pw; px++) {
      const x = px + 0.5
      const cx = x < left ? x - left : x > right ? x - right : 0
      const d = Math.hypot(cx, cy) - rad
      const cov = Math.max(0, Math.min(1, 0.5 - d))
      if (cov > 0) {
        const idx = (py * pw + px) * 4
        rgba[idx] = 0
        rgba[idx + 1] = 0
        rgba[idx + 2] = 0
        rgba[idx + 3] = Math.round(cov * 255)
      }
    }
  }
}

function blitMark(rgba: Uint8Array, pw: number, ph: number, mark: DecodedAlpha, dx: number, dy: number): void {
  const targetSize = MARK * SCALE
  for (let y = 0; y < targetSize; y++) {
    const sy = Math.min(mark.height - 1, Math.floor((y * mark.height) / targetSize))
    for (let x = 0; x < targetSize; x++) {
      const sx = Math.min(mark.width - 1, Math.floor((x * mark.width) / targetSize))
      const a = mark.alpha[sy * mark.width + sx] / 255
      if (a > 0) blendPixel(rgba, pw, ph, dx + x, dy + y, 255, 255, 255, a)
    }
  }
}

function digitsWidth(text: string): number {
  return text.length * DIGIT_ADVANCE + Math.max(0, text.length - 1) * DIGIT_GAP
}

export function renderTrayPillPng(counts: TrayCounts, mark: DecodedAlpha | null): Buffer {
  const parts = (
    [
      ['waiting', counts.waiting],
      ['running', counts.running],
      ['failed', counts.failed],
      ['limited', counts.limited],
      ['done', counts.done],
    ] as const
  ).filter(([, n]) => n > 0)

  const widths = parts.map(([, n]) => digitsWidth(String(n)))
  const right = counts.side === 'right'
  const totalCounts = parts.reduce((w, _, i) => w + (i ? 8 : 0) + ICON + 3 + widths[i], 0)
  const width = Math.ceil(PAD + totalCounts + 6 + MARK + PAD)
  const pw = width * SCALE
  const ph = HEIGHT * SCALE
  const rgba = new Uint8Array(pw * ph * 4)

  drawPill(rgba, pw, ph)

  const markX = Math.round((right ? PAD : width - PAD - MARK) * SCALE)
  const markY = Math.round(((HEIGHT - MARK) / 2) * SCALE)
  if (mark) blitMark(rgba, pw, ph, mark, markX, markY)

  let x = right ? PAD + MARK + 6 : PAD
  const iconScale = (ICON * SCALE) / 24
  const iconY = ((HEIGHT - ICON) / 2) * SCALE
  const digitScaleX = (DIGIT_W * SCALE) / 8
  const digitScaleY = (DIGIT_H * SCALE) / 11.5
  const digitY = ((HEIGHT - DIGIT_H) / 2) * SCALE

  parts.forEach(([kind, n], i) => {
    if (i) x += 8
    const spec = ICONS[kind]
    drawShape(rgba, pw, ph, spec.shape, x * SCALE, iconY, iconScale, iconScale, spec.width, 24, 24, TONES[kind])
    x += ICON + 3
    const text = String(n)
    for (let j = 0; j < text.length; j++) {
      const shape = DIGITS[text[j]]
      if (shape) {
        const dx = (x + j * (DIGIT_ADVANCE + DIGIT_GAP) + (DIGIT_ADVANCE - DIGIT_W) / 2) * SCALE
        drawShape(rgba, pw, ph, shape, dx, digitY, digitScaleX, digitScaleY, 1.5, 8, 11.5, [255, 255, 255])
      }
    }
    x += widths[i]
  })

  return encodePngRgba(pw, ph, rgba)
}
