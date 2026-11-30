// Pull requests in the real app, as the NSH app shows them: the inbox (its
// list by recency, review requested, labels, unread dots, filters, search),
// a pull request's Summary, Code and Checks, merging its way (asked first),
// a comment, and "Fix with agent" for failing checks. `gh` is a stand-in
// (`gh-standin.mjs`) first on PATH: nothing reaches GitHub. Screenshots in
// English and in Chinese.
//   npm run build && node e2e/parity-explorer-github.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeGhStandin } from './gh-standin.mjs'
import { launch } from './harness.mjs'

async function run(lang) {
  const bin = writeGhStandin(mkdtempSync(join(tmpdir(), 'sophon-e2e-gh-')))
  const profile = `export PATH="${bin}:$PATH"\n`
  const t = await launch({
    env: { PATH: `${bin}:${process.env.PATH}`, SOPHON_LANG: lang },
    files: { '.zshrc': profile, '.bash_profile': profile },
  })
  const { page } = t
  const zh = lang === 'zh'
  const w = (en, cn) => (zh ? cn : en)
  const step = (name) => console.log(`github ${lang}: ${name}`)
  const shot = (name) => t.shot(`parity-explorer-github-${lang}-${name}`)
  try {
    // The project's origin is the stand-in's repository: its pull requests are worked on here.
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/proj-a.git'], { cwd: t.project })
    await t.request('project.add.request', { cwd: t.project })
    await page.getByText('proj-a').first().waitFor()

    step('the inbox')
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('Pull requests')
    await page.keyboard.press('Enter')
    const list = page.locator('[data-page="inbox"]')
    await list.getByText('Tidy the app and add notes').first().waitFor({ timeout: 30_000 })
    const pr7 = page.locator('[data-pull-request="example/proj-a#7"]')
    await pr7.getByText(w('Review required', '需要审查')).waitFor({ timeout: 30_000 })
    // Its checks have come: the tab says they fail.
    await pr7.locator('[role=tab] .text-destructive').waitFor({ timeout: 15_000 })
    await page.waitForTimeout(400)
    await shot('01-inbox')
    for (const title of ['Fix the flaky upload test', 'Rework the server start-up', 'Add the app', 'Try a new bundler']) await list.getByText(title).waitFor()
    // Seen: the first, picked. The others still have their dot.
    const seen = JSON.parse(readFileSync(join(t.home, '.sophon', 'github-seen.json'), 'utf8'))
    if (!seen['example/proj-a#7']) throw new Error(`the first pull request is not marked seen: ${JSON.stringify(seen)}`)

    step('code')
    await pr7.getByRole('tab', { name: w('Code', '代码') }).click()
    await pr7.locator('section[data-file="src/app.ts"] .grid-cols-2').first().waitFor({ timeout: 15_000 })
    await pr7.locator('section[data-file="notes.md"]').waitFor()
    await page.waitForTimeout(600)
    await shot('02-code')

    step('checks')
    await pr7.getByRole('tab', { name: w('Checks', '检查') }).click()
    await pr7.getByText(w('1 checks failing', '1 项检查失败')).waitFor()
    await pr7.getByText('vercel').waitFor()
    await page.waitForTimeout(200)
    await shot('03-checks')

    step('filters')
    await pr7.getByRole('tab', { name: w('Summary', '概要') }).click()
    await page.getByRole('button', { name: w('Filter inbox', '筛选') }).click()
    await page.getByRole('menuitemcheckbox', { name: 'acme/widgets' }).waitFor()
    await page.waitForTimeout(200)
    await shot('04-filters')
    await page.getByRole('menuitemcheckbox', { name: w('Merged', '已合并') }).click()
    await list.getByText('Tidy the app and add notes').waitFor({ state: 'detached' })
    await list.getByText('Add the app').waitFor()
    await page.getByText(w('Clear filters', '清除筛选')).click()
    await page.keyboard.press('Escape')
    await list.getByText('Tidy the app and add notes').waitFor()
    await list.getByPlaceholder(w('Filter inbox', '筛选')).fill('flaky')
    await list.getByText('Tidy the app and add notes').waitFor({ state: 'detached' })
    await list.getByPlaceholder(w('Filter inbox', '筛选')).fill('')

    step('a draft with conflicts')
    await list.getByText('Rework the server start-up').click()
    const pr9 = page.locator('[data-pull-request="example/proj-a#9"]')
    await pr9.getByText(w('This branch has conflicts: resolve them before merging', '这个分支有冲突，解决后才能合并')).waitFor({ timeout: 15_000 })
    await pr9.getByText(w('No description', '没有描述')).waitFor()
    await shot('05-draft')

    step('merged')
    await list.getByText('Add the app').click()
    await page.locator('[data-pull-request="example/proj-a#3"]').getByText(w('Merged', '已合并')).first().waitFor({ timeout: 15_000 })
    await shot('06-merged')

    step('merge, its way picked, asked first')
    await list.getByText('Fix the flaky upload test').click()
    const pr42 = page.locator('[data-pull-request="acme/widgets#42"]')
    await pr42.getByText(w('Approved', '已批准')).waitFor({ timeout: 15_000 })
    await shot('07-approved')
    await pr42.getByRole('button', { name: w('Merge options', '合并方式') }).click()
    await page.getByRole('menuitem', { name: new RegExp(w('Squash and merge', '压缩并合并')) }).waitFor()
    await page.waitForTimeout(200)
    await shot('08-merge-options')
    await page.getByRole('menuitem', { name: new RegExp(w('Squash and merge', '压缩并合并')) }).click()
    await pr42.getByRole('button', { name: w('Squash and merge', '压缩并合并') }).first().click()
    const ask = pr42.getByRole('alertdialog')
    await ask.waitFor()
    await shot('09-confirm')
    await ask.getByRole('button', { name: w('Squash and merge', '压缩并合并') }).click()
    await pr42.getByText(w('Merged', '已合并')).first().waitFor({ timeout: 15_000 })
    const state = JSON.parse(readFileSync(join(bin, 'gh-state.json'), 'utf8'))
    if (state['acme/widgets#42']?.state !== 'MERGED') throw new Error(`not merged: ${JSON.stringify(state)}`)

    step('a comment')
    await list.getByText('Tidy the app and add notes').first().click()
    await pr7.getByPlaceholder(w('Leave a comment', '写评论')).fill('Checked the port: it is a number.')
    await pr7.getByRole('button', { name: w('Comment', '评论'), exact: true }).click()
    await pr7.getByText('Checked the port: it is a number.').waitFor({ timeout: 15_000 })

    step('fix with agent')
    await pr7.getByRole('tab', { name: w('Checks', '检查') }).click()
    await pr7.getByRole('button', { name: w('Fix with agent', '让 AI 修复') }).click()
    // A new conversation in the project, the prompt in its composer to read and send.
    const box = page.locator('textarea[aria-label="Message"]').first()
    await box.waitFor({ timeout: 15_000 })
    for (let i = 0; i < 50 && !/failing CI checks of example\/proj-a#7/.test(await box.inputValue()); i++) await page.waitForTimeout(100)
    if (!/failing CI checks of example\/proj-a#7/.test(await box.inputValue())) throw new Error('the fix prompt is not in the composer')
    await page.waitForTimeout(300)
    await shot('10-fix-with-agent')

    if (!existsSync(join(t.home, '.sophon', 'github-inbox.json'))) throw new Error('the inbox was not kept')
    const errors = t.errors.filter((e) => !/github\.com\/.*\.png|ERR_NAME_NOT_RESOLVED|net::/.test(e))
    if (errors.length) throw new Error(`page errors: ${errors.join('\n')}`)
  } catch (error) {
    await shot('failed').catch(() => {})
    console.log(t.errors.join('\n'))
    throw error
  } finally {
    await t.close()
  }
}

await run('en')
await run('zh')
console.log('github: ok')
