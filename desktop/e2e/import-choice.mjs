// Sessions brought in from Claude Code (Import › Sessions) go on with what
// they ran on: one whose record names its model and effort keeps them; one
// that never answered starts on Settings › New conversations (its default
// model and reasoning); both on the default permission. Screenshots to
// e2e/shots/import-choice-*.png.
//   npm run build && node e2e/import-choice.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

// Claude Code's model list, as its catalog cache keeps it (`models.rs`).
const catalog = {
  fetchedAt: Date.now(),
  catalog: {
    config: {
      models: [
        {
          id: 'claude-opus-5-5',
          name: 'Opus 5.5',
          thinking: {
            effort_options: [
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'Extra high' },
            ],
          },
        },
        {
          id: 'claude-sonnet-5-5',
          name: 'Sonnet 5.5',
          thinking: {
            effort_options: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
          },
        },
      ],
    },
  },
}

const t = await launch({
  width: 1100,
  height: 760,
  files: { '.claude/cache/model-catalog/e2e-cc.json': JSON.stringify(catalog) },
})
const { page, app } = t
const shot = (name) => t.shot(`import-choice-${name}`)

try {
  // Settings › New conversations: Sonnet 5.5 thinking high, edits allowed.
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('aries.settings') ?? '{}')
    saved.defaultModel = { provider: 'claude', model: 'claude-sonnet-5-5', thinking: 'high' }
    saved.defaultPermission = 'edits'
    localStorage.setItem('aries.settings', JSON.stringify(saved))
  })
  await page.reload()
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })

  // Two sessions Claude Code ran in the project: one on Opus 5.5 at xhigh (after Sonnet), one never answered.
  const ran = 'a1a1a1a1-0000-4000-8000-000000000001'
  const unanswered = 'a1a1a1a1-0000-4000-8000-000000000002'
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
  const line = (sessionId, entry) => JSON.stringify({ sessionId, cwd: t.project, ...entry })
  const folder = join(t.home, '.claude', 'projects', '-e2e-proj-a')
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, `${ran}.jsonl`),
    [
      line(ran, { type: 'user', timestamp: at(30), message: { role: 'user', content: 'Tidy the README.' } }),
      line(ran, {
        type: 'assistant',
        timestamp: at(29),
        effort: 'high',
        message: { model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'On it.' }] },
      }),
      line(ran, { type: 'user', timestamp: at(28), message: { role: 'user', content: 'Now the license.' } }),
      line(ran, {
        type: 'assistant',
        timestamp: at(27),
        effort: 'xhigh',
        message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      }),
    ].join('\n') + '\n',
  )
  writeFileSync(
    join(folder, `${unanswered}.jsonl`),
    line(unanswered, { type: 'user', timestamp: at(10), message: { role: 'user', content: 'Add a changelog.' } }) +
      '\n',
  )

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu', 'page.import'))
  const bar = page.getByTestId('import-bar')
  await bar.waitFor({ timeout: 30_000 })
  await page.getByText('Add a changelog.').waitFor({ timeout: 30_000 })
  await bar.getByRole('checkbox', { name: 'Select all' }).click()
  await shot('chosen')
  await bar.getByRole('button', { name: 'Import 2 sessions' }).click()

  /** The conversation brought in for `handle`, once it is. */
  const imported = async (handle) => {
    for (let i = 0; i < 120; i++) {
      const { entries = [] } = await t.request('fetch_agents_request', { page: { limit: 50 } })
      const agent = entries.map((e) => e.agent ?? e).find((a) => a.persistence?.sessionId === handle)
      if (agent) return agent
      await page.waitForTimeout(250)
    }
    throw new Error(`${handle} was not imported`)
  }
  const kept = await imported(ran)
  const fresh = await imported(unanswered)
  const choice = (a) => ({ model: a.model, thinking: a.thinkingOptionId, mode: a.currentModeId })
  assert.deepEqual(
    choice(kept),
    { model: 'claude-opus-5-5', thinking: 'xhigh', mode: 'acceptEdits' },
    'the session that ran goes on with its last model and effort, on the default permission',
  )
  console.log('  ok  a session that ran keeps its last model and effort (Opus 5.5, xhigh)')
  assert.deepEqual(
    choice(fresh),
    { model: 'claude-sonnet-5-5', thinking: 'high', mode: 'acceptEdits' },
    'the session that never answered starts on Settings › New conversations',
  )
  console.log('  ok  a session that never answered starts on the New conversations default (Sonnet 5.5, high)')
  console.log('  ok  both on the default permission (Accept File Edits)')

  // Its composer shows the model and level it goes on with.
  await page.getByText('Tidy the README.').first().click()
  await page.getByText('Opus 5.5').first().waitFor({ timeout: 30_000 })
  await shot('kept')
  const model = page.getByRole('button', { name: 'Model', exact: true })
  await model.getByText('Extra high', { exact: true }).waitFor()
  catalog.catalog.config.models[0].thinking.effort_options[1].name = 'New effort label'
  writeFileSync(join(t.home, '.claude/cache/model-catalog/e2e-cc.json'), JSON.stringify(catalog))
  await model.getByText('New effort label', { exact: true }).waitFor({ timeout: 20_000 })
  const updated = await t.request('fetch_agent_request', { agentId: kept.id })
  assert.equal(updated.agent.thinkingOptionId, 'xhigh')
  console.log('  ok  an open conversation picks up a changed effort label without changing the selected level')
  console.log('import-choice: ok')
} finally {
  await t.close()
}
