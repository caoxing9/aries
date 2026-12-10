// Settings › Skills: skills kept by one agent or another, in a throwaway
// HOME, listed with who has them, found by search and by agent; one shared
// from its details (with another version in Codex's), one from its row; the global ones linked for Claude
// and Antigravity, the other version kept aside.
//   pnpm run build && node e2e/skills.mjs
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`skills: ${what}`)
  console.log(`  ok  ${what}`)
}
const skill = (about) => `---\nname: x\ndescription: ${about}\n---\nBody\n`

const { page, home, serviceHome, errors, close, shot } = await launch({
  files: {
    '.claude/skills/teable-prod-query/SKILL.md': skill('Query Teable production read-only'),
    '.claude/skills/teable-prod-query/query.sh': 'echo hi\n',
    '.codex/skills/teable-prod-query/SKILL.md': skill('An older query skill'),
    '.codex/skills/hatch-pet/SKILL.md': skill('Hatch a pet'),
    '.agents/skills/apple-design/SKILL.md': skill('Apple-style interface design'),
    '.gemini/config/settings.json': '{}',
    '.claude/skills/notes/SKILL.md': skill('Keep notes'),
    '.codex/skills/draw/SKILL.md': skill('Draw diagrams'),
    // A repository of skills, in two of the usual folders.
    'repo/skills/pdf/SKILL.md': skill('Fill PDF forms'),
    'repo/skills/pdf/fill.py': 'print(1)\n',
    'repo/.claude/skills/review/SKILL.md': skill('Review a change'),
  },
})
const isLink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true
const there = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined
try {
  await page.keyboard.press('Meta+Comma')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Skills' }).click()
  const row = (name) => page.locator(`[data-skill="${name}"]`)
  await row('apple-design').waitFor()
  check((await row('apple-design').getByText('Not shared').count()) === 0, 'a skill in ~/.agents/skills is shared')
  check(await row('hatch-pet').getByText('Not shared').isVisible(), 'one only Codex has is not')
  check(
    readlinkSync(join(home, '.claude/skills/apple-design')) === join(home, '.agents/skills/apple-design'),
    'and linked for Claude',
  )
  check(isLink(join(home, '.gemini/config/skills/apple-design')), 'and for Antigravity')
  check((await row('apple-design').locator('[title$="does not have it"]').count()) === 0, 'every agent has it')

  const teable = row('teable-prod-query')
  check(await teable.getByText('2 versions').isVisible(), 'two versions of one skill are told apart')
  check(await teable.locator('[title="Claude has it"]').isVisible(), 'Claude has it')
  check(await teable.locator('[title="Gemini does not have it"]').isVisible(), 'Gemini does not')
  await shot('skills-before')

  // Found by search, and by the agents that have them.
  await page.getByPlaceholder('Search skills').fill('hatch')
  check((await page.locator('[data-skill]').count()) === 1, 'found by search')
  await page.getByPlaceholder('Search skills').fill('')
  await page.getByRole('button', { name: 'All agents' }).click()
  await page.getByRole('menuitemradio', { name: /Gemini/ }).click()
  check(
    (await page.locator('[data-skill]').count()) === 1 && (await row('apple-design').isVisible()),
    'filtered by an agent: those it has',
  )
  await page.getByRole('button', { name: 'Gemini' }).click()
  await page.getByRole('menuitemradio', { name: 'All agents' }).click()

  // Shared from its details, picking the version.
  await teable.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('~/.codex/skills/teable-prod-query').waitFor()
  await shot('skills-detail')
  await dialog.getByRole('button', { name: 'Share with every agent' }).click()
  await dialog.getByText('There are versions of it that differ').waitFor()
  await shot('skills-pick-version')
  await dialog.getByRole('button', { name: /The one in Claude/ }).click()
  await dialog.waitFor({ state: 'detached' })
  await teable.getByText('Not shared').waitFor({ state: 'detached' })
  check(existsSync(join(home, '.agents/skills/teable-prod-query/query.sh')), 'the one picked moved to ~/.agents/skills')
  check(isLink(join(home, '.claude/skills/teable-prod-query')), 'a link left in Claude’s')
  check(!existsSync(join(home, '.codex/skills/teable-prod-query')), 'Codex’s other version is out of the way')
  const backups = () => readdirSync(join(serviceHome, 'skills-backup'))
  check(
    backups().some((at) => existsSync(join(serviceHome, 'skills-backup', at, 'codex/teable-prod-query/SKILL.md'))),
    'and kept aside, not deleted',
  )

  // Shared from the row, on hover.
  await row('hatch-pet').hover()
  await shot('skills-hover')
  await row('hatch-pet').getByRole('button', { name: 'Share it' }).click()
  await dialog.getByRole('button', { name: 'Share it' }).click()
  await row('hatch-pet').getByText('Not shared').waitFor({ state: 'detached' })
  check(existsSync(join(home, '.agents/skills/hatch-pet/SKILL.md')), 'one version: shared as it is')
  check(isLink(join(home, '.claude/skills/hatch-pet')), 'Claude has it now')
  // The ones left are told of, and can be the only ones shown.
  await page.getByText('2 skills are not shared with every agent').waitFor()
  await page.getByRole('button', { name: 'Show only these' }).click()
  check((await page.locator('[data-skill]').count()) === 2, 'only those not shared shown')
  await page.getByRole('button', { name: 'Show all' }).click()
  // Several shared at once.
  // Picked by their checkbox, seen on hover; once one is, a click picks.
  const listTop = async () => (await row('apple-design').boundingBox()).y
  const before = await listTop()
  await row('notes').hover()
  await page.getByRole('checkbox', { name: 'Select notes' }).click()
  await row('draw').click()
  const bar = page.getByRole('toolbar', { name: 'Picked skills' })
  await bar.getByText('2 selected').waitFor()
  check((await listTop()) === before, 'picking moves nothing')
  check((await page.getByRole('dialog').count()) === 0, 'a click picks, not opens, once some are picked')
  await shot('skills-selecting')
  await page.keyboard.press('Escape')
  await bar.waitFor({ state: 'detached' })
  check(true, 'Escape lets them go')
  await row('notes').hover()
  await page.getByRole('checkbox', { name: 'Select notes' }).click()
  await row('draw').click()
  await bar.getByRole('button', { name: 'Share with every agent' }).click()
  await dialog.getByText('Share 2 skills with every agent?').waitFor()
  await dialog.getByRole('button', { name: 'Share it' }).click()
  await row('draw').getByText('Not shared').waitFor({ state: 'detached' })
  check(
    existsSync(join(home, '.agents/skills/notes/SKILL.md')) && existsSync(join(home, '.agents/skills/draw/SKILL.md')),
    'several shared at once',
  )
  check((await page.getByText(/not shared with every agent/).count()) === 0, 'all shared: nothing more said')

  // Several removed: moved to the backup, links gone.
  await row('notes').hover()
  await page.getByRole('checkbox', { name: 'Select notes' }).click()
  await row('draw').click()
  await bar.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await row('notes').waitFor({ state: 'detached' })
  check(
    !there(join(home, '.agents/skills/notes')) && !there(join(home, '.claude/skills/notes')),
    'a removed skill is gone, its link too',
  )
  check(
    backups().some((at) => existsSync(join(serviceHome, 'skills-backup', at, 'agents/notes/SKILL.md'))),
    'and kept in the backup',
  )

  // Added from a folder: the skills found in it picked from.
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: /From GitHub or a folder/ }).click()
  await dialog.getByLabel('Where from').fill(join(home, 'repo'))
  await dialog.getByRole('button', { name: 'Look' }).click()
  await dialog.getByRole('button', { name: 'Add 2 skills' }).waitFor()
  await shot('skills-install')
  await dialog.getByRole('button', { name: 'Add 2 skills' }).click()
  await row('pdf').waitFor()
  check(existsSync(join(home, '.agents/skills/pdf/fill.py')), 'a skill from a folder is copied in whole')
  check(isLink(join(home, '.claude/skills/review')), 'and every agent has it')

  // A new one, started global.
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: /New skill/ }).click()
  await dialog.getByPlaceholder('release-notes').fill('Release Notes')
  check(
    (await dialog.getByPlaceholder('release-notes').inputValue()) === 'release-notes',
    'a name is made one a skill can have',
  )
  await dialog.getByRole('textbox').nth(1).fill('Writes release notes from merged PRs.')
  await dialog.getByRole('button', { name: 'Create' }).click()
  await row('release-notes').waitFor()
  check(
    readFileSync(join(home, '.agents/skills/release-notes/SKILL.md'), 'utf8').includes('Writes release notes'),
    'a new skill has its SKILL.md',
  )
  await shot('skills-after')

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`)
} finally {
  await close()
}
