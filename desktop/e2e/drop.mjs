// Files dragged over the window: the main area marked as a place to drop
// them; let go on the composer's text or on the empty middle of the page,
// they attach to the composer on screen.
//   pnpm run build && node e2e/drop.mjs
import { launch } from './harness.mjs'

const t = await launch({ env: { ARIES_LANG: 'zh' } })
const { page } = t
const fail = (m) => {
  throw new Error(m)
}
try {
  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()
  const box = page.locator('.cm-content').first()
  await box.waitFor()

  const drag = (selector, type, name) =>
    page.evaluate(
      ([selector, type, name]) => {
        const dt = new DataTransfer()
        dt.items.add(new File(['hello'], name, { type: 'text/plain' }))
        const el = selector ? document.querySelector(selector) : document.querySelector('main')
        const r = el.getBoundingClientRect()
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
          }),
        )
      },
      [selector, type, name],
    )

  await drag(null, 'dragenter', 'a.txt')
  await page.getByTestId('drop-overlay').waitFor()
  await t.shot('drop-overlay')

  // Let go on the composer's text.
  await drag('.cm-content', 'dragover', 'on-text.txt')
  await drag('.cm-content', 'drop', 'on-text.txt')
  if (await page.getByTestId('drop-overlay').count()) fail('overlay stays after the drop')
  await page.getByText('on-text.txt').first().waitFor({ timeout: 5000 })

  // Let go in the empty middle of the page.
  await drag(null, 'dragenter', 'in-middle.txt')
  await drag(null, 'drop', 'in-middle.txt')
  await page.getByText('in-middle.txt').first().waitFor({ timeout: 5000 })
  await t.shot('drop-attached')
  if ((await box.innerText()).includes('hello')) fail('the file was read into the text')
  console.log('ok')
} finally {
  await t.close()
}
