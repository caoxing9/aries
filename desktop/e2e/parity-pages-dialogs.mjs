// The pages' dialogs, the palette and the pull requests as the NSH app has
// them, screenshotted in English and Chinese (`e2e/shots/parity-dialogs-<lang>-*`):
// add project, a project's menu, rename and settings, import projects,
// report an issue, where links open, an update, labels, ⌘K.
//   npm run build && node e2e/parity-pages-dialogs.mjs [en|zh]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const langs = process.argv[2] ? [process.argv[2]] : ['en', 'zh']

for (const lang of langs) {
  const zh = lang === 'zh'
  const tr = (en, cn) => (zh ? cn : en)
  // No GitHub account of the person running it.
  const t = await launch({ env: { SOPHON_LANG: lang, GH_TOKEN: '', GITHUB_TOKEN: '', GH_CONFIG_DIR: '/nonexistent' } })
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
    await dialog.first().waitFor({ state: 'detached' }).catch(() => {})
  }
  try {
    await t.request('project.add.request', { cwd: t.project })
    await aside.getByText('proj-a').first().waitFor()
    await shot('home')

    step('palette')
    await page.keyboard.press('Meta+k')
    await dialog.getByPlaceholder(tr('Search workspaces, agents and actions…', '搜索对话和操作…')).waitFor()
    for (const word of zh ? ['操作', '新对话', '设置', '历史', '自动化', '用量', '导入项目', '切换侧边栏'] : ['Actions', 'New workspace', 'Settings', 'History', 'Automations', 'Usage', 'Import projects', 'Toggle sidebar'])
      await dialog.getByText(word, { exact: true }).first().waitFor()
    await shot('palette')
    await page.keyboard.type(zh ? '拉取' : 'pull')
    await shot('palette-typed')
    await esc()

    step('add project')
    await aside.getByRole('button', { name: /^(Add project|添加项目)$/ }).first().click()
    await dialog.getByText(tr('Pick a folder on this computer; Sophon lists it with your projects', '选择这台电脑上的文件夹，Sophon 会把它列入你的项目')).waitFor()
    await shot('add-project-open')
    await dialog.getByRole('radio', { name: tr('New folder', '新建文件夹') }).click()
    await dialog.getByPlaceholder(tr('Folder name', '文件夹名称')).fill('notes-app')
    await shot('add-project-create')
    await dialog.getByRole('button', { name: tr('Create', '创建') }).click()
    await aside.getByText('notes-app').first().waitFor()

    step('project menu')
    const row = aside.getByText('proj-a', { exact: true }).first().locator('xpath=ancestor::div[contains(@class,"group")][1]')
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
    const line = (type, message, k) => JSON.stringify({ type, sessionId: id, cwd: old, uuid: `${id.slice(0, 8)}-${k}`, timestamp: new Date().toISOString(), message })
    writeFileSync(join(kept, `${id}.jsonl`), `${line('user', { role: 'user', content: 'Refactor the parser' }, 1)}\n`)
    await page.keyboard.press('Meta+n')
    await page.getByRole('button', { name: tr('Import projects', '导入项目') }).first().click()
    await dialog.getByText(tr('From your Claude Code and Codex history', '来自 Claude Code 和 Codex 的历史记录')).waitFor({ timeout: 60_000 })
    await shot('import-projects')
    await dialog.getByRole('button', { name: tr('Review all 1', '查看全部 1 个') }).click()
    await dialog.getByText(tr('Other folders', '其他文件夹')).click()
    await dialog.getByText('old-proj').first().waitFor()
    await shot('import-projects-review')
    await esc()

    step('feedback')
    await page.evaluate(() => window.sophonDialogs.open({ kind: 'report' }))
    await dialog.getByPlaceholder(tr('Title, in a line', '标题，一句话')).waitFor()
    await shot('feedback-bug')
    await dialog.getByRole('radio', { name: tr('Feature', '功能建议') }).click()
    await shot('feedback-feature')
    await dialog.getByRole('radio', { name: tr('Question', '提问') }).click()
    await shot('feedback-question')
    await esc()

    step('links, update')
    await page.evaluate(() => window.sophonDialogs.open({ kind: 'openLink', url: 'https://example.com' }))
    await dialog.getByText(tr('Where should links open?', '链接在哪里打开？')).waitFor()
    await shot('open-link')
    await esc()
    await page.evaluate(() => window.sophonDialogs.open({ kind: 'update' }))
    await dialog.getByRole('button', { name: tr('Later', '稍后') }).waitFor()
    await shot('update')
    await esc()

    step('labels')
    const box = page.getByRole('textbox').last()
    await page.keyboard.press('Meta+n')
    await page.waitForTimeout(500)
    const ws = (await t.request('fetch_workspaces_request', { page: { limit: 50 } }).catch(() => ({ entries: [] }))).entries ?? []
    const wid = ws[0]?.id ?? ws[0]?.workspace?.id
    if (wid) {
      await page.evaluate((w) => window.sophonDialogs.open({ kind: 'labels', workspaceId: w }), wid)
      await dialog.getByPlaceholder(tr('Label name', '标签名称')).waitFor()
      await shot('labels')
      await esc()
    }
    void box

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
