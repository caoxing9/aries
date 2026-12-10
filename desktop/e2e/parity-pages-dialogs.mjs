// The pages' dialogs, the palette and the pull requests, screenshotted in
// English and Chinese (`e2e/shots/parity-dialogs-<lang>-*`):
// add project, a project's menu, rename and settings, import projects,
// an update, ⌘K. (Feedback and labels are the frame's; where links open, the timeline's.)
//   pnpm run build && node e2e/parity-pages-dialogs.mjs [en|zh]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const langs = process.argv[2] ? [process.argv[2]] : ['en', 'zh']

for (const lang of langs) {
  const zh = lang === 'zh'
  const tr = (en, cn) => (zh ? cn : en)
  // No GitHub account of the person running it.
  const t = await launch({ env: { ARIES_LANG: lang, GH_TOKEN: '', GITHUB_TOKEN: '', GH_CONFIG_DIR: '/nonexistent' } })
  const { page } = t
  const aside = page.locator('aside')
  const dialog = page.getByRole('dialog')
  let n = 0
  const shot = async (name) => {
    await page.waitForTimeout(300)
    await t.shot(`parity-dialogs-${lang}-${String(n++).padStart(2, '0')}-${name}`)
  }
  const step = (name) => console.log(`parity-dialogs ${lang}: ${name}`)
  const esc = async () => {
    await page.keyboard.press('Escape')
    await dialog
      .first()
      .waitFor({ state: 'detached' })
      .catch(() => {})
  }
  try {
    await t.request('project.add.request', { cwd: t.project })
    await aside.getByText('proj-a').first().waitFor()
    await shot('home')

    step('palette')
    await page.keyboard.press('Meta+k')
    await dialog.getByPlaceholder(tr('Search workspaces, agents and actions…', '搜索对话和操作…')).waitFor()
    for (const word of zh
      ? ['操作', '新对话', '设置', '历史', '自动化', '用量', '导入项目', '切换侧边栏']
      : [
          'Actions',
          'New conversation',
          'Settings',
          'History',
          'Automations',
          'Usage',
          'Import projects',
          'Toggle sidebar',
        ])
      await dialog.getByText(word, { exact: true }).first().waitFor()
    await shot('palette')
    await page.keyboard.type(zh ? '拉取' : 'pull')
    await shot('palette-typed')
    await esc()

    step('add project')
    // From the new conversation page (the projects' + opens it, as Claude's): the project chip's New project folder….
    await page.keyboard.press('Meta+n')
    await page.getByTestId('project-picker').click()
    await page.getByRole('menuitem', { name: tr('New project folder…', '新建项目文件夹…') }).click()
    await dialog.getByRole('radio', { name: tr('Existing folder', '已有文件夹') }).click()
    await dialog
      .getByText(
        tr(
          'Pick a folder on this computer; Aries lists it with your projects',
          '选择这台电脑上的文件夹，Aries 会把它列入你的项目',
        ),
      )
      .waitFor()
    await shot('add-project-open')
    await dialog.getByRole('radio', { name: tr('New folder', '新建文件夹') }).click()
    await dialog.getByPlaceholder(tr('Folder name', '文件夹名称')).fill('notes-app')
    await shot('add-project-create')
    await dialog.getByRole('button', { name: tr('Create', '创建') }).click()
    await aside.getByText('notes-app').first().waitFor()

    step('project menu')
    const row = aside
      .getByText('proj-a', { exact: true })
      .first()
      .locator('xpath=ancestor::div[contains(@class,"group")][1]')
    await row.hover()
    await row.getByRole('button', { name: tr('Project actions', '项目操作') }).click()
    await shot('project-menu')
    await page.getByRole('menuitem', { name: tr('Rename', '重命名') }).click()
    await dialog.locator('input').waitFor()
    await shot('rename-project')
    await esc()
    await row.hover()
    await row.getByRole('button', { name: tr('Project actions', '项目操作') }).click()
    await page.getByRole('menuitem', { name: tr('Project settings', '项目设置') }).click()
    await dialog.locator('textarea').waitFor()
    await shot('project-settings')
    await esc()

    step('import projects')
    const old = join(t.home, 'old-proj')
    const kept = join(t.home, '.claude', 'projects', '-old-proj')
    mkdirSync(old, { recursive: true })
    mkdirSync(kept, { recursive: true })
    const id = '11111111-1111-4111-8111-111111111111'
    const line = (type, message, k) =>
      JSON.stringify({
        type,
        sessionId: id,
        cwd: old,
        uuid: `${id.slice(0, 8)}-${k}`,
        timestamp: new Date().toISOString(),
        message,
      })
    writeFileSync(join(kept, `${id}.jsonl`), `${line('user', { role: 'user', content: 'Refactor the parser' }, 1)}\n`)
    await page.keyboard.press('Meta+n')
    // On the new workspace page, from the project chip under the composer.
    await page.getByTestId('project-picker').click()
    await page.getByRole('menuitem', { name: tr('Import projects', '导入项目') }).click()
    await dialog
      .getByText(tr('From your Claude Code and Codex history', '来自 Claude Code 和 Codex 的历史记录'))
      .waitFor({ timeout: 60_000 })
    await shot('import-projects')
    await dialog.getByRole('button', { name: tr('Review all 1', '查看全部 1 个') }).click()
    await dialog.getByText(tr('Other folders', '其他文件夹')).click()
    await dialog.getByText('old-proj').first().waitFor()
    await shot('import-projects-review')
    await esc()

    step('update')
    await page.evaluate(() => window.ariesDialogs.open({ kind: 'update' }))
    await dialog.getByRole('button', { name: tr('Later', '稍后') }).waitFor()
    await shot('update')
    await esc()

    step('pull requests')
    await page.keyboard.press('Meta+k')
    await page.keyboard.type(tr('Pull requests', '拉取请求'))
    await page.keyboard.press('Enter')
    await page.getByPlaceholder(tr('Filter inbox', '筛选')).waitFor()
    await page.waitForTimeout(3000)
    await shot('inbox')

    if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
    console.log(`parity-dialogs ${lang}: ok`)
  } catch (error) {
    await t.shot(`parity-dialogs-${lang}-failed`).catch(() => {})
    throw error
  } finally {
    await t.close()
  }
}
