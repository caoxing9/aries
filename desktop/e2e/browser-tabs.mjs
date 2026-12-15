// The browser beside the conversation, opened in several tabs: "+" →
// Browser opens another, each tab keeps its own page and is named by it, a
// page's link to a new window opens a tab of its own, and closing a tab
// leaves the others.
//   pnpm run build && node e2e/browser-tabs.mjs
import { createServer } from 'node:http'
import { launch } from './harness.mjs'

const pages = {
  '/a': `<title>Page A</title><h1>Page A</h1><a id="out" href="/c" target="_blank">Open C in a new window</a>`,
  '/b': `<title>Page B</title><h1>Page B</h1>`,
  '/c': `<title>Page C</title><h1>Page C</h1>`,
}
const server = createServer((req, res) => {
  const body = pages[req.url ?? '']
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' })
  res.end(body ?? 'no')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

const t = await launch()
const { page } = t
const step = (name) => console.log(`browser-tabs: ${name}`)
const explorer = page.getByTestId('explorer')
const tabNamed = (name) => explorer.getByRole('button', { name: 'Browser' }).filter({ hasText: name })
/** The pages loaded in the browser tabs, in the tabs' order: each webview's tab and URL. */
const loaded = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('webview[data-browser-tab]')].map((w) => ({
      tab: w.getAttribute('data-browser-tab'),
      url: w.getURL(),
    })),
  )
const newBrowserTab = async () => {
  await explorer.getByRole('button', { name: 'Open a panel' }).click()
  await page.getByRole('menuitem', { name: 'Browser' }).click()
}
/** Types `url` into the address bar of the browser tab shown. */
const go = async (url) => {
  const address = page.locator('[data-panel="browser"]:not(.invisible)').getByLabel('Search or type a URL')
  await address.fill(url)
  await address.press('Enter')
}
const expect = (ok, what) => {
  if (!ok) throw new Error(`expected ${what}`)
}

try {
  await t.request('project.add.request', { cwd: t.project })
  await t.request('workspace.create.request', {
    idempotencyKey: 'k-browser-tabs',
    source: { kind: 'directory', path: t.project },
    agent: { config: { provider: 'claude', cwd: t.project }, initialPrompt: 'Read the readme.' },
  })
  step('the workspace')
  const convo = page.locator('aside').getByText('Read the readme.').first()
  await page.waitForTimeout(1500)
  if (await convo.isVisible()) await convo.click()
  else await page.locator('aside').getByText('proj-a').last().click()
  await explorer.waitFor({ timeout: 60_000 })

  step('a first browser tab, page A')
  await newBrowserTab()
  await go(`${origin}/a`)
  await tabNamed('Page A').waitFor({ timeout: 15_000 })

  step('"+" → Browser opens a second tab, page B; the menu has no check on Browser')
  await explorer.getByRole('button', { name: 'Open a panel' }).click()
  const item = page.getByRole('menuitem', { name: 'Browser' })
  await item.waitFor()
  expect((await item.locator('svg.lucide-check').count()) === 0, 'no check beside Browser')
  await t.shot('browser-tabs-01-menu')
  await item.click()
  await go(`${origin}/b`)
  await tabNamed('Page B').waitFor({ timeout: 15_000 })
  await tabNamed('Page A').waitFor()
  await t.shot('browser-tabs-02-two-tabs')

  step('each tab keeps its own page')
  await tabNamed('Page A').click()
  await page.waitForTimeout(300)
  let urls = (await loaded()).map((l) => l.url)
  expect(urls.length === 2 && urls[0] === `${origin}/a` && urls[1] === `${origin}/b`, `pages A and B, got ${urls}`)
  await t.shot('browser-tabs-03-back-to-a')

  step("a page's link to a new window opens a third tab")
  await page.evaluate(() =>
    document
      .querySelector('webview[data-browser-tab]')
      .executeJavaScript("document.getElementById('out').click()", true),
  )
  await tabNamed('Page C').waitFor({ timeout: 15_000 })
  urls = (await loaded()).map((l) => l.url)
  expect(urls.length === 3 && urls[2] === `${origin}/c`, `a third tab with C, got ${urls}`)
  await t.shot('browser-tabs-04-new-window-tab')

  step('closing a tab leaves the others')
  await tabNamed('Page B').hover()
  await tabNamed('Page B').locator('..').getByRole('button', { name: 'Close' }).click()
  await tabNamed('Page B').waitFor({ state: 'detached' })
  urls = (await loaded()).map((l) => l.url)
  expect(urls.length === 2 && urls.includes(`${origin}/a`) && urls.includes(`${origin}/c`), `A and C, got ${urls}`)
  await t.shot('browser-tabs-05-closed-b')

  const errors = t.errors.filter((e) => !/favicon|ERR_ABORTED/.test(e))
  if (errors.length) console.log('page errors:', errors)
  console.log('browser-tabs: ok')
} finally {
  await t.close()
  server.close()
}
