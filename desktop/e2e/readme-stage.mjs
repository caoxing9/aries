import { readFileSync } from 'node:fs'

export const WALLPAPER = {
  light: `
    radial-gradient(60% 75% at 8% 100%, #ffc9b0 0%, transparent 70%),
    radial-gradient(55% 70% at 96% 92%, #c9c4ff 0%, transparent 70%),
    radial-gradient(60% 60% at 82% 0%, #cfe6ff 0%, transparent 70%),
    radial-gradient(50% 55% at 18% 0%, #fff3dc 0%, transparent 70%),
    linear-gradient(180deg, #f8f4f1 0%, #f5edf3 55%, #f1e7f4 100%)`,
  dark: `
    radial-gradient(1200px 700px at 15% 100%, #ff2d9566, transparent 60%),
    radial-gradient(1000px 600px at 90% 90%, #6a5cff66, transparent 60%),
    radial-gradient(900px 500px at 50% 0%, #00e5ff22, transparent 60%),
    linear-gradient(180deg, #0b0820 0%, #1a0f33 55%, #2b1144 100%)`,
}

export const MARGIN = 56

export const WINDOW_CSS = `
  .window{position:relative;border-radius:16px}
  .window .page{position:relative;display:block;width:100%;border-radius:16px}
  .window .material{position:absolute;inset:0;border-radius:16px;backdrop-filter:blur(60px) saturate(1.3)}
  .window .edge{position:absolute;inset:0;border-radius:16px;pointer-events:none}
  .window .light{position:absolute;top:14px;width:14px;height:14px;border-radius:50%;box-shadow:inset 0 0 0 .5px #0000001f}
  .window.light-mode{box-shadow:0 0 0 .5px #00000024,0 24px 60px #4a2f5c38,0 6px 18px #4a2f5c1f}
  .window.light-mode .material{background:#f4f2f3a8}
  .window.dark-mode{box-shadow:0 0 0 .5px #000000b0,0 24px 60px #00000080,0 6px 18px #00000059}
  .window.dark-mode .material{background:#2c2b30b8}
  .window.dark-mode .edge{box-shadow:inset 0 0 0 .5px #ffffff2e}`

export const windowHtml = (src, width, mode) => `
  <div class="window ${mode}-mode" style="width:${width}px">
    <div class="material"></div>
    <img class="page" src="${src}">
    ${['#ff5f57', '#febc2e', '#28c840'].map((c, n) => `<i class="light" style="left:${10 + n * 23}px;background:${c}"></i>`).join('')}
    <div class="edge"></div>
  </div>`

export const dataUrl = (path) => `data:image/png;base64,${readFileSync(path).toString('base64')}`

async function draw(browser, body, size, mode, path) {
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 2 })
  await page.setContent(`<!doctype html><style>
    html,body{margin:0;height:100%;overflow:hidden}
    body{background:${WALLPAPER[mode]};box-sizing:border-box}
    ${WINDOW_CSS}
  </style>${body}`)
  await page.locator('img.page').evaluate((img) => img.decode())
  await page.screenshot({ path })
  await page.close()
}

export const drawWindow = (browser, src, size, mode, path) =>
  draw(
    browser,
    `<div style="padding:${MARGIN}px">${windowHtml(src, size.width, mode)}</div>`,
    { width: size.width + 2 * MARGIN, height: size.height + 2 * MARGIN },
    mode,
    path,
  )

export const drawSheet = (browser, src, size, radius, room, mode, path) =>
  draw(
    browser,
    `<div class="window ${mode}-mode" style="margin:${MARGIN}px;width:${size.width}px;border-radius:${radius}px">
      <img class="page" src="${src}" style="border-radius:${radius}px">
    </div>`,
    { width: size.width + 2 * MARGIN + room, height: size.height + 2 * MARGIN },
    mode,
    path,
  )
