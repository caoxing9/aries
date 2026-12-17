// A conversation the plan's usage limit stops halfway goes on by itself once
// the limit lifts, as Claude Code's does in a terminal left open: it says when
// under the error, and can be told not to; Settings › Chat turns it off.
// Claude Code itself runs, signed in to a plan (a made-up token), against a
// stand-in that answers as Anthropic does at the limit. Screenshots to
// e2e/shots/continue-after-limit-*.png.
//   npm run build && node e2e/continue-after-limit.mjs
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as send } from 'node:http'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const t = await launch({
  width: 1100,
  height: 760,
  env: { ARIES_LIMIT_WAIT_SECS: '2', ...(process.env.ARIES_LANG ? { ARIES_LANG: process.env.ARIES_LANG } : {}) },
})
const { page, app } = t
const zh = process.env.ARIES_LANG === 'zh'
const word = (en, cn) => (zh ? cn : en)
const shot = (name) => t.shot(`continue-after-limit-${name}`)

// Before the mock: so many requests let through, then the limit, until it lifts.
const config = join(t.serviceHome, 'config.json')
const mock = new URL(JSON.parse(readFileSync(config, 'utf8')).providers.claude.env.ANTHROPIC_BASE_URL)
const limit = { after: Infinity, lifts: 0, refused: 0 }
const gate = createServer((req, res) => {
  const body = []
  req.on('data', (c) => body.push(c))
  req.on('end', () => {
    const turn = req.url.startsWith('/v1/messages') && JSON.parse(Buffer.concat(body)).tools?.length > 0
    if (turn && limit.after-- <= 0 && Date.now() / 1000 < limit.lifts) {
      limit.refused += 1
      const at = String(limit.lifts)
      res.writeHead(429, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-reset': at,
        'anthropic-ratelimit-unified-representative-claim': 'five_hour',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'anthropic-ratelimit-unified-5h-reset': at,
        'anthropic-ratelimit-unified-5h-utilization': '1.0',
        'anthropic-ratelimit-unified-overage-status': 'rejected',
        'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
      })
      return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Limited.' } }))
    }
    const on = send(
      { host: mock.hostname, port: mock.port, method: req.method, path: req.url, headers: req.headers },
      (r) => {
        res.writeHead(r.statusCode, r.headers)
        r.pipe(res)
      },
    )
    on.end(Buffer.concat(body))
  })
})
await new Promise((ready) => gate.listen(0, '127.0.0.1', ready))

