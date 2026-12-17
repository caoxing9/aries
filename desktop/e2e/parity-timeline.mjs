// The conversation: a finished turn of every kind
// of step folded into one line and opened, a call's detail, a thought, the
// changes and made-file cards, the actions under a message and a reply, a
// note on a reply, the question and permission cards, the browser beside
// the conversation and the Artifacts page; in English, then in Chinese.
// Screenshots go to e2e/shots/parity-timeline-<lang>-*.png.
//   pnpm run build && node e2e/parity-timeline.mjs
import { launch } from './harness.mjs'
import { seed } from './timeline-seed.mjs'

for (const lang of ['en', 'zh']) {
  const zh = lang === 'zh'
  const t = await launch({ env: { ARIES_LANG: lang } })
  const { page } = t
  let n = 0
  const shot = (name) => t.shot(`parity-timeline-${lang}-${String(++n).padStart(2, '0')}-${name}`)
  const step = async (name, fn) => {
    const started = Date.now()
    process.stdout.write(`[${lang}] ${name}… `)
    await fn()
    console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`)
  }
  // A conversation, by its row in the sidebar.
  const open = async (title) => {
    await page.getByTestId('sidebar').getByText(title, { exact: true }).first().click()
    await page.getByTestId('timeline').waitFor()
    await page.waitForTimeout(800)
  }
  try {
    await step('seed the conversations', async () => {
      await seed(t.request, t.project)
    })

    await step('a finished turn, folded', async () => {
      await open('Tour the timeline')
      await page
        .getByText(zh ? /运行了 3 条命令/ : /Ran 3 commands/)
        .first()
        .waitFor({ timeout: 20_000 })
      // Folded until pressed: then its files.
      await page.getByText(zh ? '改动了 1 个文件' : 'Changed 1 file').click()
      await page.getByText('report.html').first().waitFor()
      await shot('turn')
    })

    await step('its work opened, a call and a thought', async () => {
      await page
        .getByText(zh ? /运行了 3 条命令/ : /Ran 3 commands/)
        .first()
        .click()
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
      // The words chosen as a drag would: then the pointer let go over them.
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
      // From the explorer's "+" (the browser is open in it already).
      await page
        .getByRole('button', { name: zh ? '打开面板' : 'Open a panel' })
        .first()
        .click()
      await page.getByRole('menuitem', { name: zh ? '产物' : 'Artifacts' }).click()
      await page.getByTestId('artifacts-panel').waitFor()
      await page.waitForTimeout(1500)
      await shot('artifacts')
      // A file pressed in the list opens large, over the window; Escape closes it, and its card stays in the
      // narrow panel: each button's label on one line.
      await page.getByTestId('artifacts-panel').getByText('README.md').first().click()
      const viewer = page.getByTestId('artifacts-viewer')
      await viewer.waitFor()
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
      // Folded down to its title row, the pick kept; unfolded, still there.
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
