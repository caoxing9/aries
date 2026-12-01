// Settings as the NSH app has it, in English and in Chinese: every section,
// a provider's details, the add-provider steps, the fonts, restart, pairing,
// new-space and unpair dialogs; screenshots to set beside the NSH app's
// (`e2e/shots/parity-pages-<lang>-*.png`). It checks the words NSH shows are
// there, the language picker switches the page, and the settings take.
//   npm run build && node e2e/parity-pages.mjs [en|zh]
import assert from 'node:assert/strict'
import { launch } from './harness.mjs'

async function run(lang) {
  const t = await launch({ width: 1200, height: 900, env: { SOPHON_LANG: lang } })
  const { page } = t
  const zh = lang === 'zh'
  const tr = (en, cn) => (zh ? cn : en)
  let n = 0
  const shot = (name) => t.shot(`parity-pages-${lang}-${String(n++).padStart(2, '0')}-${name}`)
  const main = page.locator('main')
  const scroller = main.locator('.overflow-y-auto').last()
  const toBottom = () => scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  const see = (text) => main.getByText(text, { exact: true }).first().waitFor({ timeout: 10_000 })
  const tab = async (en, cn) => {
    await main.getByRole('button', { name: tr(en, cn), exact: true }).click()
    await page.waitForTimeout(400)
  }
  const dialog = page.getByRole('dialog')
  const closeDialog = async () => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
  }

  try {
    await page.keyboard.press('Meta+,')
    await see(tr('Sending', '发送'))

    // General
    for (const w of [
      ['Tool calls', '工具调用'],
      ['While an agent is running', 'Agent 运行时'],
      ['Turn finished', '轮次结束'],
      ['Approvals', '审批'],
      ['Questions and errors', '提问与错误'],
      ['Number shortcuts', '数字快捷键'],
      ['Open links', '打开链接'],
      ['Prevent sleep', '防止休眠'],
    ])
      await see(tr(...w))
    await shot('general')
    await toBottom()
    await shot('general-end')
    // The ⌘1–9 switch takes.
    await main.getByRole('switch', { name: tr('Number shortcuts', '数字快捷键') }).click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('sophon.settings')).numberShortcuts), false)
    await main.getByRole('switch', { name: tr('Number shortcuts', '数字快捷键') }).click()
    // Turn finished: never, only when unfocused, always.
    await main.getByRole('button', { name: tr('Turn finished', '轮次结束') }).click()
    await shot('turn-finished-menu')
    await page.getByRole('menuitem', { name: tr('Always', '总是') }).click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('sophon.settings')).notifyFinished), 'always')

    // Appearance
    await tab('Appearance', '外观')
    for (const w of [
      ['Color theme', '颜色主题'],
      ['Accent color', '强调色'],
      ['Language', '语言'],
      ['Interface font', '界面字体'],
      ['Text size', '文字大小'],
      ['Content width', '内容宽度'],
      ['Compact', '紧凑'],
    ])
      await see(tr(...w))
    await shot('appearance')
    await toBottom()
    await shot('appearance-end')
    // A colour theme takes: the page's background follows it.
    await main.getByRole('button', { name: tr('Color theme', '颜色主题') }).click()
    await shot('theme-menu')
    await page.getByRole('menuitem', { name: tr('Midnight', '午夜') }).click()
    await page.waitForTimeout(300)
    const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim())
    assert.equal(accent, '#3b82f6', `the theme's accent, not ${accent}`)
    await shot('theme-midnight')
    await main.getByRole('button', { name: tr('Color theme', '颜色主题') }).click()
    await page.getByRole('menuitem', { name: tr('Ivory & Clay', '象牙与陶土') }).click()
    // The fonts.
    await main.getByRole('button', { name: tr('System font', '系统字体') }).click()
    await dialog.getByText(tr("Default (the system's font)", '默认（系统字体）')).waitFor()
    await shot('fonts')
    await closeDialog()
    // The language picker switches the page.
    const other = zh ? 'English' : '中文'
    await main.getByRole('tab', { name: other }).click()
    await main.getByText(zh ? 'Language' : '语言', { exact: true }).first().waitFor()
    await shot('language-switched')
    await main.getByRole('tab', { name: zh ? '中文' : 'English' }).click()
    await main.getByText(zh ? '语言' : 'Language', { exact: true }).first().waitFor()

    // Agents & models
    await tab('Agents & models', 'Agent 与模型')
    await see(tr('Coding agents', '编程 Agent'))
    await see(tr('Default model', '默认模型'))
    await see(tr('Text generation model', '文本生成模型'))
    await main.getByRole('button', { name: tr('Add provider', '添加服务商') }).waitFor()
    await page.waitForTimeout(1500)
    await shot('agents')
    // A provider's details.
    await main.locator('button[aria-expanded]').first().click()
    await see(tr('Account', '账户'))
    await page.waitForTimeout(500)
    await shot('agent-open')
    await toBottom()
    await shot('agent-open-end')
    await main.locator('button[aria-expanded="true"]').first().click()
    // Adding a provider, step by step.
    await main.getByRole('button', { name: tr('Add provider', '添加服务商') }).click()
    await dialog.getByText(tr('Accounts', '账户')).first().waitFor()
    await dialog.getByRole('button', { name: tr('Show more', '显示更多') }).click()
    await shot('add-provider-1')
    await dialog.getByRole('button', { name: tr('Next', '下一步') }).click()
    await dialog.getByText(tr('Give it a name', '给它起个名字')).waitFor()
    await shot('add-provider-2-claude')
    await dialog.getByRole('button', { name: tr('Back', '返回') }).click()
    await dialog.getByText('Antigravity', { exact: true }).click()
    await dialog.getByRole('button', { name: tr('Next', '下一步') }).click()
    await shot('add-provider-2-antigravity')
    await dialog.getByRole('button', { name: tr('Back', '返回') }).click()
    await dialog.getByText('Z.AI (GLM)', { exact: true }).click()
    await dialog.getByRole('button', { name: tr('Next', '下一步') }).click()
    await shot('add-provider-2-zai')
    await dialog.getByRole('button', { name: tr('Back', '返回') }).click()
    await dialog.getByText(tr('Custom endpoint', '自定义接口'), { exact: true }).click()
    await dialog.getByRole('button', { name: tr('Next', '下一步') }).click()
    await shot('add-provider-2-custom')
    await closeDialog()
    // The default model menu.
    await main.getByRole('button', { name: tr('Default model', '默认模型') }).click()
    await shot('default-model-menu')
    await page.keyboard.press('Escape')

    // Connections
    await tab('Connections', '连接')
    await see(tr('Service version', '服务版本'))
    await see(tr('Run agents on this Mac', '在这台 Mac 上运行 Agent'))
    await see(tr('Unpair every device', '取消所有设备配对'))
    await shot('connections')
    await toBottom()
    await shot('connections-end')
    await main.getByRole('button', { name: tr('Pair…', '配对…') }).click()
    await dialog.getByText(tr('Pair a device', '配对设备')).first().waitFor()
    await page.waitForTimeout(800)
    await shot('pair')
    await closeDialog()
    await main.getByRole('button', { name: tr('New space…', '新建空间…') }).click()
    await shot('new-space')
    await closeDialog()
    await main.getByRole('button', { name: tr('Unpair all…', '全部取消配对…') }).click()
    await shot('unpair')
    await closeDialog()

    // Service
    await tab('Service', '服务')
    await see(tr('Extra system prompt', '额外系统提示词'))
    await shot('service')
    await toBottom()
    await main.getByRole('button', { name: tr('Restart', '重启'), exact: true }).click()
    await shot('restart')
    await closeDialog()

    // Maintenance
    await tab('Maintenance', '维护')
    await see(tr('Copy diagnostics', '复制诊断信息'))
    await shot('maintenance')

    const errors = t.errors.filter((e) => !/ResizeObserver|favicon/.test(e))
    assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`)
    console.log(`parity-pages ${lang}: ok (${n} shots)`)
  } finally {
    await t.close()
  }
}

const langs = process.argv[2] ? [process.argv[2]] : ['en', 'zh']
for (const lang of langs) await run(lang)
