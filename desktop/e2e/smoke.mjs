// One conversation from end to end: a workspace in the test project, a turn
// that runs a tool after asking for permission, the Markdown reply.
//   npm run build && node e2e/smoke.mjs
import { launch } from './harness.mjs'

const t = await launch()
const { page } = t
try {
  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()
  await t.shot('smoke-1-home')

  // The mode that asks before each tool.
  await page.locator('main').getByRole('button', { name: /Auto mode|Always Ask/ }).first().click()
  await page.getByRole('menuitem', { name: /Always Ask/ }).click()
  const box = page.getByPlaceholder('What should the agent do?')
  await box.fill('Create a notes file here, then list the files.')
  await box.press('Enter')

  const allow = page.getByRole('button', { name: /^Allow$/ }).first()
  await allow.waitFor({ timeout: 60_000 })
  await t.shot('smoke-2-permission')
  await allow.click()
  await page.getByText('What is here').waitFor({ timeout: 60_000 })
  await page.waitForTimeout(800)
  await t.shot('smoke-3-reply')
  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('smoke: ok')
} finally {
  await t.close()
}
