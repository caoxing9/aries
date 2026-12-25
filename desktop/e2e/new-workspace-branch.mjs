import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const t = await launch({ width: 1100, height: 760, env: { ARIES_LANG: 'zh' } })
const { page } = t
const shot = (name) => t.shot(`new-workspace-branch-${name}`)
const git = (...args) => execFileSync('git', args, { cwd: t.project, stdio: 'ignore' })
const commitFile = (branch, file) => {
  git('checkout', '-q', '-b', branch, 'main')
  writeFileSync(join(t.project, file), `${branch}\n`)
  git('add', '.')
  git('-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', 'commit', '-qm', branch)
}
const where = page.getByTestId('new-workspace-where')

async function start(text) {
  const before = new Set(
    ((await t.request('fetch_agents_request', { page: { limit: 50 } })).entries ?? []).map((e) => (e.agent ?? e).id),
  )
  await page.locator('[role=textbox]').first().click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
  await page.getByTestId('workspace').waitFor({ timeout: 90_000 })
  for (let i = 0; i < 40; i++) {
    const { entries = [] } = await t.request('fetch_agents_request', { page: { limit: 50 } })
    const fresh = entries.map((e) => e.agent ?? e).find((a) => !before.has(a.id))
    if (fresh?.cwd) return fresh.cwd
    await page.waitForTimeout(250)
  }
  throw new Error('no new conversation')
}

try {
  const upstream = join(mkdtempSync(join(tmpdir(), 'aries-e2e-upstream-')), 'up.git')
  const elsewhere = join(upstream, '..', 'elsewhere')
  execFileSync('git', ['clone', '-q', '--bare', t.project, upstream])
  git('remote', 'add', 'origin', upstream)
  git('fetch', '-q', 'origin')
  git('remote', 'set-head', 'origin', 'main')
  execFileSync('git', ['clone', '-q', upstream, elsewhere])
  writeFileSync(join(elsewhere, 'merged-since.txt'), 'merged\n')
  const there = (...args) => execFileSync('git', args, { cwd: elsewhere, stdio: 'ignore' })
  there('add', '.')
  there('-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', 'commit', '-qm', 'merged since')
  there('push', '-q', 'origin', 'main')
  commitFile('feature-x', 'only-on-x.txt')
  commitFile('wip', 'only-on-wip.txt')
  await t.request('project.add.request', { cwd: t.project })
  await page.waitForTimeout(1500)

  await where.getByRole('checkbox', { name: 'Worktree' }).click()
  await where.getByText('Worktree · 基于 origin/main').waitFor()
  await shot('from-main')
  const first = await start('What is in this folder?')
  assert.ok(
    !existsSync(join(first, 'only-on-wip.txt')) && !existsSync(join(first, 'only-on-x.txt')),
    `the worktree (${first}) starts from main`,
  )
  assert.ok(existsSync(join(first, 'merged-since.txt')), `the worktree (${first}) has what the remote has now`)
  assert.ok(!existsSync(join(t.project, 'merged-since.txt')), 'the folder itself is left as it was')

  await page.keyboard.press('Meta+n')
  await page.getByTestId('new-workspace').waitFor()
  await page.waitForTimeout(3000)
  assert.equal(
    await where.getByRole('checkbox', { name: 'Worktree' }).getAttribute('data-state'),
    'checked',
    'Worktree is kept on',
  )

  await page.getByTestId('project-picker').click()
  const trigger = page.getByTestId('branch-menu')
  await trigger.hover()
  const items = page.locator('[data-slot=dropdown-menu-sub-content] [role=menuitem]')
  await items.first().waitFor()
  await page.waitForTimeout(300)
  assert.equal((await items.first().innerText()).trim(), 'origin/main', 'origin/main first')
  assert.equal((await items.nth(1).innerText()).trim(), 'main', 'main next')
  const search = page.getByRole('textbox', { name: '搜索分支…' })
  const tb = await trigger.boundingBox()
  const sb = await search.boundingBox()
  await page.mouse.move(sb.x + 20, tb.y + tb.height / 2, { steps: 8 })
  await page.mouse.move(sb.x + 20, sb.y + sb.height / 2, { steps: 8 })
  await shot('menu')
  await page.keyboard.type('feat')
  await page.waitForTimeout(400)
  assert.equal(await search.inputValue(), 'feat')
  assert.deepEqual(await items.allInnerTexts(), ['feature-x'])
  await shot('searched')
  const ib = await items.first().boundingBox()
  await page.mouse.move(ib.x + 30, ib.y + ib.height / 2, { steps: 5 })
  await page.mouse.down()
  await page.mouse.up()
  await where.getByText('Worktree · 基于 feature-x').waitFor()
  await shot('picked')
  const second = await start('And now?')
  assert.ok(existsSync(join(second, 'only-on-x.txt')), `the worktree (${second}) starts from feature-x`)
  console.log('new-workspace-branch: ok')
} finally {
  await t.close()
}