try {
  writeFileSync(
    config,
    JSON.stringify({
      providers: {
        claude: {
          env: {
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${gate.address().port}`,
            CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-mock',
          },
        },
      },
    }),
  )
  const agentOf = async (agentId) => (await t.request('fetch_agent_request', { agentId })).agent
  const until = async (what, test) => {
    for (let i = 0; i < 240; i++) {
      const got = await test()
      if (got) return got
      await page.waitForTimeout(250)
    }
    throw new Error(`Timed out: ${what}`)
  }

  // It runs a command, and the limit refuses what comes after.
  Object.assign(limit, { after: 1, lifts: Math.floor(Date.now() / 1000) + 25 })
  const made = await t.request('workspace.create.request', {
    source: { kind: 'directory', path: t.project },
    agent: { config: { provider: 'claude', modeId: 'bypassPermissions' }, initialPrompt: 'What is in this folder?' },
  })
  const id = made.agent.id
  await page.getByText('What is in this folder?').first().click()
  const wait = page.getByTestId('continues-at')
  await wait.waitFor({ timeout: 60_000 })
  const stopped = await agentOf(id)
  assert.equal(stopped.status, 'error')
  const away = Date.parse(stopped.continueAt) / 1000 - limit.lifts
  assert.equal(away, 15, 'a little past when the limit lifts')
  await page.getByText(/hit your 5-hour limit/).waitFor()
  // Its row in the sidebar too: a clock, saying when, held over; not the mark of a failure.
  const row = page.locator('aside [data-testid$="-row"]').filter({ hasText: 'What is in this folder?' }).first()
  const clock = row.locator('[role="img"][data-status="waiting"]')
  await clock.waitFor({ state: 'attached', timeout: 10_000 })
  assert.equal(await row.getAttribute('data-status'), 'waiting')
  assert.match(await clock.getAttribute('title'), word(/^Continues by itself at \d/, /^\d.* 自动继续$/))
  // The pointer away from the row, whose buttons take the mark's place under it.
  await page.mouse.move(700, 500)
  await shot('waits')
  console.log('  ok  stopped halfway by the limit, it says when it goes on, in its sidebar row too')

  // Nothing pressed.
  await page
    .getByText(word('Usage limit lifted · continued by itself', '用量限制已解除 · 已自动继续'))
    .waitFor({ timeout: 90_000 })
  await until('the turn ends well', async () => (await agentOf(id)).status === 'idle')
  await page.getByText('The folder holds').first().waitFor({ timeout: 30_000 })
  assert.equal(await wait.count(), 0)
  assert.equal((await agentOf(id)).continueAt, undefined)
  assert.notEqual(await row.getAttribute('data-status'), 'waiting')
  await shot('went-on')
  console.log('  ok  the limit lifted, it went on by itself and finished')

  // An hour away, and told not to. Meanwhile on another page: a notification
  // says when it goes on, History and its tab show it waiting, and Needs you
  // does not count it a failure.
  Object.assign(limit, { after: 0, lifts: Math.floor(Date.now() / 1000) + 3600 })
  const footer = page.getByTestId('sidebar-footer')
  await footer.getByRole('button', { name: word('History', '历史'), exact: true }).click()
  const notes = () => app.evaluate(() => globalThis.ariesE2E.notifications)
  const seen = (await notes()).length
  await t.request('send_agent_message_request', { agentId: id, text: 'And the license?', messageId: 'm2' })
  const note = await until('its notification', async () =>
    (await notes()).slice(seen).find((n) => n.agentId === id && n.body.startsWith(word('Usage limit', '用量限制'))),
  )
  assert.match(note.body, word(/^Usage limit · .+\nContinues by itself at \d/, /^用量限制 · .+\n.*\d 自动继续$/))
  assert.equal((await notes()).slice(seen).filter((n) => /Stopped with an error|执行失败/.test(n.body)).length, 0)
  const entry = page
    .getByRole('option')
    .filter({ hasText: 'And the license?' })
    .or(page.getByRole('option').filter({ hasText: 'What is in this folder?' }))
  await entry.first().locator('[data-status="waiting"]').waitFor({ timeout: 10_000 })
  assert.equal(
    (await footer.getByRole('button', { name: word('Needs you', '待你处理'), exact: true }).innerText()).trim(),
    '',
  )
  await shot('history')
  await page.keyboard.press('Meta+k')
  const found = page.getByRole('dialog')
  await found.locator('[data-status="waiting"]').first().waitFor({ timeout: 10_000 })
  await shot('search')
  await page.keyboard.press('Escape')
  await page.getByText('What is in this folder?').first().click()
  await wait.waitFor({ timeout: 60_000 })
  const tab = page.getByRole('tab').filter({ hasText: 'What is in this folder?' })
  if (await tab.count()) await tab.first().locator('[data-status="waiting"]').waitFor({ timeout: 10_000 })
  console.log(
    `  ok  away, told it waits, not that it failed; History, Search${(await tab.count()) ? ', its tab' : ''} and Needs you agree`,
  )
  await wait.getByRole('button', { name: word("Don't continue", '取消') }).click()
  await wait.waitFor({ state: 'detached', timeout: 10_000 })
  const left = await agentOf(id)
  assert.deepEqual([left.status, left.continueAt], ['error', undefined])
  await until('its row no longer waits', async () => (await row.getAttribute('data-status')) !== 'waiting')
  await page.getByRole('button', { name: word('Retry', '重试'), exact: true }).waitFor()
  console.log('  ok  told not to, it stays stopped, with its button')

  // Turned off for all.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu', 'settings.open'))
  await page
    .getByRole('button', { name: word('Chat', '对话'), exact: true })
    .first()
    .click()
  const on = page.getByRole('switch', { name: word('Continue after a usage limit', '用量限制解除后自动继续') })
  await on.scrollIntoViewIfNeeded()
  assert.equal(await on.getAttribute('aria-checked'), 'true', 'on unless turned off')
  await shot('setting')
  await on.click()
  await until('the setting is kept', () => JSON.parse(readFileSync(config, 'utf8')).continueAfterLimit === false)
  const before = limit.refused
  await t.request('send_agent_message_request', { agentId: id, text: 'Once more?', messageId: 'm3' })
  await until('the limit refuses it', async () => limit.refused > before && (await agentOf(id)).status === 'error')
  assert.equal((await agentOf(id)).continueAt, undefined)
  console.log('  ok  turned off in Settings, the next limit is not waited for')
  console.log('continue-after-limit: ok')
} catch (error) {
  await shot('failed').catch(() => {})
  throw error
} finally {
  await t.close()
  gate.close()
}
