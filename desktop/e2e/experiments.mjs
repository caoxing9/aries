// Open the standalone page in a throwaway profile and change a setting
// from a second client while the page is visible. No model requests.
import assert from 'node:assert/strict'
import { launch } from './harness.mjs'

const zh = process.env.ARIES_LANG === 'zh'
const t = await launch({ width: 1100, height: 785, env: { ARIES_LANG: zh ? 'zh' : 'en' } })
const { page, request } = t
try {
  const settings = async () => (await request('experiments.get.request')).experiments
  const families = ['claude', 'codex', 'grok']
  const agents = Object.fromEntries(families.map((id) => [id, { command: ['/usr/bin/true'] }]))
  await request('set_daemon_config_request', { config: { providers: agents } })
  await page.keyboard.press('Meta+b')
  await page.keyboard.press('Meta+,')
  const nav = page.getByRole('navigation', { name: zh ? '设置' : 'Settings' })
  const experiments = nav.getByRole('button', { name: zh ? '实验性功能' : 'Experimental features' })
  await experiments.click()
  const title = zh ? '输入预测' : 'Input Predictions'
  await page.getByText(title, { exact: true }).waitFor()
  const codex = page.getByRole('switch', { name: zh ? 'Codex 的输入预测' : 'Input predictions for Codex' })
  await codex.waitFor()
  assert.equal(await codex.isChecked(), false)
  assert.equal(await page.getByRole('switch', { name: /Claude Code/ }).isChecked(), true)
  const compaction = page.getByRole('tablist', { name: /Grok Build/ })
  await compaction.getByRole('tab', { name: zh ? '跟随服务商' : 'Follow provider', selected: true }).waitFor()
  await t.shot('experiments')
  await codex.click()
  await page.getByRole('switch', { name: /Codex/, checked: true }).waitFor()
  assert.equal((await settings()).promptSuggestions.codex, true)
  await request('experiments.set.request', { experiment: 'promptSuggestions', family: 'codex', value: false })
  await page.getByRole('switch', { name: /Codex/, checked: false }).waitFor()
  await compaction.getByRole('tab', { name: zh ? '关' : 'Off' }).click()
  await compaction.getByRole('tab', { name: zh ? '关' : 'Off', selected: true }).waitFor()
  assert.equal((await settings()).backgroundCompaction.grok, false)
  assert.equal((await settings()).promptSuggestions.codex, false)
  const search = page.getByPlaceholder(zh ? '搜索设置…' : 'Search settings…')
  for (const query of [title, zh ? '下一步推荐' : 'Next message suggestions']) {
    await search.fill(query)
    await page.getByRole('list').getByText(title, { exact: true }).waitFor()
    await search.press('Enter')
    await page.locator('#setting-prompt-suggestions').waitFor()
  }
  await search.fill(zh ? '后台压缩' : 'background compaction')
  await search.press('Enter')
  await page.locator('#setting-background-compaction').waitFor()
  await search.fill(zh ? '习惯感知建议' : 'Habit Suggestions')
  await search.press('Enter')
  await page.locator('#setting-habit-suggestions').waitFor()
  const habitsSwitch = page.getByRole('switch', { name: zh ? '启用习惯感知建议' : 'Enable habit suggestions' })
  assert.equal(await habitsSwitch.isChecked(), false)
  await request('experiments.set.request', { experiment: 'habitSuggestions', field: 'enabled', value: true })
  await page
    .getByRole('switch', { name: zh ? '启用习惯感知建议' : 'Enable habit suggestions', checked: true })
    .waitFor()
  await request('experiments.set.request', { experiment: 'habitSuggestions', field: 'enabled', value: false })
  await page
    .getByRole('switch', { name: zh ? '启用习惯感知建议' : 'Enable habit suggestions', checked: false })
    .waitFor()
  // Habit suggestions come with any of these that is on (Antigravity's where its CLI is installed).
  const disabled = Object.fromEntries([...families, 'antigravity', 'gemini'].map((id) => [id, { enabled: false }]))
  await request('set_daemon_config_request', { config: { providers: disabled } })
  await page
    .getByText(zh ? '这台主机上暂时没有可用的实验性功能。' : 'No experiments are available on this host yet.')
    .waitFor()
  assert.ok(await experiments.isVisible())
  assert.equal(await codex.count(), 0)
  assert.deepEqual(t.errors, [])
} finally {
  await t.close()
}
