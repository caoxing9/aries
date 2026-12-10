// Settings › Skills › the market, over the network (GitHub and skills.sh):
// the vendors' collections listed, one vendor's alone, a search that finds
// skills.sh's too, one looked at (its SKILL.md and files) and added for
// every agent, where it came from said in its details.
//   pnpm run build && node e2e/skills-market.mjs
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`skills-market: ${what}`)
  console.log(`  ok  ${what}`)
}

const { page, home, serviceHome, errors, close, shot } = await launch({
  files: { '.gemini/config/settings.json': '{}' },
})
try {
  await page.keyboard.press('Meta+Comma')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Skills' }).click()
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: /From the skills market/ }).click()
  const dialog = page.getByRole('dialog')
  const tab = (name) => dialog.getByRole('tab', { name: new RegExp(`^${name}`) })
  await tab('Anthropic').waitFor({ timeout: 120_000 })
  const row = (name) => dialog.locator(`[data-market-skill="${name}"]`)
  check((await dialog.locator('[data-market-skill]').count()) > 100, 'the vendors’ skills listed')
  await shot('market')

  await tab('Anthropic').click()
  await row('pdf').first().waitFor()
  const anthropic = await dialog.locator('[data-market-skill]').count()
  check(anthropic > 5 && anthropic < 60, `one vendor’s alone (${anthropic})`)
  await tab('OpenAI').click()
  check((await dialog.getByText(/connector$/).count()) > 0, 'those needing a Codex connector said to')
  await tab('All').click()

  await dialog.getByPlaceholder('Search skills, on skills.sh too').fill('pdf')
  await dialog.getByText('On skills.sh', { exact: true }).waitFor()
  await dialog
    .getByText(/installs$/)
    .first()
    .waitFor({ timeout: 30_000 })
  check(true, 'a search finds skills.sh’s too')
  await shot('market-search')

  await tab('Anthropic').click()
  await row('pdf').first().click()
  await dialog.getByText('SKILL.md').first().waitFor({ timeout: 60_000 })
  check(await dialog.getByRole('button', { name: /anthropics\/skills/ }).isVisible(), 'looked at: where it is from')
  await shot('market-preview')
  await dialog.getByRole('button', { name: 'Add for every agent' }).click()
  await dialog.getByRole('button', { name: 'Replace' }).waitFor({ timeout: 60_000 })
  check(existsSync(join(home, '.agents/skills/pdf/SKILL.md')), 'added to ~/.agents/skills')
  const sources = JSON.parse(readFileSync(join(serviceHome, 'skills-sources.json'), 'utf8'))
  check(sources.pdf?.repo === 'anthropics/skills', 'where it came from kept')

  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.locator('[data-skill="pdf"]').click()
  await page.getByRole('dialog').getByRole('button', { name: 'anthropics/skills' }).waitFor()
  check(true, 'and said in its details')
  await shot('market-added')
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`)
} finally {
  await close()
}
