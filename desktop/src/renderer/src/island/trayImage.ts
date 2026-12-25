import type { TrayDraw } from '../../../shared/island'

const SCALE = 2
const HEIGHT = 22
const PAD = 8
const MARK = 18
const ICON = 15
const FONT_SIZE = 15

const HAND = [
  'M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2',
  'M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2',
  'M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8',
  'M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15',
]
const CHECK = ['M20 6 9 17l-5-5']
const CLOCK = ['M22 12a10 10 0 1 1-20 0a10 10 0 1 1 20 0', 'M12 6v6l4 2']
const WARNING = ['m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3', 'M12 9v4', 'M12 17h.01']
const SPARK = ['M12 3v18', 'M3 12h18', 'M5.64 5.64l12.72 12.72', 'M18.36 5.64 5.64 18.36']

const TONES = {
  waiting: '#fcd34d',
  running: '#7dd3fc',
  failed: '#f87171',
  limited: '#d4d4d8',
  done: '#6ee7b7',
} as const
const PILL = '#000000'
const INK = '#ffffff'

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = reject
    image.src = src
  })
}

async function tinted(src: string, ink: string): Promise<HTMLCanvasElement> {
  const mark = await loadImage(src)
  const tint = document.createElement('canvas')
  tint.width = MARK * SCALE
  tint.height = MARK * SCALE
  const t = tint.getContext('2d')!
  t.drawImage(mark, 0, 0, tint.width, tint.height)
  t.globalCompositeOperation = 'source-in'
  t.fillStyle = ink
  t.fillRect(0, 0, tint.width, tint.height)
  return tint
}

function stroke(ctx: CanvasRenderingContext2D, paths: string[], color: string, width: number): void {
  ctx.save()
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const d of paths) ctx.stroke(new Path2D(d))
  ctx.restore()
}

export async function drawTrayImage(ask: TrayDraw): Promise<string> {
  const ink = INK
  const font = `600 ${FONT_SIZE * SCALE}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`
  const parts = (
    [
      ['waiting', ask.waiting],
      ['running', ask.running],
      ['failed', ask.failed],
      ['limited', ask.limited],
      ['done', ask.done],
    ] as const
  ).filter(([, n]) => n > 0)

  const measure = document.createElement('canvas').getContext('2d')!
  measure.font = font
  const widths = parts.map(([, n]) => measure.measureText(String(n)).width / SCALE)
  const right = ask.side === 'right'
  const counts = parts.reduce((w, _, i) => w + (i ? 8 : 0) + ICON + 3 + widths[i], 0)
  const width = Math.ceil(PAD + counts + 6 + MARK + PAD)

  const canvas = document.createElement('canvas')
  canvas.width = width * SCALE
  canvas.height = HEIGHT * SCALE
  const ctx = canvas.getContext('2d')!
  ctx.scale(SCALE, SCALE)

  ctx.fillStyle = PILL
  ctx.beginPath()
  ctx.roundRect(0, 0, width, HEIGHT, HEIGHT / 2)
  ctx.fill()

  const markX = right ? PAD : width - PAD - MARK
  ctx.drawImage(await tinted(ask.mark, ink), markX, (HEIGHT - MARK) / 2, MARK, MARK)

  let x = right ? PAD + MARK + 6 : PAD
  parts.forEach(([kind, n], i) => {
    if (i) x += 8
    const color = TONES[kind]
    ctx.save()
    ctx.translate(x, (HEIGHT - ICON) / 2)
    ctx.scale(ICON / 24, ICON / 24)
    if (kind === 'waiting') stroke(ctx, HAND, color, 2.6)
    else if (kind === 'running') stroke(ctx, SPARK, color, 2.8)
    else if (kind === 'failed') stroke(ctx, WARNING, color, 2.6)
    else if (kind === 'limited') stroke(ctx, CLOCK, color, 2.6)
    else stroke(ctx, CHECK, color, 3)
    ctx.restore()
    x += ICON + 3
    ctx.font = font
    ctx.fillStyle = ink
    ctx.textBaseline = 'middle'
    ctx.save()
    ctx.scale(1 / SCALE, 1 / SCALE)
    ctx.fillText(String(n), x * SCALE, (HEIGHT / 2 + 0.5) * SCALE)
    ctx.restore()
    x += widths[i]
  })
  return canvas.toDataURL('image/png')
}
