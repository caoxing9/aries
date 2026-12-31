import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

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
    await main.getByRole('switch', { name: tr('Number shortcuts') }).click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('aries.settings')).numberShortcuts), false)
    await main.getByRole('switch', { name: tr('Number shortcuts') }).click()
    await main.getByRole('button', { name: tr('Turn finished') }).click()
    await shot('turn-finished-menu')
    await page.getByRole('menuitem', { name: tr('Always') }).click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('aries.settings')).notifyFinished), 'always')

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
    const customize = main.getByRole('button', { name: tr('Customize…'), exact: true })
    const compact = main.getByRole('switch', { name: tr('Compact'), exact: true })
    const metrics = (locator) =>
      locator.evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.fontSize, style.lineHeight, style.fontWeight]
      })
    const icon = await customize.locator('svg').elementHandle()
    assert.deepEqual(await metrics(customize), ['13px', '18px', '500'])
    assert.equal((await icon.boundingBox()).width, 14)
    await compact.click()
    await page.waitForFunction((el) => Math.abs(el.getBoundingClientRect().width - 14 * 0.82) < 0.1, icon)
    assert.deepEqual(await metrics(customize), ['13px', '18px', '500'])
    await compact.click()
    await page.waitForFunction((el) => el.getBoundingClientRect().width === 14, icon)
    await customize.click()
    const preview = page.getByTestId('customize-preview')
    await preview.getByText(zh ? '用时 14s' : 'Took 14s', { exact: true }).waitFor({ timeout: 5000 })
    const prose = preview.locator('p').first()
    const code = preview.locator('pre').first()
    assert.deepEqual(await metrics(prose), ['15px', '24px', '400'])
    assert.equal(await prose.evaluate((p) => getComputedStyle(p).textAutospace), 'normal')
    assert.equal(await code.evaluate((pre) => getComputedStyle(pre).textAutospace), 'no-autospace')
    await closeDialog()
    await toBottom()
    await shot('appearance-end')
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
    await main.getByRole('button', { name: tr('System font') }).click()
    await dialog.getByText(tr("Default (the system's font)")).waitFor()
    await shot('fonts')
    await closeDialog()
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

    await tab('Chat')
    await see(tr('Position for replies without a fold button. Fold buttons always stay above the work.'))
    for (const w of [
      ['Tool calls', '工具调用'],
      ['While an agent is running', '智能体运行期间'],
      ['Default model', '默认模型'],
      ['Extra system prompt', '额外系统提示词'],
      ['Text generation model', '文本生成模型'],
    ])
      await see(tr(...w))
    await shot('chat')
    await main.getByRole('button', { name: tr('Default model') }).click()
    await shot('default-model-menu')
    await page.keyboard.press('Escape')
    await toBottom()
    await shot('chat-end')

    await tab('Providers')
    await see(tr('Coding agents'))
    await main.getByRole('button', { name: tr('Add provider') }).waitFor()
    await page.waitForTimeout(1500)
    await shot('providers')
    await main.locator('button[aria-expanded]').first().click()
    await see(tr('Account'))
    await see(tr('Model & routing'))
    await page.waitForTimeout(500)
    await shot('provider-open')
    await toBottom()
    await shot('provider-open-end')
    await main.locator('button[aria-expanded="true"]').first().click()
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

    await tab('Multi-agent')
    await see(tr('Cross-provider collaboration'))
    await see(tr('Subtasks display'))
    await see(tr('Show completed sub-agents'))
    await see(tr('Sidebar max visible'))
    await see(tr('Sub-agent order'))
    await see(tr('Sub-agent naming'))
    if (await main.getByText(tr('Worker timeout'), { exact: true }).count()) {
      throw new Error('Advanced collaboration settings should be collapsed')
    }
    await main.getByRole('button', { name: tr('Advanced'), exact: true }).click()
    await see(tr('Worker timeout'))
    const peerLimit = main.getByRole('spinbutton', { name: tr('Cross-conversation message limit') })
    const savedLimit = async () => (await t.request('get_daemon_config_request')).config.orchestration?.peerMessageLimit
    assert.equal(await peerLimit.inputValue(), '4')
    await peerLimit.scrollIntoViewIfNeeded()
    await shot('orchestration')
    await peerLimit.fill('12')
    await peerLimit.press('Enter')
    assert.equal(await savedLimit(), 12)
    await peerLimit.fill('-1')
    await peerLimit.press('Tab')
    assert.equal(await peerLimit.inputValue(), '12')
    await peerLimit.fill('0')
    await peerLimit.press('Tab')
    assert.equal(await savedLimit(), 0)
    await main
      .locator('#setting-peer-message-limit')
      .getByRole('button', { name: tr('Reset to default') })
      .click()
    assert.equal(await peerLimit.inputValue(), '4')
    assert.equal(await savedLimit(), 4)

    await tab('Worktrees')
    await see(tr('Cleanup rules'))
    await see(tr('Archive after merge'))
    await see(tr('Clean archived worktrees'))
    await shot('worktrees')

    await tab('Connections')
    await see(tr('Service version'))
    await see(tr('Run agents on this Mac'))
    await see(tr('Unpair every device'))
    await shot('connections')
    await toBottom()
    await shot('connections-end')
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
