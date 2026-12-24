// The conversation area end to end, in the real app on a service of its
// own: a picture pasted and a file uploaded, a sub-agent and its read-only
// view, slash commands and @ mentions, a message queued while the agent
// works, ⌃Return sending what is queued, find and the outline, background work and its stop, rewind and
// fork. Screenshots go to e2e/shots/conversation-*.png.
//   pnpm run build && node e2e/conversation.mjs
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const t = await launch()
const { page } = t
let n = 0
const shot = (name) => t.shot(`conversation-${String(++n).padStart(2, '0')}-${name}`)
const step = async (name, fn) => {
  const started = Date.now()
  process.stdout.write(`${name}… `)
  await fn()
  console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`)
}

/** Waits for `locator`, allowing any tool the agent asks for meanwhile. */
async function until(locator, timeout = 90_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (
      await locator
        .first()
        .isVisible()
        .catch(() => false)
    )
      return
    const allow = page.getByRole('button', { name: /^Allow$/ }).first()
    if (await allow.isVisible().catch(() => false)) await allow.click().catch(() => {})
    await page.waitForTimeout(250)
  }
  throw new Error(`Timed out waiting for ${locator}`)
}

/** Waits for the open agent to be idle: the send button back, no stop. */
async function idle(timeout = 90_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const stop = await page
      .getByRole('button', { name: 'Stop', exact: true })
      .isVisible()
      .catch(() => false)
    const working = await page
      .getByText('Working…')
      .isVisible()
      .catch(() => false)
    const allow = page.getByRole('button', { name: /^Allow$/ }).first()
    if (await allow.isVisible().catch(() => false)) await allow.click().catch(() => {})
    if (!stop && !working) {
      await page.waitForTimeout(600)
      const again = await page
        .getByRole('button', { name: 'Stop', exact: true })
        .isVisible()
        .catch(() => false)
      if (!again) return
    }
    await page.waitForTimeout(300)
  }
  throw new Error('The agent did not finish')
}

/** A picture made in the page, pasted into the focused message box. */
const pasteImage = (box, label) =>
  box.evaluate(async (el, label) => {
    const c = document.createElement('canvas')
    c.width = 480
    c.height = 300
    const g = c.getContext('2d')
    const grad = g.createLinearGradient(0, 0, 480, 300)
    grad.addColorStop(0, '#c96442')
    grad.addColorStop(1, '#f0eee6')
    g.fillStyle = grad
    g.fillRect(0, 0, 480, 300)
    g.fillStyle = '#1f1e1d'
    g.font = 'bold 40px -apple-system'
    g.fillText(label, 40, 160)
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
    const dt = new DataTransfer()
    dt.items.add(new File([blob], 'image.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, label)

const composer = () => page.getByRole('textbox', { name: 'Message' })

try {
  writeFileSync(join(t.project, 'notes.md'), '# Notes\n\nNothing yet.\n')
  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()

  await step('a picture pasted into a new workspace, then a sub-agent', async () => {
    // Every tool allowed: auto mode asks a classifier the mock cannot answer.
    await page.locator('main').getByRole('button', { name: 'Mode', exact: true }).first().click()
    await page.getByRole('menuitem', { name: /Bypass/ }).click()
    const box = page.getByPlaceholder('What should the agent do?')
    await box.fill('What is in this folder? ')
    await pasteImage(box, 'Screenshot A')
    // The picture, a chip in the text where the caret was.
    await page.locator('.cm-chip-attachment img').waitFor()
    await shot('new-workspace-with-picture')
    await box.press('Enter')
    // The picture over the user's bubble.
    await until(page.locator('[data-prompt] img'))
    await until(page.getByText('What is here'), 120_000)
    await idle()
    await shot('reply-with-picture')
    // A new conversation in the project (⌘T), its draft row in the sidebar.
    await page.keyboard.press('Meta+t')
    await page.getByTestId('new-workspace').waitFor()
    const draft = page.getByPlaceholder('What should the agent do?')
    await draft.fill('Delegate a survey of this folder.')
    await draft.press('Enter')
    await until(page.getByTestId('live-row'))
    await page.waitForTimeout(300)
    await shot('sub-agent-running')
    await idle()
    // Native sub-agent surfaces directly in quiet mode and opens side-by-side in the right Explorer panel.
    await page.locator('[data-testid=native-subagent-card] button').first().click()
    await page
      .locator('[data-testid=subagent-view]')
      .getByText(/README\.md is the only file/)
      .waitFor({ timeout: 30_000 })
    await shot('sub-agent-view')
    await page
      .locator('[data-testid=explorer]')
      .getByRole('button', { name: /^Close$/ })
      .first()
      .click()
    await page.locator('[data-testid=subagent-view]').waitFor({ state: 'hidden', timeout: 5_000 })
    await composer().waitFor()
  })

  await step('slash commands', async () => {
    const box = composer()
    await box.click()
    await box.fill('/')
    await page.locator('[data-testid=suggest]').waitFor()
    await page
      .getByText('Loading commands…')
      .waitFor({ state: 'detached', timeout: 60_000 })
      .catch(() => {})
    await shot('slash-commands')
    await box.pressSequentially('comp')
    await page.waitForTimeout(150)
    await shot('slash-commands-filtered')
    await box.press('Enter')
    const value = await box.textContent()
    if (!value.startsWith('/comp')) throw new Error(`Slash pick left ${JSON.stringify(value)}`)
    await box.fill('')
  })

  await step('@ mentions', async () => {
    const box = composer()
    await box.fill('Read @')
    await box.pressSequentially('not')
    await page.locator('[data-testid=suggest]').getByText('notes.md').waitFor({ timeout: 15_000 })
    await shot('mention')
    await box.press('Enter')
    // The path, a chip in place of its query.
    await page.locator('.cm-chip-mention').filter({ hasText: 'notes.md' }).waitFor()
    const value = await box.textContent()
    if (!value.startsWith('Read notes.md')) throw new Error(`Mention pick left ${JSON.stringify(value)}`)
    await box.fill('')
  })

  await step('a file uploaded and a picture dropped', async () => {
    await page
      .locator('[data-testid=attach-input]')
      .first()
      .setInputFiles({
        name: 'requirements.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('react\nzustand\n'.repeat(200)),
      })
    // Its chip in the text, dimmed until the upload is done.
    await page.locator('.cm-chip-attachment').filter({ hasText: 'requirements.txt' }).waitFor()
    await page.locator('.cm-chip-uploading').waitFor({ state: 'detached', timeout: 15_000 })
    // A picture dropped on the conversation.
    await page.locator('[data-testid=timeline]').evaluate(async (el) => {
      const c = document.createElement('canvas')
      c.width = 200
      c.height = 200
      const g = c.getContext('2d')
      g.fillStyle = '#3f8a5a'
      g.fillRect(0, 0, 200, 200)
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
      const dt = new DataTransfer()
      dt.items.add(new File([blob], 'diagram.png', { type: 'image/png' }))
      for (const type of ['dragenter', 'dragover', 'drop']) {
        el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }))
      }
    })
    await page.locator('.cm-chip-attachment').filter({ hasText: 'diagram.png' }).waitFor()
    await composer().click()
    await page.keyboard.press('Meta+ArrowDown')
    await page.keyboard.type(' Look at these two.')
    await shot('composer-with-file-and-picture')
    await composer().press('Enter')
    await until(page.locator('[data-prompt]').filter({ hasText: 'requirements.txt' }))
    await idle()
    await shot('sent-with-file')
  })

  await step('a message queued while the agent works', async () => {
    await composer().fill('List the files slowly.')
    await composer().press('Enter')
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ timeout: 30_000 })
    await composer().fill('Tell me a long story about it. ')
    await pasteImage(composer(), 'Queued picture')
    await shot('typed-while-working')
    await page.getByRole('button', { name: 'Send as' }).click()
    await shot('send-as-menu')
    await page.getByRole('menuitem', { name: /^Queue/ }).click()
    const queued = page.locator('[data-testid=queue]')
    await queued.waitFor()
    await shot('queued')
    // Its picture: shown under the pointer, full size when pressed.
    const chip = queued.locator('img').first()
    await chip.hover()
    await page.getByRole('tooltip').locator('img').waitFor({ timeout: 5000 })
    await shot('queued-picture-hover')
    await chip.click()
    await page.getByRole('dialog').locator('img').waitFor({ timeout: 5000 })
    await shot('queued-picture-open')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    // Sent by itself once the turn ends.
    await until(page.getByText('The lighthouse keeper').first(), 120_000)
    await page.locator('[data-testid=queue]').waitFor({ state: 'detached' })
    await idle()
  })

  await step('find in the conversation and the outline', async () => {
    await page.keyboard.press('Meta+f')
    const find = page.getByRole('textbox', { name: 'Find in conversation' })
    await find.waitFor()
    await find.fill('lighthouse')
    await page.locator('[data-testid=find]').getByText(/\/ 14/).waitFor()
    await find.press('Enter')
    await find.press('Enter')
    await page.waitForTimeout(500)
    await shot('find')
    await find.press('Escape')
    // The turns' rail down the left: a tick per message, its card under the pointer.
    await page
      .getByTestId('turn-rail')
      .getByRole('button', { name: /Delegate a survey/ })
      .hover()
    await page.waitForTimeout(300)
    await shot('outline')
    await page
      .getByTestId('turn-rail')
      .getByRole('button', { name: /Delegate a survey/ })
      .click()
    await page.waitForTimeout(700)
    await page.mouse.move(400, 400)
  })

  await step('⌃Return sends what is queued, first to last', async () => {
    const queued = page.locator('[data-testid=queue]')
    const sent = (words) => page.locator('[data-prompt]').filter({ hasText: words })
    const draft = () =>
      composer().evaluate((el) => [...el.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'))
    const kept = async (want) => {
      const got = await draft()
      if (got !== want) throw new Error(`the draft: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`)
    }
    await composer().fill('List the files slowly.')
    await composer().press('Enter')
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ timeout: 30_000 })
    for (const words of ['Queued before', 'Queued after']) {
      await composer().fill(words)
      await composer().press('Enter')
    }
    await queued.getByText('Queued before').waitFor()
    await composer().fill('half a thought')
    await queued.getByRole('button', { name: 'Steer' }).hover()
    await page.getByRole('tooltip').filter({ hasText: '⌃⏎' }).waitFor({ timeout: 5000 })
    await shot('queued-steer-key')
    await composer().press('Control+Enter')
    await queued.getByText('Queued after').waitFor()
    await sent('Queued before').waitFor()
    if (await sent('Queued after').count()) throw new Error('⌃Return sent more than the first')
    // With words typed, the send-as menu is what shows that it works.
    if (!(await page.getByRole('button', { name: 'Send as' }).isVisible()))
      throw new Error('the turn ended before ⌃Return was tried')
    await kept('half a thought')
    await composer().press('Control+Enter')
    await queued.waitFor({ state: 'detached' })
    await sent('Queued after').waitFor()
    await kept('half a thought')
    // Nothing queued: a new line, as before.
    await composer().press('Control+Enter')
    await kept('half a thought\n')
    await composer().fill('')
    await idle()
  })

  await step('background work and its stop', async () => {
    await composer().fill('Run the watcher in the background.')
    await composer().press('Enter')
    // One line at the conversation's end, as T3 Code's: what runs, how long, Details and Stop.
    const line = page.getByTestId('background-work')
    await until(line, 90_000)
    await idle()
    await line.getByText('Running · Watch the build').waitFor()
    await shot('background-work')
    // Details: each piece, its command, its own Stop.
    await line.getByRole('button', { name: 'Details' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('sleep 120').waitFor()
    await shot('background-work-details')
    await dialog.getByRole('button', { name: /^Stop Watch the build$/ }).click()
    await line.waitFor({ state: 'detached', timeout: 30_000 })
    await page.keyboard.press('Escape')
  })

  await step('rewind, edit and fork', async () => {
    const last = page.locator('[data-prompt]').filter({ hasText: 'Run the watcher' }).last()
    await last.locator('.selectable').first().hover()
    await page.waitForTimeout(250)
    await shot('message-actions')
    await last.getByRole('button', { name: 'Message actions' }).click()
    await page.getByRole('menuitem', { name: /Conversation only/ }).waitFor()
    await shot('rewind-menu')
    await page.getByRole('menuitem', { name: /Conversation only/ }).click()
    await page.getByText('Rewound').first().waitFor({ timeout: 60_000 })
    await page
      .locator('[data-prompt]')
      .filter({ hasText: 'Run the watcher' })
      .waitFor({ state: 'detached', timeout: 30_000 })
    // Edit: the message back in the composer, the conversation before it.
    const story = page.locator('[data-prompt]').filter({ hasText: 'long story' }).last()
    await story.locator('.selectable').first().hover()
    await story.getByRole('button', { name: 'Edit message' }).click()
    await page.waitForFunction(
      () => document.querySelector('[role=textbox][aria-label="Message"]')?.textContent.includes('long story'),
      null,
      { timeout: 60_000 },
    )
    // Its picture back too, a chip beside its words (the words were lost to it before).
    await page.waitForFunction(
      () => document.querySelector('[role=textbox][aria-label="Message"]')?.querySelector('img') !== null,
      null,
      { timeout: 10_000 },
    )
    await shot('edit-from-here')
    await composer().fill('')
    // Fork: a new conversation that has this one to read.
    const reply = page.locator('[data-testid=assistant-message]').filter({ hasText: 'What is here' }).last()
    await reply.hover()
    await reply.getByRole('button', { name: 'Fork conversation' }).click()
    await page.getByText(/Continues from/).waitFor({ timeout: 30_000 })
    await shot('fork-draft')
  })

  await step('in the dark', async () => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await page
      .getByRole('button', { name: /^Delegate a survey/ })
      .first()
      .click()
    await composer().waitFor()
    await composer().fill('/')
    await page.locator('[data-testid=suggest]').waitFor()
    const user = page.locator('[data-prompt]').last()
    await user.hover()
    await page.waitForTimeout(300)
    await shot('dark')
    await composer().fill('')
  })

  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('conversation: ok')
} catch (error) {
  await shot('failure').catch(() => {})
  throw error
} finally {
  await t.close()
}
