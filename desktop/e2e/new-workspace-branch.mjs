// A new conversation in a worktree started from a branch picked in the
// folder's menu (Branch ›, as Claude's): the menu searches as typed, the
// pick turns Worktree on and says the branch, and the worktree made has
// that branch's files. Screenshots to e2e/shots/new-workspace-branch-*.png.
//   npm run build && node e2e/new-workspace-branch.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const t = await launch({ width: 1100, height: 760, env: { SOPHON_LANG: 'zh' } })
const { page } = t
const shot = (name) => t.shot(`new-workspace-branch-${name}`)
const git = (...args) => execFileSync('git', args, { cwd: t.project, stdio: 'ignore' })

try {
  // A branch with a file of its own.
  git('checkout', '-q', '-b', 'feature-x')
  writeFileSync(join(t.project, 'only-on-x.txt'), 'x\n')
  git('add', '.')
  git('-c', 'user.email=e2e@sophon', '-c', 'user.name=e2e', 'commit', '-qm', 'x')
  git('checkout', '-q', 'main')
  await t.request('project.add.request', { cwd: t.project })
  // The project settled in the list (a menu opened while it arrives closes again).
  await page.waitForTimeout(1500)

  await page.getByTestId('project-picker').click()
  const trigger = page.getByTestId('branch-menu')
  await trigger.hover()
  await page.getByText('main', { exact: true }).first().waitFor()
  const search = page.getByRole('textbox', { name: '搜索分支…' })
  await search.waitFor()
  // Into it as a hand goes: along the row, then onto the search.
  const tb = await trigger.boundingBox()
  const sb = await search.boundingBox()
  await page.mouse.move(sb.x + 20, tb.y + tb.height / 2, { steps: 8 })
  await page.mouse.move(sb.x + 20, sb.y + sb.height / 2, { steps: 8 })
  await shot('menu')
  await page.keyboard.type('feat')
  await page.waitForTimeout(400)
  assert.equal(await search.inputValue(), 'feat')
  const items = page.locator('[data-slot=dropdown-menu-sub-content] [role=menuitem]')
  assert.deepEqual(await items.allInnerTexts(), ['feature-x'])
  await shot('searched')
  const ib = await items.first().boundingBox()
  await page.mouse.move(ib.x + 30, ib.y + ib.height / 2, { steps: 5 })
  await page.mouse.down()
  await page.mouse.up()
  const where = page.getByTestId('new-workspace-where')
  await where.getByText('Worktree · 基于 feature-x').waitFor()
  await shot('picked')

  // The conversation's worktree has the branch's files.
  await page.locator('[role=textbox]').first().click()
  await page.keyboard.type('What is in this folder?')
  await page.keyboard.press('Enter')
  await page.getByTestId('workspace').waitFor({ timeout: 90_000 })
  await page.waitForTimeout(1500)
  const { entries = [] } = await t.request('fetch_agents_request', { page: { limit: 10 } })
  const cwd = entries.map((e) => e.agent ?? e).map((a) => a.cwd).find((c) => c && c !== t.project)
  assert.ok(cwd && existsSync(join(cwd, 'only-on-x.txt')), `the worktree (${cwd}) starts from feature-x`)
  console.log('new-workspace-branch: ok')
} finally {
  await t.close()
}
