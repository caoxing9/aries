// The explorer's Artifacts and Browser pages, against the NSH app's: what
// a conversation made (by day, by kind, the card, the files shown large)
// and a local page in the browser; in English, then in Chinese.
//   npm run build && node e2e/parity-explorer-art.mjs
import { copyFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// A page served on this Mac, for the browser (never the internet).
const site = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>Local preview</title><body style="font-family:-apple-system;padding:24px"><h1>Hello from localhost</h1><p>A page served on this Mac.</p></body>')
})
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
const port = site.address().port

// A one-page PDF (PDFium reads it without its offsets being exact).
const PDF = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 24 Tf 40 100 Td (Quarterly report) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF
`

async function run(lang) {
  const zh = lang === 'zh'
  const L = (en, cn) => (zh ? cn : en)
  const t = await launch({ env: { SOPHON_LANG: lang } })
  const { page } = t
  const step = (name) => console.log(`parity-explorer-art (${lang}): ${name}`)
  const shot = (name) => t.shot(`parity-explorer-art-${lang}-${name}`)
  const panel = () => page.locator('[data-panel]').first().locator('xpath=..')
  try {
    // What the conversation will name: a picture, a page, a document, a video.
    copyFileSync(join(root, 'assets', 'loader', 'moon@2x.png'), join(t.project, 'shot.png'))
    writeFileSync(join(t.project, 'page.html'), '<!doctype html><html><body style="font-family:sans-serif"><h1>Landing page</h1><p>Built by the agent.</p></body></html>')
    writeFileSync(join(t.project, 'report.pdf'), PDF)
    writeFileSync(join(t.project, 'demo.mp4'), 'fake')
    writeFileSync(join(t.project, 'notes.md'), '# Notes\n')

    await t.request('project.add.request', { cwd: t.project })
    await page.getByText('proj-a').first().waitFor()

    step('a conversation lists the files')
    const box = page.getByPlaceholder(/What should the agent do\?|要 Agent 做什么/)
    await box.fill('List the files here.')
    await box.press('Enter')
    const allow = page.getByRole('button', { name: zh ? /^允许$/ : /^Allow$/ }).first()
    const reply = page.getByText('What is here').first()
    await Promise.race([allow.waitFor({ timeout: 60_000 }), reply.waitFor({ timeout: 60_000 })])
    if (await allow.isVisible()) await allow.click()
    await reply.waitFor({ timeout: 60_000 })

    step('the Artifacts page')
    await page.locator('header button[title^="Artifacts"], header button[title^="产物"]').first().click()
    const card = page.locator('[data-artifact-card]')
    await card.waitFor({ timeout: 30_000 })
    await page.getByRole('button', { name: L('All 6', '全部 6') }).waitFor()
    await card.locator('img').waitFor()
    await page.waitForTimeout(300)
    await shot('01-artifacts')
    await panel().screenshot({ path: join(dirname(fileURLToPath(import.meta.url)), 'shots', `parity-explorer-art-${lang}-01-artifacts-panel.png`) })

    step('a page picked')
    await page.getByRole('button', { name: 'page.html' }).click()
    await page.locator('[data-artifact-card$="page.html"]').waitFor()
    await page.waitForTimeout(200)
    await panel().screenshot({ path: join(dirname(fileURLToPath(import.meta.url)), 'shots', `parity-explorer-art-${lang}-02-picked-page-panel.png`) })

    step('shown large, and the one before')
    await page.locator('[data-artifact-card]').getByRole('button', { name: L('Preview large', '放大预览') }).last().click()
    const viewer = page.locator('[data-artifact-viewer]')
    await viewer.waitFor()
    await viewer.locator('iframe').waitFor()
    await page.waitForTimeout(400)
    await shot('03-viewer-page')
    // To the picture: from the first, onwards.
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft')
    for (let i = 0; i < 6; i++) {
      if (await viewer.locator('img').count()) break
      await page.keyboard.press('ArrowRight')
      await page.waitForTimeout(150)
    }
    await viewer.locator('img').waitFor()
    await page.waitForTimeout(300)
    await shot('04-viewer-picture')
    // A PDF, drawn by Chromium's viewer.
    for (let i = 0; i < 6 && !(await viewer.getByText('report.pdf').count()); i++) {
      await page.keyboard.press('ArrowLeft')
      await page.waitForTimeout(150)
    }
    for (let i = 0; i < 6 && !(await viewer.getByText('report.pdf').count()); i++) {
      await page.keyboard.press('ArrowRight')
      await page.waitForTimeout(150)
    }
    await viewer.locator('iframe').waitFor()
    await page.waitForTimeout(1500)
    if (lang === 'en') await shot('04b-viewer-pdf')
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached' })

    step('a kind, and the project')
    await page.getByRole('button', { name: L('Pages 1', '页面 1') }).click()
    await page.getByRole('button', { name: L('This project', '本项目') }).click()
    await page.waitForTimeout(500)
    await panel().screenshot({ path: join(dirname(fileURLToPath(import.meta.url)), 'shots', `parity-explorer-art-${lang}-05-project-pages-panel.png`) })
    await page.getByRole('button', { name: L('All 6', '全部 6') }).click()

    step('the Browser page')
    await page.keyboard.press('Meta+Shift+b')
    const address = page.getByRole('textbox', { name: L('Search or type a URL', '搜索或输入网址') })
    await address.waitFor()
    await page.getByText(L('Type an address, or open a link from a reply here.', '输入网址，或在这里打开回复里的链接。')).waitFor()
    await panel().screenshot({ path: join(dirname(fileURLToPath(import.meta.url)), 'shots', `parity-explorer-art-${lang}-06-browser-empty-panel.png`) })
    await address.fill(`localhost:${port}`)
    await address.press('Enter')
    await page.waitForFunction((want) => [...document.querySelectorAll('input')].some((i) => i.value === want), `http://localhost:${port}/`, { timeout: 15_000 })
    await page.waitForTimeout(800)
    await shot('07-browser-page')
    await panel().screenshot({ path: join(dirname(fileURLToPath(import.meta.url)), 'shots', `parity-explorer-art-${lang}-07-browser-page-panel.png`) })
    // The page's back button is on once it went somewhere else.
    if (t.errors.length) console.log('page errors:', t.errors)
    step('done')
  } finally {
    await t.close()
  }
}

try {
  await run('en')
  await run('zh')
} finally {
  site.close()
}
process.exit(0)
