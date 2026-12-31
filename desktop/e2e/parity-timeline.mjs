import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'
import { seed } from './timeline-seed.mjs'

const article = [
  '# Overview',
  'Intro',
  '## Changes',
  '**Compatibility**',
  'Existing projects still work.',
  '### Setup',
  '1. Open the project\n   - Check its name\n2. Save',
  '#### Tests',
  '- Run tests\n\n- Review results',
  '##### Release',
  'Publish the build.',
  '###### Notes',
  'Share the results.',
].join('\n\n')

async function checkMarkdownSpacing(viewer) {
  await viewer.locator('.md-content > h6').waitFor()
  await viewer.locator('.md-content').evaluate(async (md) => {
    const rect = (el) => el.getBoundingClientRect()
    const check = (name, actual, expected) => {
      if (Math.abs(actual - expected) > 0.1) throw new Error(`${name}: expected ${expected}px, got ${actual}px`)
    }
    const gap = (el) => rect(el).top - rect(el.previousElementSibling).bottom
    const headings = md.querySelectorAll(':scope > :is(h1,h2,h3,h4,h5,h6)')
    if (headings.length !== 6 || !md.querySelector('ol ul')) throw new Error('Missing headings or nested list')
    if (getComputedStyle(md.querySelector('p')).textWrap !== 'pretty') throw new Error('Missing paragraph wrapping')
    for (const [paragraph, scale] of [
      [1, 1],
      [1.5, 1],
      [0.6, 0.82],
    ]) {
      if (paragraph !== 1) {
        md.style.setProperty('--para', String(paragraph))
        md.style.setProperty('--spacing', `${scale * 4}px`)
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      }
      const spacing = 12 * paragraph * scale
      const style = getComputedStyle(md)
      check('top', rect(md.firstElementChild).top - rect(md).top, parseFloat(style.paddingTop))
      check('bottom', rect(md).bottom - rect(md.lastElementChild).bottom, parseFloat(style.paddingBottom))
      for (const h of headings) {
        if (h.previousElementSibling) check(`before ${h.tagName}`, gap(h), spacing + 10 * scale)
        check(`after ${h.tagName}`, gap(h.nextElementSibling), spacing / 2)
      }
      check('paragraph', gap(md.querySelector('p + p')), spacing)
      check('after nested list', gap(md.querySelector('ol > li + li')), 4 * scale)
    }
    md.style.removeProperty('--para')
    md.style.removeProperty('--spacing')
  })
}

