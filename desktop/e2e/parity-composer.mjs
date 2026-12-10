// The composer, screen by screen: the new workspace's composer and
// its model picker and access mode, a chip and `@`, slash commands, a
// conversation while it works (stop, send as, the queue, Escape holding it
// and taking it back), idle, and `/mcp`. In English, then in Chinese.
// Screenshots go to e2e/shots/parity-composer-<lang>-*.png.
//   pnpm run build && node e2e/parity-composer.mjs [en|zh]
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const langs = process.argv[2] ? [process.argv[2]] : ['en', 'zh']
const zhDir = new URL('../../packages/core/src/i18n/zh/', import.meta.url)
const ZH = Object.assign(
  {},
  ...['common.json', 'app.json', 'composer.json', 'frame.json'].map((f) => {
    try {
      return JSON.parse(readFileSync(new URL(f, zhDir), 'utf8'))
    } catch {
      return {}
    }
  }),
)

// Claude Code's model catalog cache, as it keeps one (`~/.claude/cache/model-catalog/*-cc.json`).
const catalog = JSON.stringify({
  fetchedAt: 1,
  catalog: {
    config: {
      models: [
        {
          id: 'claude-opus-5-5',
          name: 'Opus 5.5',
          section: 'main',
          thinking: {
            effort_options: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium', badge: { message: 'Recommended' } },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'Extra high' },
            ],
          },
        },
        {
          id: 'claude-sonnet-5',
          name: 'Sonnet 5',
          section: 'main',
          thinking: {
            effort_options: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium', badge: { message: 'Recommended' } },
              { id: 'high', name: 'High' },
            ],
          },
        },
        { id: 'claude-haiku-4-5', name: 'Haiku 4.5', section: 'main' },
        { id: 'claude-opus-5', name: 'Opus 5', section: 'overflow' },
      ],
    },
  },
})

