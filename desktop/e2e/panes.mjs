// The panes' edges (react-resizable-panels) and the projects' order
// (dnd-kit): dragged and by the keyboard, kept, folded away by a drag.
//   npm run build && node e2e/panes.mjs
import { launch } from './harness.mjs'
import { seedFrame } from './seed-frame.mjs'

function check(ok, what) {
  if (!ok) throw new Error(`panes: ${what}`)
  console.log(`  ok  ${what}`)
}

const t = await launch({ width: 1400, height: 860 })
const { page } = t
const layout = () => page.evaluate(() => JSON.parse(localStorage.getItem('sophon.layout') ?? '{}'))
const width = async (testId) => (await page.getByTestId(testId).boundingBox())?.width ?? 0
const centre = async (locator) => {
  const b = await locator.boundingBox()
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}
async function drag(locator, dx, dy = 0) {
  const from = await centre(locator)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 5 })
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 5 })
  await page.mouse.up()
  await page.waitForTimeout(200)
}

try {
  await seedFrame(t.request, t.home)
  const sidebar = page.getByTestId('sidebar')
  await sidebar.getByText('Create the invoice notes').waitFor()

  // The sidebar's edge: dragged wider, kept.
  const edge = page.getByTestId('sidebar-edge')
  const before = await width('sidebar')
  await drag(edge, 80)
  const wider = await width('sidebar')
  check(wider > before + 60, `the sidebar dragged wider (${Math.round(before)} → ${Math.round(wider)}px)`)
  check(Math.abs((await layout()).sidebarWidth - wider) < 3, 'its width is kept')

  // By the keyboard: the edge focused, an arrow narrows it.
  await edge.focus()
  await page.keyboard.press('ArrowLeft')
  await page.waitForTimeout(150)
  check((await width('sidebar')) < wider, 'the arrow keys resize it')
  check((await layout()).sidebarWidth < wider, 'and that width is kept')

  // Dragged far in: it folds away; ⌘B brings it back as wide as it was.
  const kept = (await layout()).sidebarWidth
  await drag(edge, -400)
  await page.locator('aside').waitFor({ state: 'detached' })
  check(true, 'dragged past its least, the sidebar folds away')
  await page.keyboard.press('Meta+b')
  await page.locator('aside').waitFor()
  await page.waitForTimeout(200)
  check(Math.abs((await width('sidebar')) - kept) < 4, `⌘B brings it back at ${kept}px`)

  // A conversation with the explorer: its edge narrows it; dragged far out, it folds away.
  await sidebar.getByText('Read the readme again, in short').click()
  await page.getByTestId('explorer').waitFor()
  const explorerBefore = await width('explorer')
  await drag(page.getByTestId('explorer-edge'), 60)
  check((await width('explorer')) < explorerBefore - 40, 'the explorer dragged narrower')
  await drag(page.getByTestId('explorer-edge'), 500)
  await page.getByTestId('explorer').waitFor({ state: 'detached' })
  check(!(await layout()).explorerOpen, 'dragged past its least, the explorer folds away')

  // The terminal under it: dragged taller.
  await page.keyboard.press('Meta+j')
  const bottomEdge = page.getByTestId('bottom-edge')
  await bottomEdge.waitFor()
  // Opened, it settles at its height a frame later.
  await page.waitForFunction(() => (document.querySelector('[data-testid="bottom-pane"]')?.getBoundingClientRect().height ?? 0) > 100)
  await page.waitForTimeout(200)
  const heightBefore = (await layout()).bottomHeight
  await drag(bottomEdge, 0, -100)
  check((await layout()).bottomHeight > heightBefore + 60, 'the terminal dragged taller')
  await page.keyboard.press('Meta+j')

  // The projects' order: the first dragged under the second.
  const rows = page.locator('[data-project-row]')
  const order = () => rows.evaluateAll((all) => all.map((r) => r.textContent?.trim()))
  const first = await order()
  const [top, next] = first
  const header = (name) => rows.filter({ hasText: name }).getByRole('button', { name, exact: true })
  const unfolded = await header(top).getAttribute('aria-expanded')
  const from = await centre(header(top))
  const nextGroup = await page.locator(`[data-project="${await rows.filter({ hasText: next }).getAttribute('data-project-row')}"]`).boundingBox()
  await drag(header(top), 0, nextGroup.y + nextGroup.height - from.y)
  const second = await order()
  check(second.indexOf(top) > second.indexOf(next), `${top} dragged under ${next}: ${second.join(', ')}`)
  check((await layout()).projectOrder?.length >= 2, 'the order is kept')
  check((await header(top).getAttribute('aria-expanded')) === unfolded, 'the drag did not fold the project')

  // By the keyboard: Space picks it up, ↑ moves it, Space puts it down.
  await header(top).focus()
  await page.keyboard.press('Space')
  await page.waitForTimeout(100)
  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(100)
  await page.keyboard.press('Space')
  await page.waitForTimeout(300)
  const third = await order()
  check(third.indexOf(top) < third.indexOf(next), `moved back by the keyboard: ${third.join(', ')}`)

  // A press without a drag still folds and unfolds it.
  const expanded = () => header(top).getAttribute('aria-expanded')
  const was = await expanded()
  await header(top).click()
  await page.waitForFunction(([n, w]) => document.querySelector(`[aria-label="${n}"][role="button"]`)?.getAttribute('aria-expanded') !== w, [top, was])
  await header(top).click()
  check((await expanded()) === was, 'a press folds and unfolds a project')
  await t.shot('panes')
  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('panes: ok')
} finally {
  await t.close()
}
