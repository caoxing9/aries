// Code review and git in the real app: the
// explorer's Changes page on edits made in the test project, the diff tab
// with line comments and a note sent to the agent, split view, and git
// through the palette: commit, push, switching branch, stash and pop, and
// a pull request (a stand-in `gh` on PATH).
//   pnpm run build && node e2e/review.mjs
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './harness.mjs'

// `gh`, as far as the service asks it: no pull request until one is
// created, then an open one with checks, merged once merged.
const bin = mkdtempSync(join(tmpdir(), 'aries-e2e-gh-'))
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
const t = await launch({
  env: { PATH: `${bin}:${process.env.PATH}` },
  files: { '.zshrc': profile, '.bash_profile': profile },
})
const { page } = t
const git = (...args) =>
  execFileSync('git', ['-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', ...args], {
    cwd: t.project,
    stdio: 'pipe',
  }).toString()
const write = (path, text) => {
  mkdirSync(join(t.project, path, '..'), { recursive: true })
  writeFileSync(join(t.project, path), text)
}
const step = (name) => console.log(`review: ${name}`)
const notice = (text) => page.getByText(text).first().waitFor({ timeout: 30_000 })
/** A command of the palette (⌘K), by its words. */
const command = async (label) => {
  await page.keyboard.press('Meta+k')
  await page.keyboard.type(label)
  await page
    .getByRole('option', { name: new RegExp(`^${label}`) })
    .first()
    .click()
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

  step('changes in the project show in the Changes page')
  write(
    'src/app.ts',
    APP.replace(
      "const port = 3000\nconst host = 'localhost'",
      "const port = Number(process.env.PORT ?? 3000)\nconst host = '127.0.0.1'",
    )
      .replace("  console.log('listening on', port)\n", '  console.info(`listening on http://${host}:${port}`)\n')
      .replace('export const TIMEOUT = 30_000', 'export const TIMEOUT = 10_000\nexport const RETRIES = 3'),
  )
  write('notes.md', '# Notes\n\n- The port comes from `PORT` now.\n- Requests time out sooner.\n')
  writeFileSync(join(t.project, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0, 0, 0]))
  // The explorer's launcher.
  await page.getByTestId('explorer-launcher').getByRole('button', { name: 'Changes' }).click()
  const changes = page.locator('[data-panel-page="changes"]')
  await changes.locator('section[data-file="src/app.ts"] [data-anchor="new:5"]').waitFor({ timeout: 30_000 })
  await changes.locator('section[data-file="notes.md"]').waitFor()
  await changes.locator('section[data-file="logo.png"]').getByText('Binary file not shown').waitFor()
  // Syntax colours arrive a moment after the lines; the words changed are marked.
  await changes.locator('[data-anchor="new:4"] .shiki span[style]').first().waitFor({ timeout: 15_000 })
  await changes.locator('[data-anchor="new:5"] mark').first().waitFor()
  await page.waitForTimeout(300)
  await t.shot('review-1-changes')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForTimeout(200)
  await t.shot('review-1-changes-dark')
  await page.emulateMedia({ colorScheme: 'light' })

  step('all of them in a tab')
  await changes.getByRole('button', { name: 'Open in a tab' }).click()
  const pane = page.locator('[data-pane="diff"]')
  await page.getByRole('tab', { name: 'All changes' }).waitFor()
  await pane.getByRole('radio', { name: 'Unified' }).click()
  const appFile = pane.locator('section[data-file="src/app.ts"]')
  await appFile.locator('[data-anchor="new:5"]').waitFor()

  step('a comment on a line')
  const row = appFile.locator('[data-anchor="new:4"]')
  await row.hover()
  await row.getByRole('button', { name: 'Comment on these lines' }).click()
  await page.getByPlaceholder('Leave a comment for the agent').fill('Parse the port once, and fail on a bad value.')
  await page.getByPlaceholder('Leave a comment for the agent').press('Enter')
  await appFile.getByText('Parse the port once').waitFor()

  step('a comment on lines dragged over')
  const from = appFile.locator('[data-anchor="new:9"]')
  await from.hover()
  const plus = await from.getByRole('button', { name: 'Comment on these lines' }).boundingBox()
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
    el.querySelector('[data-anchor]')
      .closest('.relative')
      .dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  await appFile.getByRole('button', { name: 'Comment', exact: true }).click()
  await appFile.getByText('Lines 18–19').waitFor()
  await page.getByPlaceholder('Leave a comment for the agent').fill('Why fewer retries than the old timeout allowed?')
  await page.getByPlaceholder('Leave a comment for the agent').press('Enter')
  await page.getByPlaceholder('Send 3 line comments, with a note…').waitFor()
  await page.getByLabel('Review note').fill('Otherwise this reads well.')
  await page.waitForTimeout(200)
  await t.shot('review-2-comments')

  step('the review goes to the agent as one message')
  await page.getByLabel('Review note').press('Enter')
  await notice(/Review sent to/)
  await page.getByPlaceholder(/^Ask the agent about these changes/).waitFor()
  // Back to the conversation, its tab the strip's first.
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').first().click()
  await page.getByText('Review of `src/app.ts`:').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(400)
  await t.shot('review-3-sent')

  step('split layout')
  await changes.getByRole('button', { name: 'Open in a tab' }).click()
  await pane.getByRole('radio', { name: 'Split' }).click()
  await appFile.locator('.grid-cols-2').first().waitFor()
  await page.waitForTimeout(300)
  await t.shot('review-4-split')
  await page.getByRole('button', { name: 'Close diff' }).click()
  await pane.waitFor({ state: 'detached' })

  step('⌘P opens a changed file’s diff')
  await page.keyboard.press('Meta+p')
  await page.getByPlaceholder('Find a changed file…').fill('notes')
  await page.keyboard.press('Enter')
  await pane.locator('section[data-file="notes.md"]').waitFor()
  await page.getByRole('tab', { name: 'notes.md' }).waitFor()
  await page.getByRole('button', { name: 'Close diff' }).click()

  step('commit all')
  await command('Commit all changes')
  await page.getByLabel('Commit message').fill('Tidy the app and add notes')
  await page.waitForTimeout(150)
  await t.shot('review-5-commit-dialog')
  await page.getByRole('dialog').getByRole('button', { name: 'Commit', exact: true }).click()
  await notice('Commit done')
  await changes.getByText('No changes', { exact: true }).waitFor({ timeout: 30_000 })
  if (!/Tidy the app/.test(git('log', '-1', '--format=%s'))) throw new Error('the commit is not in the repository')
  await t.shot('review-6-committed')

  step('push')
  await command('Push')
  await notice('Push done')
  if (git('rev-parse', 'main') !== git('rev-parse', 'origin/main')) throw new Error('main was not pushed')

  step('switch branch')
  git('branch', 'feature')
  await command('Switch branch')
  await page.getByLabel('Search branches').fill('feat')
  await page.getByRole('dialog').getByText('feature', { exact: true }).waitFor()
  await t.shot('review-9-switch-branch')
  await page.getByRole('dialog').getByText('feature', { exact: true }).click()
  await notice('Switch branch done')
  for (let i = 0; i < 50 && git('branch', '--show-current').trim() !== 'feature'; i++) await page.waitForTimeout(100)
  if (git('branch', '--show-current').trim() !== 'feature') throw new Error('not on feature')

  step('stash and pop')
  write('notes.md', '# Notes\n\n- The port comes from `PORT` now.\n- Requests time out sooner.\n- Three retries.\n')
  await changes.locator('section[data-file="notes.md"]').waitFor({ timeout: 30_000 })
  await command('Stash changes')
  await notice('Stash done')
  await changes.getByText('No changes', { exact: true }).waitFor({ timeout: 30_000 })
  await command('Pop latest stash')
  await notice('Pop stash done')
  await changes.locator('section[data-file="notes.md"]').waitFor({ timeout: 30_000 })
  git('commit', '-qam', 'Note the retries')
  // A commit made elsewhere shows in the page by itself.
  await changes.getByText('No changes', { exact: true }).waitFor({ timeout: 30_000 })

  step('a pull request: create, then squash and merge')
  await command('Create pull request')
  await notice(/Pull request created: https:\/\/github.com\/example\/proj-a\/pull\/7/)
  // An open one is merged, from the palette.
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('Squash')
    const found = await page
      .getByRole('option', { name: /^Squash and merge/ })
      .first()
      .isVisible()
      .catch(() => false)
    if (found) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(1000)
  }
  await page
    .getByRole('option', { name: /^Squash and merge/ })
    .first()
    .click()
  await notice('Merge pull request done')
  if (!existsSync(prState)) throw new Error('gh was not asked')
  await page.waitForTimeout(600)
  await t.shot('review-12-merged')

  step('⇧⌘D closes and opens the Changes page')
  await page.keyboard.press('Shift+Meta+D')
  await changes.waitFor({ state: 'hidden' })
  await page.keyboard.press('Shift+Meta+D')
  await changes.waitFor()

  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('review: ok')
} catch (error) {
  await t.shot('review-failed').catch(() => {})
  throw error
} finally {
  await t.close()
}
