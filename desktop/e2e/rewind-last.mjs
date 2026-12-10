// A rewind of the last message, one with no answer yet (its turn stopped
// before the agent said anything): the message is gone from the screen and stays gone
// once the record is fetched again, rather than kept as one still on its way
// (it was, and a second rewind of it then failed: "That message is not in
// this conversation").
//   pnpm run build && node e2e/rewind-last.mjs
import { launch } from './harness.mjs'

const t = await launch()
const { page } = t
const composer = () => page.getByRole('textbox', { name: 'Message' })
const stopButton = () => page.getByRole('button', { name: 'Stop', exact: true })

async function idle(timeout = 90_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const allow = page.getByRole('button', { name: /^Allow$/ }).first()
    if (await allow.isVisible().catch(() => false)) await allow.click().catch(() => {})
    const busy =
      (await stopButton()
        .isVisible()
        .catch(() => false)) ||
      (await page
        .getByText('Working…')
        .isVisible()
        .catch(() => false))
    if (!busy) {
      await page.waitForTimeout(600)
      if (
        !(await stopButton()
          .isVisible()
          .catch(() => false))
      )
        return
    }
    await page.waitForTimeout(300)
  }
  throw new Error('The agent did not finish')
}

try {
  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()
  await page.locator('main').getByRole('button', { name: 'Mode', exact: true }).first().click()
  await page.getByRole('menuitem', { name: /Bypass/ }).click()
  const draft = page.getByPlaceholder('What should the agent do?')
  await draft.fill('What is in this folder?')
  await draft.press('Enter')
  await page.getByText('What is here').first().waitFor({ timeout: 120_000 })
  await idle()

  // A message whose turn is stopped before anything is said: the last row on the screen is the message itself.
  await composer().fill('Take your time.')
  await composer().press('Enter')
  await stopButton().waitFor({ timeout: 30_000 })
  await stopButton().click()
  await idle()
  const last = page.locator('[data-prompt]').filter({ hasText: 'Take your time' }).last()
  await last.waitFor()
  await t.shot('rewind-last-01-before')

  await last.locator('.selectable').first().hover()
  await last.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: /Conversation only/ }).click()
  await page.getByText('Rewound').first().waitFor({ timeout: 60_000 })
  // Gone, and still gone after the record is fetched again (the service asks for that after a rewind).
  await last.waitFor({ state: 'detached', timeout: 10_000 })
  await page.waitForTimeout(3000)
  const back = await page.locator('[data-prompt]').filter({ hasText: 'Take your time' }).count()
  await t.shot('rewind-last-02-after')
  if (back) throw new Error('The rewound message is back on the screen')
  console.log('ok: the rewound message stays gone')
} catch (error) {
  await t.shot('rewind-last-failed').catch(() => {})
  console.error(error)
  process.exitCode = 1
} finally {
  await t.close()
}
