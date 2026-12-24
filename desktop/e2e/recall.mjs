// ↑ and ↓ in the composer: what was sent, typed again. A conversation's own
// messages (a command among them), the draft back past the latest, a menu
// that stays shut, a new conversation's composer with the project's, and
// all of it still there when the page is read again.
//   pnpm run build && node e2e/recall.mjs
import { launch } from './harness.mjs'

const t = await launch({ serviceBin: process.env.ARIES_SERVICE_BIN })
const { page } = t
const box = () => page.getByRole('textbox', { name: 'Message' })
const text = () =>
  box().evaluate((el) =>
    el.querySelector('.cm-placeholder')
      ? ''
      : [...el.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'),
  )
const is = async (want, what) => {
  const got = await text()
  if (got !== want) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`)
  console.log(`ok ${what}`)
}
const press = async (key) => {
  await page.keyboard.press(key)
  await page.waitForTimeout(80)
}
try {
  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()
  await box().click()
  await press('ArrowUp')
  await is('', 'nothing sent yet: ↑ does nothing')

  await box().click()
  await page.keyboard.type('Say hello first')
  await press('Enter')
  await page.getByTestId('title-menu').waitFor({ timeout: 60_000 })
  await page.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 90_000 })
  await box().click()
  await page.keyboard.type('/')
  await page.locator('[data-testid=suggest]').waitFor({ timeout: 60_000 })
  await page.keyboard.type('mcp')
  await page.waitForTimeout(300)
  await press('Escape')
  await press('Enter')
  await page.locator('[data-testid=mcp]').waitFor()
  await page.getByRole('button', { name: 'Done' }).click()
  await box().click()
  await page.keyboard.type('one')
  await press('Shift+Enter')
  await page.keyboard.type('two')
  await press('Enter')
  await page.waitForTimeout(500)

  await box().click()
  await press('ArrowUp')
  await is('one\ntwo', '↑ is the last message')
  await t.shot('recall-last')
  await press('ArrowUp')
  await is('/mcp', '↑ again, the command before')
  if (await page.locator('[data-testid=suggest]').count()) throw new Error('the command list opened')
  await press('ArrowUp')
  await is('Say hello first', '↑ again, the first message')
  await press('ArrowUp')
  await is('Say hello first', 'nothing before the first')
  for (let i = 0; i < 5 && (await text()); i++) await press('ArrowDown')
  await is('', '↓ comes back to the empty composer')

  await page.keyboard.type('half a thought')
  await press('ArrowUp')
  await is('half a thought', '↑ in a draft goes to its start')
  await press('ArrowUp')
  await is('one\ntwo', '↑ at its start, the last message')
  await press('ArrowDown')
  await is('half a thought', '↓ gives the draft back')
  await press('Meta+a')
  await press('Backspace')

  await press('Meta+t')
  await page.getByTestId('new-workspace').waitFor()
  await box().click()
  await press('ArrowUp')
  await is('one\ntwo', "a new conversation has the project's")
  await press('Meta+a')
  await press('Backspace')

  await page.reload()
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  await box().click()
  await press('ArrowUp')
  await is('one\ntwo', 'still there after the page is read again')
  if (t.errors.length) console.log('page errors:', t.errors)
} catch (e) {
  await t.shot('recall-failed')
  throw e
} finally {
  await t.close()
}
