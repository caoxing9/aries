// The next-step suggestions over the composer: new ones come in on a wave,
// which leaves; hover tells the whole prompt with no wave; one dismissed
// leaves the other unnumbered; one pressed is put in the draft at once.
// Screenshots to e2e/shots/habit-suggestions-*.png.
//   pnpm run build && node e2e/habit-suggestions.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'
import { settle, startConversation } from './timeline-seed.mjs'

const t = await launch({ width: 1100, height: 700 })
const { page, request } = t
const sleep = (ms) => page.waitForTimeout(ms)
const SUGGESTIONS = [
  { id: 'h1', label: 'Sync to main', prompt: 'Switch to main, pull, and check that the last change is there.' },
  { id: 'h2', label: 'Run the tests', prompt: 'Run the tests and tell me which fail, without changing any code.' },
]

try {
  await request('project.add.request', { cwd: t.project })
  const { agentId } = await startConversation(request, t.project, 'Say something', 'bypassPermissions')
  await settle(request, agentId)

  // As if the service had learnt them: written to its record while it is stopped. The app starts it again.
  const pid = JSON.parse(readFileSync(join(t.serviceHome, 'aries.pid'), 'utf8')).pid
  process.kill(pid)
  for (let i = 0; i < 100 && existsSync(join(t.serviceHome, 'aries.pid')); i++) await sleep(50)
  const file = join(t.serviceHome, 'state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state.agents[agentId].habitSuggestions = SUGGESTIONS
  writeFileSync(file, JSON.stringify(state))

  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.locator('[data-testid="conversation-row"], [data-testid="workspace-row"]').first().click()

  const bar = page.getByTestId('habit-suggestions')
  await bar.waitFor()
  await page.locator('[data-testid="habit-suggestions"][data-rolling]').waitFor()
  /** The dots drawn, and how far the lowest is over the bar's foot. */
  const sea = () =>
    bar.locator('canvas').evaluate((c) => {
      const { data } = c.getContext('2d').getImageData(0, 0, c.width || 1, c.height || 1)
      let [dots, lowest] = [0, 0]
      for (let i = 3; i < data.length; i += 4) if (data[i]) [dots, lowest] = [dots + 1, Math.floor(i / 4 / c.width) + 1]
      return { dots, gap: (c.height - lowest) / devicePixelRatio }
    })
  for (const [name, ms] of [
    ['in', 1300],
    ['under', 900],
    ['out', 900],
  ]) {
    await sleep(ms)
    await t.shot(`habit-suggestions-${name}`)
    const { dots, gap } = await sea()
    assert.ok(dots > 0, `no sea ${name}`)
    assert.ok(gap >= 2, `the sea is ${gap}px over the composer`)
  }
  await page.locator('[data-testid="habit-suggestions"]:not([data-rolling])').waitFor()
  await t.shot('habit-suggestions-rest')
  assert.equal((await sea()).dots, 0)
  assert.equal(Math.round((await bar.boundingBox()).height), 30)

  // Hovered: the whole prompt, and no wave.
  const first = page.getByRole('button', { name: 'Use suggestion “Sync to main”' })
  await first.hover()
  await sleep(700)
  assert.equal(await page.getByTestId('habit-suggestion-prompt').textContent(), SUGGESTIONS[0].prompt)
  assert.equal((await sea()).dots, 0)
  await t.shot('habit-suggestions-hover')

  // Gone to another page and back: there at once, with no other wave.
  await page.keyboard.press('Meta+,')
  await bar.waitFor({ state: 'detached' })
  await page.keyboard.press('Escape')
  if (!(await bar.isVisible()))
    await page.locator('[data-testid="conversation-row"], [data-testid="workspace-row"]').first().click()
  await bar.waitFor()
  assert.equal(await bar.getAttribute('data-rolling'), null)

  // Dismissed: the other stays, with no number.
  await page.getByRole('button', { name: 'Use suggestion “Run the tests”' }).hover()
  await page.getByRole('button', { name: 'Dismiss suggestion' }).last().click()
  await page.getByRole('button', { name: 'Use suggestion “Run the tests”' }).waitFor({ state: 'detached' })
  assert.equal(await bar.textContent(), 'Sync to main')
  assert.equal(await bar.getAttribute('data-rolling'), null)

  await first.click()
  await bar.waitFor({ state: 'detached' })
  assert.ok((await page.locator('.cm-content, .ProseMirror').last().textContent()).includes(SUGGESTIONS[0].prompt))
  await t.shot('habit-suggestions-picked')
  assert.deepEqual(
    t.errors.filter((e) => !/WebSocket|ERR_CONNECTION/.test(e)),
    [],
  )
  console.log('habit suggestions: ok')
} catch (error) {
  await t.shot('habit-suggestions-failed').catch(() => {})
  throw error
} finally {
  await t.close()
}
