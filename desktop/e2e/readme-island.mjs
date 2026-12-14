// The README's shot of the island at the notch: the island's page (the built
// `out/renderer/island.html`, `npm run build` first) in Chrome, its bridge
// stood in for with made-up conversations, over a drawn MacBook screen top
// (wallpaper, menu bar, notch) with the app's own dark screenshot
// (`conversation-dark.png` in the same directory, from `readme-shots.mjs`) as
// the window under it. Nothing of the real screen is taken.
//
//   node e2e/readme-island.mjs [out dir]   # island-rest.png, island-open.png

import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const STAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
html{color-scheme:dark}html,body{margin:0;height:100%;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
body{background:
  radial-gradient(1200px 600px at 20% 110%, #ff2d9555, transparent 60%),
  radial-gradient(900px 500px at 85% 100%, #6a5cff55, transparent 60%),
  linear-gradient(180deg,#0b0820 0%,#1a0f33 55%,#2b1144 100%)}
.bar{position:absolute;inset:0 0 auto 0;height:37px;background:rgba(20,16,34,.55);backdrop-filter:blur(30px);display:flex;align-items:center;justify-content:space-between;padding:0 18px;color:#fff;font-size:13.5px}
.bar .l{display:flex;gap:20px;align-items:center}.bar .l b{font-weight:700}
.bar .r{display:flex;gap:16px;align-items:center;opacity:.95}
.notch{position:absolute;top:0;left:50%;transform:translateX(-50%);width:185px;height:37px;background:#000;border-radius:0 0 12px 12px}
.win{position:absolute;left:50%;transform:translateX(-50%);top:84px;width:1440px;border-radius:12px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.08)}
.win img{display:block;width:100%}
iframe{position:absolute;top:0;left:50%;transform:translateX(-50%);width:520px;height:420px;border:0;background:transparent}
svg{display:block}
</style></head><body>
<div class="win"><img src="/shots/conversation-dark.png"></div>
<div class="bar">
  <div class="l"><svg width="15" height="17" viewBox="0 0 15 17" fill="#fff"><path d="M12.4 9c0-2.1 1.7-3.1 1.8-3.2-1-1.5-2.5-1.6-3.1-1.7-1.3-.1-2.5.8-3.2.8-.7 0-1.7-.8-2.8-.7C3.7 4.2 2.3 5 1.6 6.4c-1.5 2.6-.4 6.4 1.1 8.5.7 1 1.5 2.2 2.6 2.1 1-.1 1.4-.7 2.7-.7s1.6.7 2.7.7c1.1 0 1.8-1 2.5-2 .8-1.2 1.1-2.3 1.1-2.4 0 0-2-.8-2-3.6zM10.3 2.8c.6-.7 1-1.7.9-2.7-.8 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6.9.1 1.9-.5 2.5-1.2z"/></svg><b>Aries</b><span>File</span><span>Edit</span><span>View</span><span>Window</span><span>Help</span></div>
  <div class="r"><img src="/tray.png" height="16" style="filter:invert(1)"><svg width="17" height="13" viewBox="0 0 17 13" fill="#fff"><path d="M8.5 2.2c2.5 0 4.8 1 6.5 2.6l1.2-1.3A10.8 10.8 0 0 0 8.5.4 10.8 10.8 0 0 0 .8 3.5L2 4.8a9.1 9.1 0 0 1 6.5-2.6zm0 3.6c1.5 0 2.9.6 4 1.6l1.2-1.3a7.6 7.6 0 0 0-10.4 0l1.2 1.3c1.1-1 2.5-1.6 4-1.6zm0 3.6c.6 0 1.2.2 1.6.6L8.5 12 6.9 10a2.3 2.3 0 0 1 1.6-.6z"/></svg><svg width="27" height="13" viewBox="0 0 27 13"><rect x=".5" y=".5" width="23" height="12" rx="3.5" fill="none" stroke="#fff" stroke-opacity=".5"/><rect x="2" y="2" width="16" height="9" rx="2" fill="#fff"/><path d="M25 4.5v4c.8-.3 1.3-1.1 1.3-2s-.5-1.7-1.3-2z" fill="#fff" fill-opacity=".5"/></svg><span>Mon Dec 7&nbsp;&nbsp;10:47</span></div>
</div>
<div class="notch"></div>
<iframe src="/island.html" allowtransparency="true"></iframe>
</body></html>
`

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = process.argv[2] ?? join(desktop, 'e2e', 'shots', 'readme')
mkdirSync(outDir, { recursive: true })
const require = createRequire(join(desktop, 'package.json'))
const { chromium } = require('playwright-core')
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}
const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0])
  if (url === '/stage.html') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(STAGE)
  }
  const file =
    url === '/tray.png'
      ? join(desktop, 'resources/tray/trayTemplate@2x.png')
      : url.startsWith('/shots/')
        ? join(outDir, url.slice(7))
        : join(desktop, 'out/renderer', url)
  if (!existsSync(file)) {
    res.writeHead(404)
    return res.end()
  }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
  res.end(readFileSync(file))
}).listen(0)
const port = server.address().port
const now = Date.now()
const state = {
  waiting: 1,
  running: 2,
  failed: 0,
  done: 1,
  bump: 0,
  zh: false,
  usage: [
    { id: 'claude', name: 'Claude', left: 62 },
    { id: 'codex', name: 'Codex', left: 85 },
  ],
  rows: [
    {
      id: 'a',
      title: 'Dark mode flickers on first load',
      stage: 'waiting',
      provider: 'claude',
      detail: 'npm run build && npx playwright test theme',
      permissionId: 'p',
      at: now - 95_000,
    },
    { id: 'b', title: 'Ship search v2', stage: 'running', provider: 'claude', detail: '', at: now - 168_000 },
    { id: 'c', title: 'New onboarding flow', stage: 'running', provider: 'grok', detail: '', at: now - 569_000 },
    {
      id: 'd',
      title: 'Add rate limiting to the public API',
      stage: 'done',
      provider: 'claude',
      detail: '',
      at: now - 62_000,
    },
  ],
}
const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({
  viewport: { width: 1680, height: 700 },
  deviceScaleFactor: 2,
  colorScheme: 'dark',
})
await page.addInitScript((state) => {
  if (!location.pathname.endsWith('island.html')) return
  const place = { notch: true, notchWidth: 185, barHeight: 37 }
  window.island = {
    onState: (l) => (setTimeout(() => l(state), 50), () => {}),
    onPlace: (l) => (setTimeout(() => l(place), 10), () => {}),
    setInteractive() {},
    ask() {},
    openAries() {},
    ready() {},
    setSize() {},
    onTrayDraw: () => () => {},
    trayImage() {},
  }
}, state)
page.on('pageerror', (e) => console.error('pageerror', e.message))
await page.goto(`http://127.0.0.1:${port}/stage.html`)
await page.waitForTimeout(1200)
await page.screenshot({ path: `${outDir}/island-rest.png` })
const frame = page.frames().find((f) => f.url().endsWith('island.html'))
await frame.locator('.island').hover()
await page.waitForTimeout(1200)
await page.screenshot({ path: `${outDir}/island-open.png` })
await browser.close()
server.close()