for (const lang of langs) {
  const L = (s) => (lang === 'zh' ? (ZH[s] ?? s) : s)
  // Claude Code's model catalog, as it keeps it: the picker lists its models.
  const t = await launch({ env: { ARIES_LANG: lang }, files: { '.claude/cache/model-catalog/test-cc.json': catalog } })
  const { page } = t
  let n = 0
  const shot = (name) => t.shot(`parity-composer-${lang}-${String(++n).padStart(2, '0')}-${name}`)
  const step = async (name, fn) => {
    const started = Date.now()
    process.stdout.write(`[${lang}] ${name}… `)
    await fn()
    console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`)
  }
  const box = () => page.getByRole('textbox', { name: L('Message') })
  const clear = async () => {
    await box().click()
    await page.keyboard.press('Meta+a')
    await page.keyboard.press('Backspace')
  }
  const text = () => box().evaluate((el) => (el.querySelector('.cm-placeholder') ? '' : el.textContent))
  const expect = (cond, what) => {
    if (!cond) throw new Error(what)
  }

  try {
    writeFileSync(join(t.project, 'notes.md'), '# Notes\n')
    await t.request('project.add.request', { cwd: t.project })
    await page.getByText('proj-a').first().waitFor()

    await step('the new workspace and its composer', async () => {
      await box().waitFor()
      await page.getByTestId('start-projects').waitFor()
      await page.waitForTimeout(400)
      await shot('new-workspace')
      // The placeholder.
      expect((await box().getAttribute('aria-placeholder')) === L('What should the agent do?'), 'placeholder')
      // No send button: Return sends.
      expect((await page.getByRole('button', { name: /^Send$/ }).count()) === 0, 'no send button')
    })

    await step('the model picker', async () => {
      await page.getByRole('button', { name: L('Model'), exact: true }).click()
      await page.locator('[data-testid=model-picker]').waitFor()
      await page.getByText(L('Reasoning'), { exact: true }).waitFor()
      await page.waitForTimeout(300)
      await shot('model-picker')
      await page.locator('[data-testid=model-row]').filter({ hasText: 'Sonnet 5' }).getByRole('button').first().click()
      await page.waitForTimeout(300)
      await shot('model-picked')
      await page.keyboard.press('Escape')
    })

    await step('the access mode', async () => {
      await page.getByRole('button', { name: L('Mode'), exact: true }).click()
      await page.getByRole('menuitem').first().waitFor()
      await page.waitForTimeout(300)
      await shot('mode')
      await page.keyboard.press('Escape')
    })

    await step('a picture as a chip in the text, and @', async () => {
      await box().click()
      await page.keyboard.type('Describe what is here ')
      await box().evaluate(async (el) => {
        const c = document.createElement('canvas')
        c.width = 64
        c.height = 64
        const g = c.getContext('2d')
        g.fillStyle = '#1f1e1d'
        g.beginPath()
        g.arc(32, 32, 26, 0, Math.PI * 2)
        g.fill()
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
        const dt = new DataTransfer()
        dt.items.add(new File([blob], 'image.png', { type: 'image/png' }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      })
      await page.locator('.cm-chip-attachment').waitFor()
      await page.keyboard.type(' and @not')
      await page.locator('[data-testid=suggest]').getByText('notes.md').waitFor({ timeout: 15_000 })
      await shot('chip-and-mention')
      await page.keyboard.press('Enter')
      await page.locator('.cm-chip-mention').waitFor()
      const draft = await text()
      expect(draft.includes(`${L('Image')} 1.png`) && draft.includes('notes.md'), `chips inline: ${draft}`)
      await shot('chips-inline')
      // Backspace takes a chip whole.
      await page.keyboard.press('Backspace')
      await page.keyboard.press('Backspace')
      expect((await page.locator('.cm-chip-mention').count()) === 0, 'mention deleted whole')
      // A chip pressed: its preview.
      await page.locator('.cm-chip-attachment').click()
      await page.getByRole('dialog').waitFor()
      await shot('chip-preview')
      await page.keyboard.press('Escape')
      await clear()
      expect((await page.locator('.cm-chip').count()) === 0, 'cleared')
    })

    await step('slash commands in the draft', async () => {
      await page.keyboard.type('/')
      await page.locator('[data-testid=suggest]').waitFor({ timeout: 60_000 })
      await page.waitForTimeout(300)
      await shot('slash-draft')
      await page.keyboard.press('Escape')
      await clear()
    })

    await step('a conversation while it works', async () => {
      await page.getByRole('button', { name: L('Mode'), exact: true }).click()
      await page.getByRole('menuitem', { name: new RegExp(L('Bypass')) }).click()
      await box().click()
      await page.keyboard.type('List the files slowly.')
      await page.keyboard.press('Enter')
      await page.getByRole('button', { name: L('Stop'), exact: true }).waitFor({ timeout: 60_000 })
      await page.waitForTimeout(800)
      expect(
        (await box().getAttribute('aria-placeholder')) === L('Working · a message waits for this turn'),
        'working placeholder',
      )
      await shot('running-empty')
      await box().click()
      await page.keyboard.type('and then this')
      await page.getByRole('button', { name: L('Send as') }).waitFor()
      await shot('running-typed')
      await page.getByRole('button', { name: L('Send as') }).click()
      await page.getByRole('menuitem').first().waitFor()
      await shot('send-as')
      await page.getByRole('menuitem', { name: new RegExp(L('After this turn ends')) }).click()
      await page.locator('[data-testid=queue]').waitFor()
      await box().click()
      await page.keyboard.type('queued two')
      await page.keyboard.press('Enter')
      await page.getByText(L('Queued · {}, sent one by one as each turn ends').replace('{}', '2')).waitFor()
      await shot('queued')
      await page.getByText(L('Queued · {}, sent one by one as each turn ends').replace('{}', '2')).click()
      await page.waitForTimeout(200)
      await shot('queued-open')
      // Escape: the agent stops, the queue waits.
      await box().click()
      await page.keyboard.press('Escape')
      await page.getByText(L('Queued · paused — Esc to edit, send to continue')).waitFor({ timeout: 30_000 })
      await page.waitForTimeout(500)
      await shot('queue-held')
      // Once more: the queued messages back in the composer.
      await page.keyboard.press('Escape')
      await page.locator('[data-testid=queue]').waitFor({ state: 'detached' })
      const back = await text()
      expect(back.includes('and then this') && back.includes('queued two'), `queue back: ${back}`)
      await shot('queue-back')
      await clear()
      await page.waitForTimeout(400)
      await shot('idle')
    })

    await step('where it works: in the title menu, not under the composer', async () => {
      expect((await page.locator('[data-testid=context-bar]').count()) === 0, 'nothing at the composer left')
      await page.getByTestId('title-menu').click()
      const menu = page.getByTestId('where-menu')
      await menu.getByText(L('Rename')).waitFor()
      await shot('title-menu')
      // Where it works, in its submenu.
      await menu.getByRole('menuitem', { name: L('Where it works') }).focus()
      await page.keyboard.press('ArrowRight')
      await page.getByRole('menuitem', { name: L('Copy path') }).waitFor()
      await shot('title-menu-where')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'detached' })
      // The title pressed: a field to rename it in place; Return keeps the name.
      const before = (await page.getByTestId('title-text').innerText()).trim()
      await page.getByTestId('title-text').click()
      const field = page.getByTestId('title-field')
      await field.waitFor()
      await field.fill('Renamed in place')
      await shot('title-field')
      await field.press('Enter')
      await page.getByTestId('title-text').getByText('Renamed in place').waitFor()
      // R in the menu: the same field.
      await page.getByTestId('title-menu').click()
      await menu.waitFor()
      await page.keyboard.press('r')
      await field.waitFor()
      await field.press('Escape')
      await page.getByTestId('title-text').getByText('Renamed in place').waitFor()
      // Its name back, for the steps that look for it.
      await page.getByTestId('title-text').click()
      await field.fill(before)
      await field.press('Enter')
      await page.getByTestId('title-text').getByText(before, { exact: true }).waitFor()
      // The menu gives the focus back to the title: the composer's again.
      await box().click()
    })

    await step('slash commands in a conversation, and /mcp', async () => {
      await page.keyboard.type('/')
      await page.locator('[data-testid=suggest]').waitFor({ timeout: 60_000 })
      await page.waitForTimeout(300)
      await shot('slash-live')
      await page.keyboard.type('mcp')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Enter')
      await page.locator('[data-testid=mcp]').waitFor()
      await page
        .getByText(L('No MCP servers: add one with claude mcp add, or a plugin'))
        .or(page.locator('[data-testid=mcp] .rounded-xl'))
        .first()
        .waitFor({ timeout: 60_000 })
        .catch(() => {})
      await shot('mcp')
      await page.getByRole('button', { name: L('Done') }).click()
    })

    await step('Escape twice takes the last message back', async () => {
      await box().click()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await page.waitForFunction(
        (want) => document.querySelector('[role=textbox][data-testid=composer]')?.textContent.includes(want),
        'List the files slowly.',
        { timeout: 60_000 },
      )
      await page.waitForTimeout(400)
      await shot('taken-back')
      await clear()
    })

    await step('another conversation mentioned, and commands Aries does', async () => {
      // A new conversation in the project (⌘T).
      await page.keyboard.press('Meta+t')
      await page.getByTestId('new-workspace').waitFor()
      await box().click()
      await page.keyboard.type('Continue from @')
      const suggest = page.locator('[data-testid=suggest]')
      await suggest.getByText('List the files slowly.').waitFor({ timeout: 15_000 })
      await shot('mention-conversation')
      // With two agents or more ready, they come first in the list: a few letters of its title pick the conversation.
      await page.keyboard.type('List')
      await suggest.locator('[role=option][aria-selected=true]').filter({ hasText: 'List the files slowly.' }).waitFor()
      await page.keyboard.press('Enter')
      await page.locator('.cm-chip-mention').filter({ hasText: 'List the files slowly.' }).waitFor()
      await shot('conversation-chip')
      await clear()
      // /model opens the picker; /status says where it runs.
      await page.keyboard.type('/model')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Enter')
      await page.locator('[data-testid=model-picker]').waitFor()
      await page.keyboard.press('Escape')
      await box().click()
      await page.keyboard.type('/status')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Enter')
      await page
        .getByText(new RegExp(`Aries · ${L('service {}').replace('{}', '\\d')}`))
        .last()
        .waitFor()
      await shot('status')
      expect(!(await text()), 'a command Aries does leaves the box empty')
    })

    // macOS's own dictation starts listening on this Mac: only when asked (PARITY_DICTATE=1).
    if (process.env.PARITY_DICTATE)
      await step('the dictation button asks macOS to dictate', async () => {
        await page.getByRole('button', { name: L('Dictate') }).click()
        await page.waitForTimeout(300)
        await shot('dictating')
        // Its state ends with the keys leaving the text.
        await page.getByRole('button', { name: L('Dictate') }).click()
      })

    if (t.errors.length) console.log('page errors:', t.errors)
  } finally {
    await t.close()
  }
}
