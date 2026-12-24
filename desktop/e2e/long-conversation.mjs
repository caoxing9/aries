// A long conversation opened: only its last few rows are loaded, older ones
// as it is scrolled up; a long output comes whole when its call is opened;
// opened again, only what changed is asked for.
// `pnpm run build` first, then `node e2e/long-conversation.mjs`.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'
import { settle, startConversation } from './timeline-seed.mjs'

const STATE = '.aries/service/state.json'

// A service's record of two conversations, to put a long one in.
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
const at = '2026-12-01T00:00:00Z'
for (let turn = 0; turn < 60; turn++) {
  push({ type: 'user_message', text: `Question ${turn}`, messageId: `m${turn}`, at })
  if (turn === 59) push({ type: 'todo', tasks: true, items: [{ text: 'Still to do', completed: false }] })
  for (let step = 0; step < (turn === 59 ? 120 : 2); step++)
    push({
      type: 'tool_call',
      callId: `c${turn}-${step}`,
      name: 'Bash',
      status: 'completed',
      at,
      detail: {
        type: 'shell',
        command: `step ${turn}-${step}`,
        output: `${'x'.repeat(8000)}MIDDLE${'y'.repeat(8000)}`,
      },
    })
  push({ type: 'assistant_message', text: `Answer ${turn}`, at })
}

const t = await launch({
  files: { [STATE]: state, [`.aries/service/timelines/${long.agentId}.jsonl`]: `${rows.join('\n')}\n` },
})
try {
  const { page } = t
  // What the page asks of its service, and how much comes back.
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
  await open('The long one')
  await timeline.getByText('Answer 59').waitFor()
  await quiet()
  console.log('opened with', asks.map((a) => `${a.direction} ${a.limit}`).join(', '), `· ${bytes} bytes`)
  assert.deepEqual([asks[0].direction, asks[0].limit], ['tail', 10])
  // The view is filled, and no more: the conversation's beginning is not here.
  const fits = await timeline.evaluate((el) => el.scrollHeight > el.clientHeight)
  assert.ok(fits, 'there is something to scroll')
  assert.ok(asks.length < 9, `${asks.length} asks`)
  assert.equal(await timeline.getByText('Question 0', { exact: true }).count(), 0)
  await t.shot('long-conversation')

  // Scrolled up, it loads on to its beginning, and stands where it was meanwhile.
  for (let i = 0; i < 60 && !(await timeline.getByText('Question 0', { exact: true }).count()); i++) {
    await timeline.hover()
    await page.mouse.wheel(0, -1500)
    await page.waitForTimeout(150)
  }
  assert.equal(await timeline.getByText('Question 0', { exact: true }).count(), 1)
  assert.equal(await timeline.getByText('Answer 59', { exact: true }).count(), 1)

  // Another conversation and back: only what changed since.
  await open('The other one')
  await quiet()
  asks.length = bytes = 0
  await open('The long one')
  await quiet()
  console.log('again with', asks.map((a) => a.direction).join(', '), `· ${bytes} bytes`)
  assert.deepEqual(
    asks.map((a) => a.direction),
    ['after'],
  )
  assert.equal(await timeline.getByText('Question 0', { exact: true }).count(), 1)

  // A call opened: the whole of its output, the middle that was cut too.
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
  assert.deepEqual(t.errors, [])
  console.log('ok')
} finally {
  await t.close()
}
