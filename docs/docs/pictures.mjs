// The site's pictures without a wallpaper: the app's window (and a phone's
// screen) alone, for pages that draw their own ground. From the captures of
// `desktop/e2e/readme-shots.mjs`, written as WebP into ../screenshots/app
// (`cwebp` on PATH).
//
//   node docs/docs/pictures.mjs [shots dir]

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const docs = join(dirname(fileURLToPath(import.meta.url)), '..')
const shots = process.argv[2] ?? join(docs, '..', 'desktop', 'e2e', 'shots', 'readme')
const out = join(docs, 'screenshots', 'app')
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), 'aries-pictures-'))

// What the sidebar's material is with nothing behind it.
const SIDEBAR = { light: '#f3f2f3', dark: '#262629' }
const GROUND = { light: '#e9e9ee', dark: '#232328' }
const EDGE = { light: '#00000014', dark: '#ffffff1f' }

const data = (path) => `data:image/png;base64,${readFileSync(path).toString('base64')}`
const size = (path) => {
  const b = readFileSync(path)
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ deviceScaleFactor: 2 })

async function draw(name, body, width, height, omitBackground = false) {
  await page.setViewportSize({ width, height })
  await page.setContent(
    `<!doctype html><style>*{box-sizing:border-box}body{margin:0;overflow:hidden}img{display:block}</style>${body}`,
  )
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())))
  const png = join(scratch, `${name}.png`)
  await page.screenshot({ path: png, omitBackground })
  execFileSync('cwebp', ['-quiet', '-q', '86', '-m', '6', png, '-o', join(out, `${name}.webp`)])
  console.log('drew', name)
}

for (const mode of ['light', 'dark']) {
  for (const scene of [
    'conversation',
    'palette',
    'review',
    'orchestration',
    'memory',
    'skills',
    'mcp',
    'secrets',
    'voice',
    'borrow',
  ]) {
    const src = join(shots, `window-${scene}-${mode}.png`)
    if (!existsSync(src)) {
      console.log('skipped', scene, mode)
      continue
    }
    const s = size(src)
    const width = Math.min(1160, s.width / 2)
    const scale = width / (s.width / 2)
    const lights = ['#ff5f57', '#febc2e', '#28c840']
      .map(
        (c, n) =>
          `<i style="position:absolute;top:${14 * scale}px;left:${(10 + n * 23) * scale}px;width:${14 * scale}px;height:${14 * scale}px;border-radius:50%;background:${c}"></i>`,
      )
      .join('')
    await draw(
      `${scene}-${mode}`,
      `<body style="background:${SIDEBAR[mode]}"><img src="${data(src)}" style="width:100%">${lights}`,
      width,
      Math.round((s.height / s.width) * width),
    )
  }
  // The Add host sheet, on its own ground.
  const sheet = join(shots, `sheet-nearby-${mode}.png`)
  if (existsSync(sheet)) {
    const s = size(sheet)
    await draw(
      `nearby-${mode}`,
      `<body style="background:${GROUND[mode]};display:grid;place-items:center;height:100vh">
        <img src="${data(sheet)}" style="width:${s.width / 2}px;border-radius:14px;box-shadow:0 0 0 1px ${EDGE[mode]},0 20px 50px #0000001f">`,
      1000,
      Math.round(s.height / 2 + 96),
    )
  }
  // The island at the notch, cut from the top of its screen.
  const island = join(shots, `island-${mode}.png`)
  if (existsSync(island))
    await draw(`notch-${mode}`, `<img src="${data(island)}" style="width:1680px;margin-left:-500px">`, 684, 400)
  // The phone's screens, their corners clear.
  for (const scene of ['conversation', 'review', 'orchestration', 'nearby', 'palette']) {
    const src = join(shots, `phone-${scene}-${mode}.png`)
    if (existsSync(src))
      await draw(`phone-${scene}-${mode}`, `<img src="${data(src)}" style="width:100%">`, 402, 874, true)
  }
}
await browser.close()
rmSync(scratch, { recursive: true })
