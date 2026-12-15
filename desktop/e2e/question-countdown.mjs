// A question the agent can go on without: unremarked at first, then a
// countdown on its card in the last minute; picking an answer stops it and
// the question waits, while one left alone is let go and the agent goes on.
// The service's grace is 65 s here (2 min in use), so the countdown shows
// after 5 s. Screenshots go to e2e/shots/question-countdown-<lang>-*.png.
//   pnpm run build && node e2e/question-countdown.mjs
import { launch } from './harness.mjs'
import { settle, startConversation } from './timeline-seed.mjs'

for (const lang of ['en', 'zh']) {
  const zh = lang === 'zh'
  const t = await launch({ env: { ARIES_LANG: lang, ARIES_QUESTION_GRACE_MS: '65000' } })
  const { page } = t
  let n = 0
  const shot = (name) => t.shot(`question-countdown-${lang}-${String(++n).padStart(2, '0')}-${name}`)
  const step = async (name, fn) => {
    const started = Date.now()
    process.stdout.write(`[${lang}] ${name}… `)
    await fn()
    console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`)
  }
  const open = async (title) => {
    await page.getByTestId('sidebar').getByText(title, { exact: true }).first().click()
    await page.getByTestId('timeline').waitFor()
    await page.waitForTimeout(800)
  }
  const countdown = page.getByTestId('question-countdown')
  try {
    let kept, left
    await step('two questions asked', async () => {
      await t.request('project.add.request', { cwd: t.project })
      kept = await startConversation(t.request, t.project, 'Ask me a question, kept', 'default')
      left = await startConversation(t.request, t.project, 'Ask me a question, left', 'default')
      await settle(t.request, kept.agentId, { pending: true })
      await settle(t.request, left.agentId, { pending: true })
    })

    await step('no countdown at first', async () => {
      await open('Ask me a question, kept')
      await page.getByText('Which file should the report go in?').waitFor({ timeout: 30_000 })
      if (await countdown.isVisible()) throw new Error('the countdown showed before its last minute')
      await shot('quiet')
    })

    await step('the countdown in its last minute', async () => {
      await countdown.waitFor({ timeout: 15_000 })
      const said = await countdown.textContent()
      if (!(zh ? /\d+ 秒后无人回答将自动继续/ : /Continues without an answer in \d+s/).test(said ?? ''))
        throw new Error(`unexpected countdown text: ${said}`)
      await shot('countdown')
    })

    await step('picking an answer stops it', async () => {
      await page.getByRole('button', { name: 'report.html' }).click()
      await countdown.waitFor({ state: 'hidden', timeout: 5_000 })
      const { agent } = await t.request('fetch_agent_request', { agentId: kept.agentId })
      if (agent.pendingPermissions[0]?.autoResolveAt !== undefined)
        throw new Error('the service still lets the picked question go')
      await shot('snoozed')
    })

    await step('the one left alone goes on unanswered', async () => {
      await open('Ask me a question, left')
      await countdown.waitFor({ timeout: 15_000 })
      const agent = await settle(t.request, left.agentId, { timeout: 90_000 })
      if (agent.pendingPermissions?.length) throw new Error('the question left alone still waits')
      await page.getByText('Which file should the report go in?').waitFor({ state: 'hidden', timeout: 10_000 })
      await shot('let-go')
    })

    await step('the picked one still waits', async () => {
      const { agent } = await t.request('fetch_agent_request', { agentId: kept.agentId })
      if (!agent.pendingPermissions?.length) throw new Error('the picked question was let go')
    })

    if (t.errors.length) console.log('page errors:', t.errors)
  } catch (error) {
    await shot('failed').catch(() => {})
    console.error(error)
    if (t.errors.length) console.log('page errors:', t.errors)
    process.exitCode = 1
  } finally {
    await t.close()
  }
  if (process.exitCode) break
}
