// Code review and git in the real app: the Changes panel on edits made in
// the test project, line comments and a note sent to the agent, split
// view, commit, the commits list, push, switching branch, stash and pop,
// merging into the base, and a pull request (a stand-in `gh` on PATH).
//   npm run build && node e2e/review.mjs
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './harness.mjs'

// `gh`, as far as the service asks it: no pull request until one is
// created, then an open one with checks, merged once merged.
const bin = mkdtempSync(join(tmpdir(), 'sophon-e2e-gh-'))
const prState = join(bin, 'pr-state')
writeFileSync(
  join(bin, 'gh'),
  `#!/bin/sh
state="${prState}"
pr() {
  printf '{"number":7,"url":"https://github.com/example/proj-a/pull/7","title":"Tidy the app and add notes","state":"%s","isDraft":false,"baseRefName":"main","headRefName":"feature","mergeable":"MERGEABLE","reviewDecision":"APPROVED","statusCheckRollup":[{"name":"build","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"test","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"lint","status":"IN_PROGRESS","conclusion":""}]}' "$1"
}
case "$1 $2" in
  "pr view") [ -f "$state" ] && pr "$(cat "$state")" && exit 0; echo 'no pull requests found for branch "feature"' >&2; exit 1 ;;
  "pr create") echo OPEN > "$state"; echo https://github.com/example/proj-a/pull/7 ;;
  "pr merge") echo MERGED > "$state" ;;
  *) echo "gh stand-in: $*" >&2; exit 1 ;;
esac
`,
)
chmodSync(join(bin, 'gh'), 0o755)

// The service's PATH starts with the login shell's: the stand-in goes first there too.
const profile = `export PATH="${bin}:$PATH"\n`
const t = await launch({ env: { PATH: `${bin}:${process.env.PATH}` }, files: { '.zshrc': profile, '.bash_profile': profile } })
const { page } = t
const git = (...args) => execFileSync('git', ['-c', 'user.email=e2e@sophon', '-c', 'user.name=e2e', ...args], { cwd: t.project, stdio: 'pipe' }).toString()
const write = (path, text) => {
  mkdirSync(join(t.project, path, '..'), { recursive: true })
  writeFileSync(join(t.project, path), text)
}
const step = (name) => console.log(`review: ${name}`)
const notice = (text) => page.getByText(text).first().waitFor({ timeout: 30_000 })
const branchChip = () => page.locator('header button[title="Git"], header button[title$="…"]').first()
const openGitMenu = async () => {
  await branchChip().click()
  await page.getByRole('menu').waitFor()
}

const APP = `// The app's entry.
import { serve } from './server'

const port = 3000
const host = 'localhost'

export function start() {
  const server = serve({ port, host })
  console.log('listening on', port)
  return server
}

export function stop(server) {
  server.close()
}

/** How long a request may take. */
export const TIMEOUT = 30_000
`