for (const lang of ['en', 'zh']) {
  const zh = lang === 'zh'
  const t = await launch({ env: { ARIES_LANG: lang } })
  const { page } = t
  const commands = page.getByText(zh ? /运行了 3 条命令/ : /Ran 3 commands/).first()
  let n = 0
  const shot = (name) => t.shot(`parity-timeline-${lang}-${String(++n).padStart(2, '0')}-${name}`)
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
  try {
    await step('seed the conversations', async () => {
      await seed(t.request, t.project)
      writeFileSync(join(t.project, 'README.md'), article)
    })

    await step('a finished turn, folded', async () => {
      await open('Tour the timeline')
      const toggle = page.getByTestId('timeline').locator('[data-turn-toggle]')
      await toggle.waitFor()
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(await commands.count(), 0)
      await page.getByText(zh ? '改动了 1 个文件' : 'Changed 1 file').waitFor()
      await page.getByTestId('timeline').locator('iframe[title="report.html"]').waitFor()
      await shot('folded-results')
      await toggle.click()
      await commands.waitFor({ timeout: 20_000 })
      const metrics = await commands.evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.fontSize, style.lineHeight]
      })
      assert.deepEqual(metrics, ['13px', '18px'])
      await page.getByText(zh ? '改动了 1 个文件' : 'Changed 1 file').click()
      await page.getByText('report.html').first().waitFor()
      await shot('turn')
    })

    await step('its work opened, a call and a thought', async () => {
      await commands.click()
      await page
        .getByText(zh ? '读取' : 'Read file', { exact: true })
        .first()
        .waitFor()
      await shot('work-open')
      await page.getByText('grep -n A README.md').first().click()
      await page.getByText(zh ? '输出' : 'Output', { exact: true }).waitFor()
      await page
        .getByRole('button', { name: zh ? '思考' : 'Thinking' })
        .first()
        .click()
      await shot('call-open')
    })

    await step('the reply and the message under the pointer', async () => {
      await page.getByTestId('assistant-message').last().hover()
      await page
        .getByRole('button', { name: zh ? '复制消息' : 'Copy message' })
        .last()
        .waitFor()
      await shot('reply-hover')
      await page.getByTestId('user-message').first().locator('.selectable').hover()
      await page
        .getByRole('button', { name: zh ? '消息操作' : 'Message actions' })
        .first()
        .click()
      await page.getByText(zh ? '回退到这里' : 'Rewind to here').waitFor()
      await shot('rewind-menu')
      await page.keyboard.press('Escape')
    })

    await step('a note on words of the reply', async () => {
      await page
        .getByText('It reads well.')
        .first()
        .evaluate((el) => {
          const node = [...el.childNodes].find((c) => c.nodeType === 3 && c.nodeValue.includes('It reads well.'))
          const at = node.nodeValue.indexOf('It reads well.')
          const range = document.createRange()
          range.setStart(node, at)
          range.setEnd(node, at + 'It reads well.'.length)
          getSelection().removeAllRanges()
          getSelection().addRange(range)
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        })
      await page.getByRole('button', { name: zh ? '引用' : 'Note', exact: true }).click()
      await page.getByPlaceholder(zh ? '回复' : 'Reply').fill('Say more')
      await page.keyboard.press('Enter')
      await page.getByTestId('composer-notes').waitFor()
      await page.getByTestId('composer-notes').getByRole('button').first().click()
      await shot('note')
    })

    await step('a link asks where it opens, then the browser', async () => {
      await page.getByText('the docs').first().click()
      await page.getByText(zh ? '链接在哪里打开？' : 'Where should links open?').waitFor()
      await shot('link-dialog')
      await page.getByRole('button', { name: zh ? '在 Aries 中' : 'In Aries' }).click()
      await page.getByTestId('browser-panel').waitFor()
      await page.waitForTimeout(1200)
      await shot('browser')
    })

    await step('the artifacts page', async () => {
      await page
        .getByRole('button', { name: zh ? '打开面板' : 'Open a panel' })
        .first()
        .click()
      await page.getByRole('menuitem', { name: zh ? '产物' : 'Artifacts' }).click()
      await page.getByTestId('artifacts-panel').waitFor()
      await page.waitForTimeout(1500)
      await shot('artifacts')
      await page.getByTestId('artifacts-panel').getByRole('button', { name: 'README.md', exact: true }).click()
      const viewer = page.getByTestId('artifacts-viewer')
      await viewer.waitFor()
      await checkMarkdownSpacing(viewer)
      await page.keyboard.press('Escape')
      await viewer.waitFor({ state: 'detached' })
      const attach = page
        .getByTestId('artifacts-panel')
        .getByRole('button', { name: zh ? '附加到输入框' : 'Attach to message' })
      await attach.waitFor()
      const box = await attach.boundingBox()
      if (!box || box.height > 36) throw new Error(`the Attach button wraps (${box?.height}px tall)`)
      await shot('artifact-card')
    })

    await step('a question to answer', async () => {
      await open('Ask me a question')
      await page.getByText('Which file should the report go in?').waitFor({ timeout: 30_000 })
      await page.getByRole('button', { name: 'report.html' }).click()
      await shot('question')
      const toggle = page.getByTestId('permission-card-toggle')
      await toggle.click()
      await page.getByText('Which file should the report go in?').waitFor({ state: 'hidden' })
      await shot('question-collapsed')
      await toggle.click()
      await page.getByText('Which file should the report go in?').waitFor()
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') throw new Error('the question card did not unfold')
      if ((await page.getByRole('button', { name: 'report.html' }).getAttribute('aria-pressed')) !== 'true')
        throw new Error('folding the question card lost the pick')
    })

    await step('a command to allow', async () => {
      await open('Create a file')
      await page.getByTestId('permission-card').waitFor({ timeout: 30_000 })
      await page.getByTestId('live-row').waitFor()
      await shot('permission')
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
