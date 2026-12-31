import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './harness.mjs'
import { settle, startConversation } from './timeline-seed.mjs'

const zh = process.env.ARIES_LANG === 'zh'
const tr = (en, cn) => (zh ? cn : en)
const bin = mkdtempSync(join(tmpdir(), 'aries-e2e-usage-'))
const standIn = (name, body) => {
  writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`)
  chmodSync(join(bin, name), 0o755)
}
standIn(
  'codex',
  `if (process.argv[2] !== 'app-server') { console.log('codex-cli 0.0.0'); process.exit(0) }
const now = Math.floor(Date.now() / 1000)
const [session, week] = process.env.E2E_ACCOUNT === 'chatgpt' ? [65, 10] : [20, 42]
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') say({ id: m.id, result: {} })
  else if (m.method === 'account/rateLimits/read')
    say({ id: m.id, result: { rateLimits: { planType: 'plus', primary: { usedPercent: session, resetsAt: now + 7200 }, secondary: { usedPercent: week, resetsAt: now + 3 * 86400 } } } })
  else if (m.id !== undefined) say({ id: m.id, error: { message: 'not in the stand-in' } })
})
`,
)
standIn(
  'grok',
  `const asked = process.argv[2]
if (asked === '--version') { console.log('grok 1.0.100 (e2e) [stable]'); process.exit(0) }
if (asked === 'usage') {
  const resetsAt = new Date(Date.now() + 4 * 86400 * 1000).toISOString()
  console.log(JSON.stringify({ planName: 'SuperGrok', limits: [{ period: 'weekly', usedPercent: 30, resetsAt }] }))
  process.exit(0)
}
process.exit(1)
`,
)

const chatgptHome = join(bin, 'codex-chatgpt')
mkdirSync(chatgptHome)
const path = `${bin}:${process.env.PATH}`
const profile = `export PATH="${bin}:$PATH"\n`
const t = await launch({
  width: 1280,
  height: 820,
  env: { PATH: path, ...(process.env.ARIES_LANG ? { ARIES_LANG: process.env.ARIES_LANG } : {}) },
  files: { '.zshrc': profile, '.bash_profile': profile },
  providers: {
    chatgpt: { extends: 'codex', label: 'Codex (ChatGPT)', env: { CODEX_HOME: chatgptHome, E2E_ACCOUNT: 'chatgpt' } },
  },
})
const { page } = t
const lang = zh ? 'zh' : 'en'
const step = async (name, fn) => {
  process.stdout.write(`[${lang}] ${name}… `)
  await fn()
  console.log('ok')
}
const text = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ')

try {
  const usage = page.getByTestId('usage-summary')
  const details = page.getByTestId('usage-details')

  await step('every Codex account is shown with its own windows', async () => {
    await t.request('project.add.request', { cwd: t.project })
    const chat = await startConversation(t.request, t.project, 'Read the readme', 'bypassPermissions')
    await settle(t.request, chat.agentId)
    await page.getByTestId('sidebar').getByText('Read the readme', { exact: true }).first().click()
    await page.getByTestId('timeline').waitFor()
    await usage.hover()
    await details.waitFor()
    assert.equal(await usage.getByText(/\d+%/).count(), 0, 'nothing is read before it is asked for')
    await t.shot(`usage-accounts-${lang}-0-unread`)
    await details.getByText(tr('Refresh', '刷新'), { exact: true }).click()
    await usage.getByText(/\d+%/).first().waitFor({ timeout: 60_000 })
    await details.getByText(tr(/^Updated \d\d:\d\d$/, /^更新于 \d\d:\d\d$/)).waitFor()
    const codex = details.getByTestId('usage-family').filter({ hasText: 'Codex' })
    await codex.getByText('ChatGPT', { exact: true }).waitFor({ timeout: 30_000 })
    const accounts = codex.getByTestId('usage-account')
    assert.equal(await accounts.count(), 2)
    const first = await text(accounts.nth(0))
    const second = await text(accounts.nth(1))
    assert.match(first, new RegExp(`${tr('Default', '默认')} 5h 80%.*7d 58%`))
    assert.match(second, /ChatGPT 5h 35%.*7d 90%/)
    assert.ok(!(await text(details)).includes('(ChatGPT)'), 'the account is named without its brackets')
    await t.shot(`usage-accounts-${lang}-1-all`)
  })

  await step('folded among other providers, each account still says what is left', async () => {
    await page.mouse.move(0, 400)
    await details.waitFor({ state: 'detached' })
    await t.request(
      'workspace.create.request',
      {
        idempotencyKey: crypto.randomUUID(),
        source: { kind: 'directory', path: t.project },
        agent: {
          config: { provider: 'grok', cwd: t.project },
          labels: {},
          initialPrompt: 'Ask Grok',
          clientMessageId: crypto.randomUUID(),
        },
      },
      120_000,
    )
    await page.getByTestId('sidebar').getByText('Ask Grok', { exact: true }).first().click()
    await page.getByTestId('timeline').waitFor()
    await usage.hover()
    await details.getByText(tr('Other providers', '其他提供商')).waitFor({ timeout: 30_000 })
    const other = details.getByTestId('usage-other').filter({ hasText: 'Codex' })
    const folded = await text(other)
    assert.match(folded, new RegExp(`${tr('Default', '默认')}.*80%.*58%.*ChatGPT.*35%.*90%`))
    await t.shot(`usage-accounts-${lang}-2-other`)
    await other.click()
    const opened = details.getByTestId('usage-family').filter({ hasText: 'Codex' })
    assert.equal(await opened.getByTestId('usage-account').count(), 2)
    await t.shot(`usage-accounts-${lang}-3-other-open`)
  })
  await step('the page keeps the last reading, and settings offer an interval', async () => {
    await page.mouse.move(0, 400)
    await details.waitFor({ state: 'detached' })
    await page
      .getByTestId('sidebar')
      .getByRole('button', { name: tr('Usage', '用量'), exact: true })
      .click()
    const main = page.locator('main')
    await main.getByText(tr(/^Updated \d\d:\d\d$/, /^更新于 \d\d:\d\d$/)).waitFor()
    await t.shot(`usage-accounts-${lang}-4-page`)
    await t.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send('menu', 'settings.open'),
    )
    await page
      .getByRole('button', { name: tr('Appearance', '外观'), exact: true })
      .first()
      .click()
    const every = page.getByRole('tablist', { name: tr('Refresh usage', '刷新用量') })
    await every.scrollIntoViewIfNeeded()
    const chosen = every.getByRole('tab', { selected: true })
    assert.equal(await text(chosen), tr('Manually', '手动'))
    await t.shot(`usage-accounts-${lang}-5-settings`)
    await every.getByRole('tab', { name: tr('Every 10 min', '10 分钟') }).click()
    assert.equal(await text(chosen), tr('Every 10 min', '10 分钟'))
  })
} finally {
  await t.close()
  rmSync(bin, { recursive: true, force: true })
}
