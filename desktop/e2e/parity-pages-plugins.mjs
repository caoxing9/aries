// The Integrations, Plugins, Usage and History pages and their dialogs, in
// English and in Chinese, screenshotted
// (`e2e/shots/parity-plugins-<lang>-*.png`).
// Session logs of Claude Code and Codex are written into the throwaway
// home first, so Usage has days and models to show; a space is made for
// its monthly limit.
//   pnpm run build && node e2e/parity-pages-plugins.mjs
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** A few days of Claude Code's and Codex's session lines. */
function sessionLogs() {
  const now = Date.now()
  const claude = []
  const models = ['claude-opus-5-5', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5']
  for (let d = 0; d < 9; d++)
    for (let k = 0; k < 4; k++)
      claude.push(
        JSON.stringify({
          type: 'assistant',
          requestId: `req_${d}_${k}`,
          sessionId: 'b5376a2f-fb68-4d23-aaaa-000000000001',
          timestamp: new Date(now - d * 86_400_000 - k * 3_600_000).toISOString(),
          message: {
            model: models[(d + k) % 3],
            id: `msg_${d}_${k}`,
            usage: {
              input_tokens: 1200 + d * 50,
              output_tokens: 3000 + k * 400,
              cache_read_input_tokens: 90000 + d * 1000,
              cache_creation_input_tokens: 4000,
            },
          },
        }),
      )
  const codex = [
    JSON.stringify({
      type: 'turn_context',
      timestamp: new Date(now - 7_200_000).toISOString(),
      payload: { model: 'gpt-5-codex' },
    }),
  ]
  let total = 0
  for (let k = 0; k < 6; k++) {
    total += 21500 + k * 100
    codex.push(
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date(now - 7_000_000 + k * 60_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: total },
            last_token_usage: { input_tokens: 20000, cached_input_tokens: 15000, output_tokens: 1500 + k * 100 },
          },
        },
      }),
    )
  }
  return {
    '.claude/projects/-tmp-demo/b5376a2f-fb68-4d23-aaaa-000000000001.jsonl': `${claude.join('\n')}\n`,
    '.codex/sessions/2026/12/01/rollout-demo.jsonl': `${codex.join('\n')}\n`,
  }
}