try {
  // A remote of its own (a bare repository beside it), and a first version of the app.
  const remote = join(t.home, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  git('remote', 'add', 'origin', remote)
  git('config', 'push.autoSetupRemote', 'true')
  write('src/app.ts', APP)
  git('add', '.')
  git('commit', '-qm', 'Add the app')
  git('push', '-q', '-u', 'origin', 'main')
  git('remote', 'set-head', 'origin', 'main')

  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()

  step('a workspace and a conversation')
  const box = page.getByPlaceholder('What should the agent do?')
  await box.fill('List the files here.')
  await box.press('Enter')
  const allow = page.getByRole('button', { name: /^Allow$/ }).first()
  const reply = page.getByText('What is here').first()
  await Promise.race([allow.waitFor({ timeout: 60_000 }), reply.waitFor({ timeout: 60_000 })])
  if (await allow.isVisible()) await allow.click()
  await reply.waitFor({ timeout: 60_000 })
  await branchChip().waitFor()

  step('changes in the project show in the panel')
  write(
    'src/app.ts',
    APP.replace("const port = 3000\nconst host = 'localhost'", "const port = Number(process.env.PORT ?? 3000)\nconst host = '127.0.0.1'")
      .replace("  console.log('listening on', port)\n", "  console.info(`listening on http://${host}:${port}`)\n")
      .replace('export const TIMEOUT = 30_000', 'export const TIMEOUT = 10_000\nexport const RETRIES = 3'),
  )
  write('notes.md', '# Notes\n\n- The port comes from `PORT` now.\n- Requests time out sooner.\n')
  writeFileSync(join(t.project, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0, 0, 0]))
  // The explorer's launcher, as the NSH app's.
  await page.getByTestId('explorer-launcher').getByRole('button', { name: 'Changes' }).click()
  const appFile = page.locator('section[data-file="src/app.ts"]')
  await appFile.locator('[data-anchor="new:5"]').waitFor({ timeout: 30_000 })
  await page.locator('section[data-file="notes.md"]').waitFor()
  await page.locator('section[data-file="logo.png"]').getByText('Binary file not shown').waitFor()
  // Syntax colours arrive a moment after the lines.
  await appFile.locator('[data-anchor="new:4"] .shiki span[style]').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(300)
  await t.shot('review-1-changes')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForTimeout(200)
  await t.shot('review-1-changes-dark')
  await page.emulateMedia({ colorScheme: 'light' })

  step('a comment on a line')
  const row = appFile.locator('[data-anchor="new:4"]')
  await row.hover()
  await row.getByRole('button', { name: 'Comment on this line' }).click()
  await page.getByPlaceholder('Leave a comment for the agent').fill('Parse the port once, and fail on a bad value.')
  await page.getByPlaceholder('Leave a comment for the agent').press('Enter')
  await appFile.getByText('Parse the port once').waitFor()

  step('a comment on lines dragged over')
  const from = appFile.locator('[data-anchor="new:9"]')
  await from.hover()
  const plus = await from.getByRole('button', { name: 'Comment on this line' }).boundingBox()
  const to = await appFile.locator('[data-anchor="new:11"]').boundingBox()
  await page.mouse.move(plus.x + plus.width / 2, plus.y + plus.height / 2)
  await page.mouse.down()
  await page.mouse.move(plus.x + plus.width / 2, to.y + to.height / 2, { steps: 6 })
  await page.mouse.up()
  await appFile.getByText('Lines 9–11').waitFor()
  await page.getByPlaceholder('Leave a comment for the agent').fill('Return the server and log once it listens.')
  await page.getByRole('button', { name: 'Comment', exact: true }).click()
  await appFile.getByText('Return the server and log').waitFor()

  step('a comment on selected text')
  await appFile.evaluate((el) => {
    const a = el.querySelector('[data-anchor="new:18"] .shiki')
    const b = el.querySelector('[data-anchor="new:19"] .shiki')
    const range = document.createRange()
    range.setStart(a.firstChild ?? a, 0)
    range.setEnd(b.lastChild ?? b, 1)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    el.querySelector('[data-anchor]').closest('.relative.font-mono').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  await appFile.getByRole('button', { name: 'Comment', exact: true }).click()
  await appFile.getByText('Lines 18–19').waitFor()
  await page.getByPlaceholder('Leave a comment for the agent').fill('Why fewer retries than the old timeout allowed?')
  await page.getByPlaceholder('Leave a comment for the agent').press('Enter')
  await page.getByText('3 comments').waitFor()
  await page.getByLabel('Review note').fill('Otherwise this reads well.')
  await page.waitForTimeout(200)
  await t.shot('review-2-comments')

  step('the review goes to the agent as one message')
  await page.getByLabel('Review note').press('Enter')
  await notice(/Review sent to/)
  await page.locator('main').getByText('Review of `src/app.ts`:').first().waitFor({ timeout: 15_000 }).catch(async () => {
    // The timeline may live outside <main>.
    await page.getByText('Review of `src/app.ts`:').first().waitFor({ timeout: 15_000 })
  })
  await page.getByPlaceholder(/^Ask the agent about these changes/).waitFor()
  await page.waitForTimeout(400)
  await t.shot('review-3-sent')

  step('split layout')
  await page.getByRole('button', { name: 'Split' }).click()
  await appFile.locator('.grid-cols-2').first().waitFor()
  await page.getByRole('button', { name: 'Widen the panel' }).click()
  await page.waitForTimeout(300)
  await t.shot('review-4-split')
  await page.getByRole('button', { name: 'Narrow the panel' }).click()
  await page.getByRole('button', { name: 'Unified' }).click()

  step('commit all')
  await page.getByRole('button', { name: 'Commit', exact: true }).first().click()
  await page.getByLabel('Commit message').fill('Tidy the app and add notes')
  await page.waitForTimeout(150)
  await t.shot('review-5-commit-dialog')
  await page.getByRole('dialog').getByRole('button', { name: 'Commit', exact: true }).click()
  await notice('Committed')
  await page.getByText('No changes', { exact: true }).waitFor({ timeout: 30_000 })
  if (!/Tidy the app/.test(git('log', '-1', '--format=%s'))) throw new Error('the commit is not in the repository')
  // One to push.
  await branchChip().locator('span[title="1 to push"]').waitFor({ timeout: 15_000 })
  await t.shot('review-6-committed')

  step('the commits list and a commit file diff')
  await page.getByRole('tab', { name: 'Commits' }).click()
  await page.getByRole('button', { name: /Tidy the app and add notes/ }).click()
  await page.getByRole('button', { name: /app\.ts\s*src/ }).click()
  await page.locator('[data-anchor="new:4"]').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(300)
  await t.shot('review-7-commits')

  step('push')
  await openGitMenu()
  await t.shot('review-8-git-menu')
  await page.getByRole('menuitem', { name: /^Push/ }).click()
  await notice('Pushed')
  await branchChip().locator('span[title="1 to push"]').waitFor({ state: 'detached', timeout: 15_000 })

  step('switch branch')
  git('branch', 'feature')
  await openGitMenu()
  await page.getByRole('menuitem', { name: 'Switch branch…' }).click()
  await page.getByLabel('Find a branch').fill('feat')
  await page.getByRole('dialog').getByText('feature', { exact: true }).waitFor()
  await t.shot('review-9-switch-branch')
  await page.getByLabel('Find a branch').press('Enter')
  await notice('Switched to feature')
  await branchChip().getByText('feature', { exact: true }).waitFor({ timeout: 15_000 })

  step('stash and pop')
  await page.getByRole('tab', { name: 'Changes' }).click()
  write('notes.md', '# Notes\n\n- The port comes from `PORT` now.\n- Requests time out sooner.\n- Three retries.\n')
  await page.locator('section[data-file="notes.md"]').waitFor({ timeout: 30_000 })
  await openGitMenu()
  await page.getByRole('menuitem', { name: 'Stash changes' }).click()
  await notice('Changes stashed')
  await page.getByText('No changes', { exact: true }).waitFor({ timeout: 30_000 })
  await openGitMenu()
  await page.getByRole('menuitem', { name: 'Pop latest stash' }).click()
  await notice('Stash popped')
  await page.locator('section[data-file="notes.md"]').waitFor({ timeout: 30_000 })

  step('merge into the base')
  git('commit', '-qam', 'Note the retries')
  // A commit made elsewhere shows in the panel by itself.
  await page.getByText('No changes', { exact: true }).waitFor({ timeout: 30_000 })
  await openGitMenu()
  await page.getByRole('menuitem', { name: 'Merge into main' }).click()
  await page.getByRole('dialog').getByText('Merge feature into main?').waitFor()
  await page.getByRole('dialog').getByRole('button', { name: 'Merge', exact: true }).click()
  await notice('Merged into base')
  if (git('rev-parse', 'main') !== git('rev-parse', 'feature')) throw new Error('main did not move to feature')

  step('a pull request: create, its badge and checks, squash and merge')
  await openGitMenu()
  await page.getByRole('menuitem', { name: 'Create pull request' }).click()
  await notice(/Pull request created/)
  const badge = page.locator('header button[title="Tidy the app and add notes"]')
  await badge.waitFor({ timeout: 30_000 })
  await badge.click()
  await page.getByRole('menu').getByText('Checks · 2/3 passed').waitFor()
  await page.waitForTimeout(200)
  await t.shot('review-10-pull-request')
  await page.getByRole('menuitem', { name: 'Squash and merge' }).click()
  await page.getByRole('dialog').getByText('Squash and merge #7?').waitFor()
  await t.shot('review-11-merge-confirm')
  await page.getByRole('dialog').getByRole('button', { name: 'Squash and merge' }).click()
  await notice('Pull request merged')
  if (!existsSync(prState)) throw new Error('gh was not asked')
  await page.waitForTimeout(600)
  await t.shot('review-12-merged')

  step('⇧⌘D closes and opens the panel')
  await page.keyboard.press('Shift+Meta+D')
  await page.getByRole('tab', { name: 'Commits' }).waitFor({ state: 'detached' })
  await page.keyboard.press('Shift+Meta+D')
  await page.getByRole('tab', { name: 'Commits' }).waitFor()

  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('review: ok')
} catch (error) {
  await t.shot('review-failed').catch(() => {})
  throw error
} finally {
  await t.close()
}
