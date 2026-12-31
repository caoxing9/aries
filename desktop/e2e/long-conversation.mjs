import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'
import { settle, startConversation } from './timeline-seed.mjs'

const STATE = '.aries/service/state.json'

const first = await launch()
let state, long, other
try {
  await first.request('project.add.request', { cwd: first.project })
  long = await startConversation(first.request, first.project, 'The long one', 'bypassPermissions')
  await settle(first.request, long.agentId)
  other = await startConversation(first.request, first.project, 'The other one', 'bypassPermissions')
  await settle(first.request, other.agentId)
} finally {
  await first.close()
}
state = readFileSync(join(first.home, STATE), 'utf8')

const rows = []
const push = (i) => rows.push(JSON.stringify({ s: rows.length + 1, e: rows.length + 1, i }))
for (let turn = 0; turn < 60; turn++) {
  const start = Date.UTC(2026, 11, 1, 0, turn)
  const at = new Date(start).toISOString()
  push({ type: 'user_message', text: `Question ${turn}`, messageId: `m${turn}`, at })
  push({
    type: 'assistant_message',
    text: `Checking turn ${turn}.${turn === 59 ? '\n\nStill working.'.repeat(24) : ''}`,
    at,
  })
  if (turn === 59) push({ type: 'todo', tasks: true, items: [{ text: 'Still to do', completed: false }] })
  for (let step = 0; step < (turn === 59 ? 120 : 2); step++) {
    const stepAt = step >= 100 ? new Date(start + 20_000).toISOString() : at
    if (step === 110) push({ type: 'user_message', source: 'orchestration', text: 'Worker update', at: stepAt })
    if (step === 116) push({ type: 'assistant_message', text: 'Finishing the checks.', at: stepAt })
    push({
      type: 'tool_call',
      callId: `c${turn}-${step}`,
      name: 'Bash',
      status: 'completed',
      at: stepAt,
      detail: {
        type: 'shell',
        command: `step ${turn}-${step}`,
        output: `${'x'.repeat(8000)}MIDDLE${'y'.repeat(8000)}`,
      },
    })
  }
  push({ type: 'assistant_message', text: `Answer ${turn}`, at: new Date(start + 37_000).toISOString() })
}