async function run(lang) {
  const t = await launch({ env: { ARIES_LANG: lang }, files: sessionLogs() })
  const { page, app } = t
  const main = page.locator('main')
  const shot = (name) => t.shot(`parity-plugins-${lang}-${name}`)
  const zh = lang === 'zh'
  const tr = (en, cn) => (zh ? cn : en)
  /** Runs one of the app's commands, as the menu bar does. */
  const command = (id) =>
    app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send('menu', id), id)
  const step = (name) => console.log(`parity-plugins ${lang}: ${name}`)
  let space = null
  try {
    // An integration of the test's own, with every kind of setting.
    const acme = join(t.home, 'acme')
    mkdirSync(join(acme, '.aries-plugin'), { recursive: true })
    writeFileSync(
      join(acme, '.aries-plugin', 'integration.json'),
      JSON.stringify({
        id: 'acme',
        name: 'Acme Tracker',
        description: 'Issues from the Acme tracker, and replies to them.',
        version: '1.2.0',
        interface: { brandColor: '#3b74d9' },
        params: [
          { name: 'token', label: 'API token', secret: true },
          { name: 'team', label: 'Team', hint: 'Whose issues it watches' },
          { name: 'mentions', label: 'Only mentions', type: 'switch', value: false },
          {
            name: 'labels',
            label: 'Labels',
            type: 'multi',
            optional: true,
            options: [{ value: 'bug' }, { value: 'docs' }, { value: 'feature' }],
          },
        ],
        triggers: [{ id: 'issue', label: 'New issue', probe: 'true', everyMs: 300000 }],
      }),
    )

    step('integrations')
    await command('page.integrations')
    await main.getByText(tr('Add an integration', '添加集成')).waitFor({ timeout: 30_000 })
    await shot('01-integrations-empty')
    const field = main.getByPlaceholder(
      tr('Settings someone sent you, a git address, or a folder', '别人发来的配置、Git 地址，或文件夹'),
    )
    for (const [source, name] of [
      [acme, 'Acme Tracker'],
      [join(repo, 'plugins', 'github'), 'GitHub'],
      [join(repo, 'plugins', 'feishu'), '飞书'],
    ]) {
      await field.fill(source)
      await field.press('Enter')
      await main.getByText(name, { exact: true }).first().waitFor({ timeout: 60_000 })
    }
    await main.getByText('飞书', { exact: true }).first().waitFor({ timeout: 60_000 })
    await page.waitForTimeout(500)
    await shot('02-integrations')
    await main.getByText('GitHub', { exact: true }).first().scrollIntoViewIfNeeded()
    await shot('03-integrations-2')
    await main.getByText(tr('Add an integration', '添加集成')).scrollIntoViewIfNeeded()
    await shot('04-integrations-3')

    step('choices')
    await main.getByText('Acme Tracker', { exact: true }).scrollIntoViewIfNeeded()
    await main
      .getByRole('button', { name: tr('Choose…', '选择…') })
      .first()
      .click()
    await page.getByRole('dialog').waitFor()
    await page.getByRole('dialog').getByText('docs', { exact: true }).click()
    await page.waitForTimeout(200)
    await shot('05-modal-choices')
    await page
      .getByRole('dialog')
      .getByRole('button', { name: tr('Done', '完成') })
      .click()
    await main
      .getByRole('button', { name: tr('Remove', '移除'), exact: true })
      .first()
      .waitFor()

    step('hand on')
    await main
      .getByRole('button', { name: tr('Save as a file to share', '存为文件用于分享') })
      .first()
      .click()
    await page.getByRole('dialog').waitFor()
    await page.waitForTimeout(300)
    await shot('06-modal-handon')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })

    step('remove')
    await main
      .getByRole('button', { name: tr('Remove integration', '删除集成') })
      .first()
      .click()
    await page.getByRole('dialog').waitFor()
    await page.waitForTimeout(300)
    await shot('07-modal-remove')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })

    step('plugins')
    await command('page.plugins')
    await main.getByText(tr('Add a plugin', '添加插件')).waitFor()
    await shot('08-plugins-empty')
    const pluginField = main.getByPlaceholder(tr('A git address, or a folder', 'Git 地址，或文件夹'))
    await pluginField.fill(join(repo, 'plugins', 'github-pr-watch'))
    await pluginField.press('Enter')
    await main.getByText('GitHub PR 值守', { exact: true }).waitFor({ timeout: 60_000 })
    await page.waitForTimeout(500)
    await shot('09-plugins')
    await main
      .getByRole('button', { name: tr('Save as a file to share', '存为文件用于分享') })
      .first()
      .click()
    await page.getByRole('dialog').waitFor()
    await page.waitForTimeout(300)
    await shot('10-modal-plugin-handon')
    await page.keyboard.press('Escape')

    step('take in')
    const packed = await t.request('plugin/pack', { pluginId: 'acme', settings: 'none' })
    const file = join(t.home, packed.fileName)
    writeFileSync(file, Buffer.from(packed.archive, 'base64'))
    await main.locator('input[type=file]').setInputFiles(file)
    await page.getByRole('dialog').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(300)
    await shot('11-modal-take-in')
    await page.keyboard.press('Escape')

    step('usage')
    await command('page.usage')
    await main.getByText(tr("This computer's sessions", '本机会话')).waitFor()
    await main.getByText('claude-opus-5-5').first().waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)
    await shot('12-usage')
    await main.getByRole('radio', { name: tr('Today', '今天') }).click()
    await page.waitForTimeout(300)
    await shot('13-usage-today')
    await main.getByRole('radio', { name: tr('30 days', '30 天') }).click()
    await main.getByText(tr('Plan limits', '套餐额度')).scrollIntoViewIfNeeded()
    await page.waitForTimeout(300)
    await shot('14-usage-month')

    step('history')
    await command('page.history')
    await main
      .getByPlaceholder(tr('Search agents, workspaces, branches and projects', '搜索对话、分支和项目'))
      .waitFor()
    await page.waitForTimeout(500)
    await shot('15-history')

    step('space cap')
    const made = await page.evaluate(() => window.aries.hosts.createSpace('Team'))
    if (!made.ok) throw new Error(`space: ${made.error}`)
    const state = await page.evaluate(() => window.aries.hosts.state())
    space = state.spaces.find((s) => s.kind === 'space')?.home ?? null
    // Settings › Connections (Pair a device opens it, with its pairing dialog, put away), the space's row.
    await command('hosts.pair')
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await main.getByText('Team', { exact: true }).first().waitFor({ timeout: 30_000 })
    await main
      .getByRole('button', { name: tr('Monthly limit', '每月限额') })
      .first()
      .click()
    await page.getByRole('dialog').waitFor()
    await page.getByRole('dialog').getByRole('textbox').fill('50')
    await page.waitForTimeout(200)
    await shot('16-modal-space-cap')
    await page
      .getByRole('dialog')
      .getByRole('button', { name: tr('Save', '保存') })
      .click()
    await main
      .getByText(/\$0\.00 of \$50 this month|本月 \$0\.00 \/ \$50/)
      .first()
      .waitFor({ timeout: 30_000 })
    await shot('17-hosts-space-capped')
    const errors = t.errors.filter((e) => !/favicon|ERR_|Failed to load resource/.test(e))
    if (errors.length) throw new Error(`page errors: ${errors.join('\n')}`)
    step('ok')
  } finally {
    await t.close()
    // The space's own service, which the harness does not know of.
    if (space) {
      try {
        execFileSync(join(repo, 'target', 'debug', 'aries-service'), ['daemon', 'stop', '--home', space], {
          stdio: 'ignore',
          env: { ...process.env, HOME: t.home },
        })
      } catch {}
    }
  }
}

for (const lang of ['en', 'zh']) await run(lang)
