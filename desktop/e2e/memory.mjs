// Settings › Memory: what every agent remembers, in a throwaway HOME. One
// written by hand and one a worker suggested are listed; the suggestion is
// kept; one is added for the project, edited, pinned, retired and brought
// back, then deleted (its file moved aside); what Claude Code keeps in its
// own memory of the project is shown, read only.
//   pnpm run build && node e2e/memory.mjs
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`memory: ${what}`)
  console.log(`  ok  ${what}`)
}

const { page, project, serviceHome, home, errors, close, shot, request } = await launch({
  files: {
    '.aries/service/memory/hand0001.md': 'Replies in Chinese; code and commits stay in English\n',
    '.aries/service/memory/cand0001.md': [
      '---',
      'id: cand0001',
      'kind: fact',
      'status: candidate',
      'origin: agent',
      'provider: codex',
      'model: gpt-x',
      'created: 1796780000000',
      'updated: 1796780000000',
      '---',
      'The relay deploys from relay/ with its own workflow',
      '',
    ].join('\n'),
  },
})
const dir = join(serviceHome, 'memory')
const files = () => readdirSync(dir).filter((f) => f.endsWith('.md'))
const fileWith = (text) => files().find((f) => readFileSync(join(dir, f), 'utf8').includes(text))
try {
  await request('project.add.request', { cwd: project })
  // Claude Code's own memory of the project, in its folder named after the path.
  const slug = realpathSync(project).replace(/[^A-Za-z0-9]/g, '-')
  const notes = join(home, '.claude', 'projects', slug, 'memory')
  mkdirSync(notes, { recursive: true })
  writeFileSync(join(notes, 'MEMORY.md'), '- [oxfmt](oxfmt.md)\n')
  writeFileSync(
    join(notes, 'oxfmt.md'),
    '---\nname: oxfmt\ndescription: The repo formats with oxfmt\n---\n\nCI runs oxfmt --check.\n',
  )

  await page.keyboard.press('Meta+Comma')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Memory' }).click()
  await page.getByText('Replies in Chinese; code and commits stay in English').waitFor()
  check(
    await page.getByText('Every project').first().isVisible(),
    'one written by hand is the user’s, for every project',
  )
  check(!(await page.getByText('The relay deploys').isVisible()), 'a worker’s suggestion is not in use')

  // The suggestion, kept.
  await page.getByRole('button', { name: /To review/ }).click()
  const suggestion = page.getByText('The relay deploys from relay/ with its own workflow')
  await suggestion.hover()
  await page.getByRole('button', { name: 'Keep', exact: true }).click()
  await page.getByText('Nothing waits for you').waitFor()
  check(readFileSync(join(dir, 'cand0001.md'), 'utf8').includes('status: active'), 'kept: in use, in its file')

  // Added for the project.
  await page.getByRole('button', { name: /In use/ }).click()
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  const form = page.getByRole('dialog')
  await form.getByRole('textbox').fill('Run the e2e tests before a release')
  await form.getByRole('button', { name: 'Every project (about you)' }).click()
  await page.getByRole('menuitemradio', { name: 'proj-a' }).click()
  await form.getByRole('button', { name: 'Save' }).click()
  await form.waitFor({ state: 'hidden' })
  await page.getByText('Run the e2e tests before a release').waitFor()
  const added = fileWith('Run the e2e tests before a release')
  check(!!added, 'added, as a file of its own')
  check(/^project: dir:/m.test(readFileSync(join(dir, added), 'utf8')), 'for the project (a folder with no remote)')
  check(/^origin: user$/m.test(readFileSync(join(dir, added), 'utf8')), 'the user’s')

  // Edited.
  await page.getByText('Run the e2e tests before a release').click()
  await form.getByRole('textbox').fill('Run the e2e tests before every release')
  await form.getByRole('button', { name: 'Save' }).click()
  await form.waitFor({ state: 'hidden' })
  await page.getByText('Run the e2e tests before every release').waitFor()
  check(readFileSync(join(dir, added), 'utf8').includes('before every release'), 'edited in its file')

  // Pinned, retired, brought back.
  const row = page.locator('[role="button"]', { hasText: 'Run the e2e tests before every release' })
  await row.hover()
  await row.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: /^Pin/ }).click()
  await row.getByLabel('Pinned').waitFor()
  check(/^pinned: true$/m.test(readFileSync(join(dir, added), 'utf8')), 'pinned')
  await row.hover()
  await row.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Retire' }).click()
  await row.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: /Retired/ }).click()
  await row.hover()
  await row.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Restore' }).click()
  await row.waitFor({ state: 'detached' })
  check(/^status: active$/m.test(readFileSync(join(dir, added), 'utf8')), 'retired, then brought back')

  // Claude Code's own, read only.
  await page.getByRole('button', { name: /In use/ }).click()
  await page.locator('button[aria-expanded]', { hasText: 'proj-a' }).click()
  check(await page.getByText('CI runs oxfmt --check.').isVisible(), 'Claude Code’s own memory of the project shown')
  await shot('memory')

  // Deleted: its file moved aside.
  await row.hover()
  await row.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: /Delete/ }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await row.waitFor({ state: 'detached' })
  check(!existsSync(join(dir, added)), 'deleted from the list')
  check(readdirSync(join(dir, '.trash')).length === 1, 'its file moved to the trash folder, not lost')

  check(errors.length === 0, `no errors (${errors.join('; ')})`)
  console.log('memory: all good')
} catch (error) {
  await shot('memory-failed').catch(() => {})
  throw error
} finally {
  await close()
}
