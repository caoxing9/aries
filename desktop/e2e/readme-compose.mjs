// The README's and the site's pictures: each Mac shot (`readme-shots.mjs`,
// `readme-island.mjs`) with the iPhone's of the same scene in front of it, in
// a drawn iPhone, written as WebP into docs/screenshots (`cwebp` on PATH),
// and the site's link preview (docs/og.jpg) cut from its first picture.
//
//   node e2e/readme-compose.mjs [shots dir]

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const shots = process.argv[2] ?? join(desktop, 'e2e', 'shots', 'readme')
const docs = join(desktop, '..', 'docs', 'screenshots')
const require = createRequire(join(desktop, 'package.json'))
const { chromium } = require('playwright-core')

// What goes in front of what: the Mac's shot, the phone's, and where the
// phone stands (its height and its right and bottom edges, as parts of the
// Mac shot's height and width).
const SCENES = []
for (const mode of ['light', 'dark'])
  for (const scene of ['conversation', 'palette', 'review', 'orchestration', 'nearby', 'island'])
    SCENES.push({ name: `${scene}-${mode}`, mac: `${scene}-${mode}.png`, phone: `phone-${scene}-${mode}.png`, mode })
// What the phone has no page for: the Mac's alone.
for (const mode of ['light', 'dark'])
  for (const scene of ['borrow', 'memory', 'skills', 'mcp', 'secrets', 'voice'])
    SCENES.push({ name: `${scene}-${mode}`, mac: `${scene}-${mode}.png`, phone: null, mode })

const LAYOUT = {
  default: { height: 0.74, right: 0.035, bottom: 0.03 },
  nearby: { height: 0.84, right: 0.04, bottom: 0.08 },
  island: { height: 0.92, right: 0.06, bottom: 0.04 },
}

const dataUrl = (path) => `data:image/png;base64,${readFileSync(path).toString('base64')}`
const size = (path) => {
  const out = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', path], { encoding: 'utf8' })
  return { width: +/pixelWidth: (\d+)/.exec(out)[1], height: +/pixelHeight: (\d+)/.exec(out)[1] }
}

const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ deviceScaleFactor: 1 })
for (const s of SCENES) {
  const mac = join(shots, s.mac)
  const phone = s.phone && join(shots, s.phone)
  if (s.phone === null && existsSync(mac)) {
    execFileSync('cwebp', ['-quiet', '-q', '88', '-m', '6', mac, '-o', join(docs, `${s.name}.webp`)])
    console.log('converted', s.name)
    continue
  }
  if (!existsSync(mac) || !existsSync(phone)) {
    console.log('skipped', s.name, existsSync(mac) ? `(no ${s.phone})` : `(no ${s.mac})`)
    continue
  }
  const m = size(mac)
  const p = size(phone)
  const l = LAYOUT[s.name.replace(/-(light|dark)$/, '')] ?? LAYOUT.default
  // The phone's screen, its height a part of the Mac shot's; the frame around it.
  const h = Math.round(m.height * l.height)
  const w = Math.round((h * p.width) / p.height)
  const bezel = Math.round(h * 0.016)
  const radius = Math.round(w * 0.16)
  await page.setViewportSize(m)
  await page.setContent(`<!doctype html><html><head><style>
    html,body{margin:0;width:${m.width}px;height:${m.height}px;overflow:hidden;background:transparent}
    .mac{position:absolute;inset:0;width:100%;height:100%}
    .phone{position:absolute;right:${Math.round(m.width * l.right)}px;bottom:${Math.round(m.height * l.bottom)}px;
      padding:${bezel}px;border-radius:${radius + bezel}px;background:#0b0b0d;
      box-shadow:0 0 0 ${Math.max(2, Math.round(bezel * 0.22))}px ${s.mode === 'dark' ? '#3a3a40' : '#c9c9cf'},
        0 ${Math.round(h * 0.03)}px ${Math.round(h * 0.09)}px ${s.mode === 'dark' ? 'rgba(0,0,0,.55)' : 'rgba(74,47,92,.34)'},
        0 ${Math.round(h * 0.008)}px ${Math.round(h * 0.02)}px ${s.mode === 'dark' ? 'rgba(0,0,0,.35)' : 'rgba(74,47,92,.2)'}}
    .phone img{display:block;width:${w}px;height:${h}px;border-radius:${radius}px}
  </style></head><body>
    <img class="mac" src="${dataUrl(mac)}">
    <div class="phone"><img src="${dataUrl(phone)}"></div>
  </body></html>`)
  await page.waitForTimeout(200)
  const png = join(shots, `composed-${s.name}.png`)
  await page.screenshot({ path: png, omitBackground: true })
  execFileSync('cwebp', ['-quiet', '-q', '88', '-m', '6', png, '-o', join(docs, `${s.name}.webp`)])
  console.log('composed', s.name)
}
const hero = join(shots, 'composed-conversation-light.png')
if (existsSync(hero)) {
  await page.setViewportSize({ width: 1200, height: 630 })
  await page.setContent(
    `<style>body{margin:0;background:url(${dataUrl(hero)}) center/cover}</style><img src="${dataUrl(hero)}" hidden>`,
  )
  await page.waitForTimeout(500)
  await page.screenshot({ path: join(docs, '..', 'og.jpg'), type: 'jpeg', quality: 88 })
  console.log('cut og.jpg')
}
await browser.close()
