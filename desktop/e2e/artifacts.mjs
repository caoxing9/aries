// The Artifacts page: everything the agents made, on every project, in one list.
//   pnpm run build && node e2e/artifacts.mjs
import { launch } from './harness.mjs'

const t = await launch()
const { page } = t
const aside = page.locator('aside')
const main = page.locator('main')
const step = (name) => console.log(`artifacts: ${name}`)

try {
  await t.request('project.add.request', { cwd: t.project })
  await aside.getByText('proj-a').first().waitFor()

  step('a conversation that names a file')
  const box = page.getByPlaceholder('What should the agent do?')
  await box.fill('List the files here, please')
  await box.press('Enter')
  await page.getByText('What is here').waitFor({ timeout: 60_000 })
  await page.waitForTimeout(500)

  step('the sidebar opens the page, under Automations')
  const items = await aside.getByRole('button', { name: /^(Automations|Artifacts)$/ }).allInnerTexts()
  if (items.join(',') !== 'Automations,Artifacts') throw new Error(`sidebar order: ${items}`)
  await aside.getByRole('button', { name: 'Artifacts', exact: true }).click()
  const row = main.getByTestId('artifacts-page').getByRole('button', { name: 'README.md' })
  await row.waitFor({ timeout: 15_000 })
  await t.shot('artifacts-01-list')

  step('a search narrows the list')
  await main.getByPlaceholder('Find an artifact').fill('zzzz')
  await main.getByText('No artifact matches').waitFor()
  await main.getByPlaceholder('Find an artifact').fill('readme proj-a')
  await row.waitFor()

  step('pressing a row shows it large, Escape closes it')
  await row.click()
  await page.getByTestId('artifacts-viewer').waitFor()
  await t.shot('artifacts-02-large')
  await page.keyboard.press('Escape')
  await page.getByTestId('artifacts-viewer').waitFor({ state: 'detached' })

  step('its menu goes to the conversation that made it')
  await main.getByRole('button', { name: 'More' }).first().click()
  await page.getByRole('menuitem', { name: 'Go to the conversation' }).click()
  await page.getByText('What is here').waitFor()

  if (t.errors.length) throw new Error(`page errors:\n${t.errors.join('\n')}`)
  console.log('artifacts: ok')
} catch (error) {
  await t.shot('artifacts-failed').catch(() => {})
  console.error(error)
  process.exitCode = 1
} finally {
  await t.close()
}
