// Settings › Providers says which plan an Antigravity account is on, under
// its models: Antigravity offers the models of the account's plan, so a
// free one lists few, and a plan that can be raised says so and where. The
// plan and models are seeded as the service keeps them when a session
// opens (`agy` itself is not run). Screenshots to e2e/shots/provider-plan-*.png.
//   npm run build && node e2e/provider-plan.mjs
import assert from 'node:assert/strict'
import { launch } from './harness.mjs'

const kept = '.aries/providers/antigravity/default/antigravity-acp'
const upgrade = 'https://antigravity.google/g1-upgrade'
const level = (id, label) => ({ id, label })
const model = (id, label, isDefault) => ({
  id,
  label,
  isDefault,
  isSelectable: true,
  thinkingOptions: [level('low', 'Low'), level('high', 'High')],
  defaultThinkingOptionId: 'high',
})
const t = await launch({
  width: 1100,
  height: 760,
  env: process.env.ARIES_LANG ? { ARIES_LANG: process.env.ARIES_LANG } : {},
  files: {
    [`${kept}/aries-models.json`]: JSON.stringify([
      model('gemini-helium', 'Gemini Helium', true),
      model('gemini-4-hydrogen', 'Gemini Hydrogen', false),
    ]),
    [`${kept}/aries-plan.json`]: JSON.stringify({
      name: 'Antigravity Starter Quota',
      id: 'free-tier',
      upgradeUri: upgrade,
    }),
  },
})
const { page, app } = t
const zh = process.env.ARIES_LANG === 'zh'
const word = (en, cn) => (zh ? cn : en)
const main = page.locator('main')

// The link opens in the browser: caught here instead.
await app.evaluate(({ shell }) => {
  globalThis.opened = []
  shell.openExternal = async (url) => void globalThis.opened.push(url)
})

const listed = await t.request('get_providers_snapshot_request')
const entry = listed.entries.find((e) => e.provider === 'antigravity')
assert.deepEqual(entry.plan, { name: 'Antigravity Starter Quota', id: 'free-tier', upgradeUri: upgrade })

await page.keyboard.press('Meta+,')
await main
  .getByRole('navigation', { name: word('Settings', '设置') })
  .getByRole('button', { name: word('Providers', '服务商') })
  .click()
await main.getByText(word('Coding agents', '编程智能体'), { exact: true }).waitFor()
await main.locator('button[aria-expanded]', { hasText: 'Antigravity' }).first().click()
const plan = main.getByTestId('provider-plan')
await plan.waitFor()
assert.equal(
  (await plan.innerText()).replace(/\s+/g, ' ').trim(),
  word(
    'Plan: Antigravity Starter Quota · A higher plan offers more models Upgrade plan',
    '套餐：Antigravity Starter Quota · 更高的套餐有更多模型 升级套餐',
  ),
)
await main.getByText('Gemini Hydrogen').first().waitFor()
await plan.scrollIntoViewIfNeeded()
await t.shot(`provider-plan-${zh ? 'zh' : 'en'}`)

await plan.getByRole('button', { name: word('Upgrade plan', '升级套餐') }).click()
let opened = []
for (let i = 0; i < 50 && opened.length === 0; i++) {
  opened = await app.evaluate(() => globalThis.opened)
  if (opened.length === 0) await page.waitForTimeout(100)
}
assert.deepEqual(opened, [upgrade])

assert.deepEqual(t.errors, [])
await t.close()
console.log('provider-plan: ok')