const t = await launch({
  files: { [STATE]: state, [`.aries/service/timelines/${long.agentId}.jsonl`]: `${rows.join('\n')}\n` },
})
try {
  const { page } = t
  const asks = []
  let bytes = 0
  page.on('websocket', (ws) => {
    ws.on('framesent', ({ payload }) => {
      const m = typeof payload === 'string' && payload.includes('fetch_agent_timeline') && JSON.parse(payload).message
      if (m && m.agentId === long.agentId) asks.push(m)
    })
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && payload.includes('fetch_agent_timeline_response')) bytes += payload.length
    })
  })
  await page.reload()
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  const open = (title) => page.locator('aside').getByText(title).first().click()
  const timeline = page.getByTestId('timeline')
  const quiet = async () => {
    let n = -1
    while (n !== asks.length) {
      n = asks.length
      await page.waitForTimeout(700)
    }
  }

  await open('The other one')
  await quiet()
  asks.length = bytes = 0
  const opening = await page.evaluateHandle(() => {
    const states = []
    const observer = new MutationObserver(() => {
      const el = document.querySelector('[data-testid="timeline"]')
      if (!el?.textContent.includes('Answer 59')) return
      const toggle = el.querySelector('[data-turn-toggle="tm:u:m59"]')
      states.push({
        hasPrompt: el.textContent.includes('Question 59'),
        expanded: toggle?.getAttribute('aria-expanded'),
        label: toggle?.textContent,
        progress: el.textContent.includes('Finishing the checks.'),
        commands: /ran \d+ commands?/i.test(el.textContent),
      })
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      return states
    }
  })
  await open('The long one')
  await timeline.getByText('Answer 59').waitFor()
  await quiet()
  console.log('opened with', asks.map((a) => `${a.direction} ${a.limit}`).join(', '), `· ${bytes} bytes`)
  assert.deepEqual([asks[0].direction, asks[0].limit], ['tail', 10])
  const states = await opening.evaluate((finish) => finish())
  assert.equal(states[0]?.hasPrompt, false)
  assert.equal(states.at(-1)?.hasPrompt, true)
  for (const state of states) {
    assert.equal(state.expanded, 'false')
    assert.equal(state.label, 'Worked for 37s')
    assert.equal(state.progress, false)
    assert.equal(state.commands, false)
  }
  const fits = await timeline.evaluate((el) => el.scrollHeight > el.clientHeight)
  assert.ok(fits, 'there is something to scroll')
  assert.ok(asks.length < 9, `${asks.length} asks`)
  assert.equal(await timeline.getByText('Question 0', { exact: true }).count(), 0)
  await t.shot('long-conversation')

  const collapse = page.getByRole('button', { name: 'Show final replies only' })
  const expand = page.getByRole('button', { name: 'Show full conversation' })
  const question = (n) => timeline.getByTestId('user-message').filter({ hasText: `Question ${n}` })
  const toggles = timeline.getByRole('button', { name: /^Worked for 37s, (Expand|Collapse) turn$/ })
  const toggle = (n) => toggles.nth(n)
  const answer = (n) => timeline.getByTestId('assistant-message').filter({ hasText: `Answer ${n}` })
  const progress = (n) => timeline.getByText(`Checking turn ${n}.`, { exact: true })
  await expand.waitFor()
  assert.equal(await progress(59).count(), 0)
  assert.equal(await timeline.locator('[data-prompt] [data-turn-toggle]').count(), 0)
  assert.equal(await toggles.last().innerText(), 'Worked for 37s')
  assert.equal(await toggles.last().getAttribute('aria-expanded'), 'false')
  const summary = await toggles.last().boundingBox()
  const reply = await answer(59).boundingBox()
  assert.ok(Math.abs(summary.x - reply.x) < 1 && summary.y + summary.height <= reply.y)
  assert.equal(await answer(59).locator('[data-turn-toggle]').count(), 0)
  const details = answer(59).getByRole('button', { name: 'Turn details' })
  await details.focus()
  await details.press('Enter')
  await page.getByText('This turn', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await t.shot('long-conversation-folded')

  for (let i = 0; i < 60 && !(await timeline.getByText('Question 0', { exact: true }).count()); i++) {
    await timeline.hover()
    await page.mouse.wheel(0, -1500)
    await page.waitForTimeout(150)
  }
  assert.equal(await timeline.getByText('Question 0', { exact: true }).count(), 1)
  assert.equal(await timeline.getByText('Answer 59', { exact: true }).count(), 1)

  assert.equal(await progress(0).count(), 0)
  await open('The other one')
  await expand.waitFor()
  await expand.click()
  await collapse.waitFor()
  await quiet()
  asks.length = bytes = 0
  await open('The long one')
  await expand.waitFor()
  await quiet()
  console.log('again with', asks.map((a) => a.direction).join(', '), `· ${bytes} bytes`)
  assert.deepEqual(
    asks.map((a) => a.direction),
    ['after'],
  )
  assert.equal(await timeline.getByText('Question 0', { exact: true }).count(), 1)

  assert.equal(await toggles.count(), 60)
  const before = await toggle(58).boundingBox()
  await toggle(58).click()
  await progress(58).waitFor()
  assert.ok(Math.abs((await toggle(58).boundingBox()).y - before.y) < 2)
  await toggle(58).click()
  await progress(58).waitFor({ state: 'detached' })

  await toggle(59).click()
  await progress(59).waitFor()
  await page.waitForTimeout(200)
  await t.shot('long-conversation-one-open')
  const frame = await timeline.boundingBox()
  assert.ok((await question(59).boundingBox()).y >= frame.y)
  assert.ok((await progress(59).boundingBox()).y < frame.y + frame.height)
  assert.equal(await toggle(59).getAttribute('aria-expanded'), 'true')
  assert.ok((await toggle(59).boundingBox()).y < (await progress(59).boundingBox()).y)
  assert.equal(await progress(58).count(), 0)
  await toggle(59).press('Space')
  await progress(59).waitFor({ state: 'detached' })

  await page.getByTestId('turn-rail').getByRole('button', { name: 'Question 30', exact: true }).click()
  await page.waitForFunction(
    () => {
      const row = [...document.querySelectorAll('[data-prompt]')].find((el) => el.textContent.includes('Question 30'))
      return row && Math.abs(row.closest('[data-row]').offsetTop - row.closest('.timeline').scrollTop - 16) < 2
    },
    undefined,
    { timeout: 5000 },
  )
  const start = await question(30).boundingBox()
  assert.ok(start.y >= frame.y && start.y < frame.y + frame.height)
  await expand.click()
  await progress(30).waitFor()
  await page.waitForTimeout(200)
  assert.ok(Math.abs((await question(30).boundingBox()).y - start.y) < 2)
  await collapse.click()
  await page.waitForTimeout(200)
  assert.ok(Math.abs((await question(30).boundingBox()).y - start.y) < 2)
  await page.keyboard.press('Control+f')
  const find = page.getByRole('textbox', { name: 'Find in conversation' })
  await find.fill('Checking turn 30.')
  await page.getByTestId('find').getByText('1 / 1').waitFor()
  await find.press('Escape')
  await progress(30).waitFor({ state: 'detached' })
  await toggle(30).click()
  await progress(30).waitFor()
  await expand.click()
  await progress(0).waitFor()
  const fullToggle = await toggle(30).boundingBox()
  assert.ok(fullToggle.y >= (await question(30).boundingBox()).y && fullToggle.y < (await progress(30).boundingBox()).y)
  await toggle(30).press('Enter')
  await progress(30).waitFor({ state: 'detached' })
  assert.ok(Math.abs((await toggle(30).boundingBox()).y - fullToggle.y) < 2)
  await progress(0).waitFor()
  assert.ok(await toggle(30).evaluate((el) => el === document.activeElement))
  await page.keyboard.press('Space')
  await progress(30).waitFor()
  assert.equal(await answer(30).locator('[data-turn-toggle]').count(), 0)

  await timeline.evaluate((el) => (el.scrollTop = 0))
  await page.waitForTimeout(300)
  if (!(await timeline.getByText('step 0-0').count()))
    await timeline
      .getByText(/command|step/i)
      .first()
      .click()
  await timeline.getByText('step 0-0').first().click()
  await timeline.getByText('MIDDLE').first().waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('tool-whole').count(), 0)
  await t.shot('long-conversation-call')
  await open('The other one')
  await collapse.click()
  await t.request('send_agent_message_request', { agentId: other.agentId, text: 'Check the reading position' })
  const section = timeline.getByText('Section 16', { exact: true })
  await timeline.getByText('Section 40', { exact: true }).waitFor()
  await timeline.getByTestId('live-row').waitFor({ state: 'detached' })
  const work = timeline.getByText('Let me look at the folder.', { exact: true }).last()
  await work.waitFor({ timeout: 500 })
  await timeline.evaluate((el) => (el.style.overflowAnchor = 'none'))
  await section.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const reading = await section.boundingBox()
  assert.ok(reading.y > frame.y && reading.y < frame.y + frame.height)
  await work.waitFor({ state: 'detached', timeout: 3000 })
  await page.waitForTimeout(150)
  assert.ok(
    Math.abs((await section.boundingBox()).y - reading.y) < 2,
    'automatic folding preserves the reading position',
  )
  let resume
  await page.routeWebSocket(/127[.]0[.]0[.]1|localhost/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((data) => {
      const m = typeof data === 'string' && data.includes('fetch_agent_timeline') && JSON.parse(data).message
      if (!resume && m && m.agentId === long.agentId && m.direction === 'before') {
        resume = () => server.send(data)
      } else server.send(data)
    })
  })
  await page.reload()
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  await open('The long one')
  await answer(59).waitFor()
  assert.equal(await question(59).count(), 0)
  await details.focus()
  await details.press('Enter')
  await page.getByText('Only loaded steps are listed below.').waitFor({ timeout: 5000 })
  await page.getByText(/37s · 120 steps/).waitFor({ timeout: 5000 })
  await page.getByText('+0:37', { exact: true }).waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  const last = timeline.locator('[data-turn-toggle="tm:u:m59"]')
  assert.equal(await last.getAttribute('aria-expanded'), 'false')
  await last.click()
  const finishing = timeline.getByText('Finishing the checks.')
  await finishing.waitFor({ timeout: 5000 })
  assert.ok(resume)
  resume()
  await question(59).waitFor({ timeout: 8000 })
  assert.equal(await last.getAttribute('aria-expanded'), 'true')
  assert.equal(await last.innerText(), 'Worked for 37s')
  assert.equal(await finishing.count(), 1)
  assert.ok(await last.evaluate((el) => el === document.activeElement))
  await page.keyboard.press('Space')
  await finishing.waitFor({ state: 'detached', timeout: 2000 })
  assert.equal(await last.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(t.errors, [])
  console.log('ok')
} finally {
  await t.close()
}
