// Settings, in English and in Chinese: every section, a provider's details,
// the add-provider steps, the fonts, restart, pairing, new-space and unpair
// dialogs, screenshotted (`e2e/shots/parity-pages-<lang>-*.png`). It checks
// the words each section shows are there, the language picker switches the
// page, and the settings take.
//   pnpm run build && node e2e/parity-pages.mjs [en|zh]
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

// The page's own Chinese, from the tables it reads.
const tables = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'core', 'src', 'i18n', 'zh')
const ZH = Object.assign({}, ...readdirSync(tables).map((f) => JSON.parse(readFileSync(join(tables, f), 'utf8'))))

async function run(lang) {
  const t = await launch({ width: 1200, height: 900, env: { ARIES_LANG: lang } })
  const { page } = t
  const zh = lang === 'zh'
  const tr = (en) => (zh ? (ZH[en] ?? en) : en)
  let n = 0
  const shot = (name) => t.shot(`parity-pages-${lang}-${String(n++).padStart(2, '0')}-${name}`)
  const main = page.locator('main')
  const scroller = main.locator('.overflow-y-auto').last()
  const toBottom = () => scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  const see = (text) => main.getByText(text, { exact: true }).first().waitFor({ timeout: 10_000 })
  const tab = async (en) => {
    await main.getByRole('button', { name: tr(en), exact: true }).click()
    await page.waitForTimeout(400)
  }
  const dialog = page.getByRole('dialog')
  const closeDialog = async () => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
  }

  try {
    await page.keyboard.press('Meta+,')
    await see(tr('Notifications'))

    // General
    for (const w of [
      ['Turn finished', '轮次结束'],
      ['Approvals', '审批'],
      ['Questions and errors', '提问与错误'],
      ['Number shortcuts', '数字快捷键'],
      ['Open links', '打开链接'],
      ['Open HTML / page files', '打开 HTML / 页面文件'],
      ['Prevent sleep', '防止休眠'],
      ['Dictation key', '听写快捷键'],
    ])
      await see(tr(...w))
    await shot('general')
    await toBottom()
    await shot('general-end')
    // The ⌘1–9 switch takes.
    await main.getByRole('switch', { name: tr('Number shortcuts') }).click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('aries.settings')).numberShortcuts), false)
    await main.getByRole('switch', { name: tr('Number shortcuts') }).click()
    // Turn finished: never, unless on screen, always.
    await main.getByRole('button', { name: tr('Turn finished') }).click()
    await shot('turn-finished-menu')
    await page.getByRole('menuitem', { name: tr('Always') }).click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('aries.settings')).notifyFinished), 'always')

    // Appearance
    await tab('Appearance')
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
    await main.getByRole('button', { name: tr('Color theme') }).click()
    await shot('theme-menu')
    await page.getByRole('menuitem', { name: tr('Midnight') }).click()
    await page.waitForTimeout(300)
    const accent = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
    )
    assert.equal(accent, '#3b82f6', `the theme's accent, not ${accent}`)
    await shot('theme-midnight')
    await main.getByRole('button', { name: tr('Color theme') }).click()
    await page.getByRole('menuitem', { name: tr('Ivory & Clay') }).click()
    // The fonts.
    await main.getByRole('button', { name: tr('System font') }).click()
    await dialog.getByText(tr("Default (the system's font)")).waitFor()
    await shot('fonts')
    await closeDialog()
    // The language picker switches the page.
    const other = zh ? 'English' : '中文'
    await main.getByRole('tab', { name: other }).click()
    await main
      .getByText(zh ? 'Language' : '语言', { exact: true })
      .first()
      .waitFor()
    await shot('language-switched')
    await main.getByRole('tab', { name: zh ? '中文' : 'English' }).click()
    await main
      .getByText(zh ? '语言' : 'Language', { exact: true })
      .first()
      .waitFor()

    // Chat
    await tab('Chat')
    for (const w of [
      ['Tool calls', '工具调用'],
      ['While an agent is running', '智能体运行期间'],
      ['Subtasks display', '子智能体展示方式'],
      ['Default model', '默认模型'],
      ['Extra system prompt', '额外系统提示词'],
      ['Text generation model', '文本生成模型'],
    ])
      await see(tr(...w))
    await shot('chat')
    // The default model menu.
    await main.getByRole('button', { name: tr('Default model') }).click()
    await shot('default-model-menu')
    await page.keyboard.press('Escape')
    await toBottom()
    await shot('chat-end')

    // Providers
    await tab('Providers')
    await see(tr('Coding agents'))
    await main.getByRole('button', { name: tr('Add provider') }).waitFor()
    await page.waitForTimeout(1500)
    await shot('providers')
    // A provider's details.
    await main.locator('button[aria-expanded]').first().click()
    await see(tr('Account'))
    await see(tr('Model & routing'))
    await page.waitForTimeout(500)
    await shot('provider-open')
    await toBottom()
    await shot('provider-open-end')
    await main.locator('button[aria-expanded="true"]').first().click()
    // Adding a provider, step by step.
    await main.getByRole('button', { name: tr('Add provider') }).click()
    await dialog.getByText(tr('Accounts')).first().waitFor()
    await dialog.getByRole('button', { name: tr('Show more') }).click()
    await shot('add-provider-1')
    await dialog.getByRole('button', { name: tr('Next') }).click()
    await dialog.getByText(tr('Give it a name')).waitFor()
    await shot('add-provider-2-claude')
    await dialog.getByRole('button', { name: tr('Back') }).click()
    await dialog.getByText('Antigravity', { exact: true }).click()
    await dialog.getByRole('button', { name: tr('Next') }).click()
    await shot('add-provider-2-antigravity')
    await dialog.getByRole('button', { name: tr('Back') }).click()
    await dialog.getByText('Z.AI (GLM)', { exact: true }).click()
    await dialog.getByRole('button', { name: tr('Next') }).click()
    await shot('add-provider-2-zai')
    await dialog.getByRole('button', { name: tr('Back') }).click()
    await dialog.getByText(tr('Custom endpoint'), { exact: true }).click()
    await dialog.getByRole('button', { name: tr('Next') }).click()
    await shot('add-provider-2-custom')
    await closeDialog()

    // Orchestration
    await tab('Collaboration')
    await see(tr('Cross-provider collaboration'))
    if (await main.getByText(tr('Default side chat'), { exact: true }).count()) {
      throw new Error('Advanced collaboration settings should be collapsed')
    }
    await main.getByRole('button', { name: tr('Advanced'), exact: true }).click()
    await see(tr('Default side chat'))
    await see(tr('Worker timeout'))
    await shot('orchestration')

    // Worktrees
    await tab('Worktrees')
    await see(tr('Cleanup rules'))
    await see(tr('Archive after merge'))
    await see(tr('Clean archived worktrees'))
    await shot('worktrees')

    // Connections
    await tab('Connections')
    await see(tr('Service version'))
    await see(tr('Run agents on this Mac'))
    await see(tr('Unpair every device'))
    await shot('connections')
    await toBottom()
    await shot('connections-end')
    // Pair a device's: the page's other one pairs with a computer whose Claude is used here.
    await main
      .getByRole('button', { name: tr('Pair…'), exact: true })
      .first()
      .click()
    await dialog.getByText(tr('Pair a device')).first().waitFor()
    await page.waitForTimeout(800)
    await shot('pair')
    await closeDialog()
    await main.getByRole('button', { name: tr('New space…'), exact: true }).click()
    await shot('new-space')
    await closeDialog()
    await main.getByRole('button', { name: tr('Unpair all…'), exact: true }).click()
    await shot('unpair')
    await closeDialog()

    // Maintenance
    await tab('Maintenance')
    await see(tr('Managed worktrees'))
    await see(tr('Host service'))
    await see(tr('Copy diagnostics'))
    await shot('maintenance')
    await toBottom()
    await main.getByRole('button', { name: tr('Restart'), exact: true }).click()
    await shot('restart')
    await closeDialog()

    const errors = t.errors.filter((e) => !/ResizeObserver|favicon/.test(e))
    assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`)
    console.log(`parity-pages ${lang}: ok (${n} shots)`)
  } finally {
    await t.close()
  }
}

const langs = process.argv[2] ? [process.argv[2]] : ['en', 'zh']
for (const lang of langs) await run(lang)
