// Organizing the sidebar, as Claude's: by project, in one list, by agent;
// sorted; by the user's own groups.
//   pnpm run build && node e2e/sidebar-organize.mjs [en|zh]
import { launch } from './harness.mjs'
import { seedFrame } from './seed-frame.mjs'

function check(ok, what) {
  if (!ok) throw new Error(`sidebar-organize: ${what}`)
  console.log(`  ok  ${what}`)
}

async function pass(lang) {
  const t = await launch({ env: { ARIES_LANG: lang } })
  const { page } = t
  const T = (en, zh) => (lang === 'zh' ? zh : en)
  const shot = (name) => t.shot(`organize-${lang}-${name}`)
  const sidebar = page.getByTestId('sidebar')
  const organize = async (...path) => {
    await sidebar
      .getByRole('button', { name: T('Organize sidebar', '整理侧边栏') })
      .first()
      .click()
    for (const [i, item] of path.entries()) {
      // Submenus by the keyboard (→), as one would without a pointer; the last item pressed.
      const entry = page.getByRole('menuitem', { name: item, exact: i === path.length - 1 })
      await entry.waitFor()
      if (i < path.length - 1) {
        await entry.focus()
        await page.keyboard.press('ArrowRight')
      } else await entry.click()
    }
  }
  try {
    await seedFrame(t.request, t.home)
    await sidebar.getByText('Create the invoice notes').waitFor()
    check((await page.getByTestId('project-list').getAttribute('data-organize')) === 'project', 'by project at first')

    // In one list: every conversation its own row, none grouped under a workspace.
    await organize(T('Organize sidebar', '整理侧边栏'), T('In one list', '单一列表'))
    await page.locator('[data-organize="list"]').waitFor()
    await sidebar.getByText(T('Recents', '最近')).first().waitFor()
    const rows = await sidebar.getByTestId('conversation-row').count()
    check(
      rows >= 4 && (await sidebar.getByTestId('workspace-row').count()) === 0,
      `in one list: ${rows} conversations, each on its own`,
    )
    await shot('1-list')

    // By agent: a group per agent.
    await organize(T('Organize sidebar', '整理侧边栏'), T('By agent', '按 Agent'))
    await page.locator('[data-organize="agent"]').waitFor()
    await sidebar.getByRole('button', { name: 'Claude', exact: true }).waitFor()
    check(true, 'by agent: a Claude group')
    await shot('2-by-agent')

    // Sorted by creation.
    await organize(T('Sort by', '排序方式'), T('Date created', '创建时间'))
    const sort = await page.evaluate(() => JSON.parse(localStorage.getItem('aries.layout') ?? '{}').organize?.sort)
    check(sort === 'created', 'sorted by date created, and kept')

    // By the user's own groups: only once turned on in Settings.
    await sidebar
      .getByRole('button', { name: T('Organize sidebar', '整理侧边栏') })
      .first()
      .click()
    const organizeItem = page.getByRole('menuitem', { name: T('Organize sidebar', '整理侧边栏'), exact: true })
    await organizeItem.focus()
    await page.keyboard.press('ArrowRight')
    await page.getByRole('menuitem', { name: T('In one list', '单一列表') }).waitFor()
    check(
      (await page.getByRole('menuitem', { name: T('By group', '按自定义分组') }).count()) === 0,
      'no By group until Custom groups is on',
    )
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('aries.settings') ?? '{}')
      localStorage.setItem('aries.settings', JSON.stringify({ ...s, customGroups: true }))
    })
    await page.reload()
    await sidebar.getByTestId('conversation-row').first().waitFor()

    // A group made by hand, a conversation moved in from its menu.
    await organize(T('Organize sidebar', '整理侧边栏'), T('By group', '按自定义分组'))
    await page.locator('[data-organize="group"]').waitFor()
    await sidebar.getByRole('button', { name: T('New group…', '新建分组…') }).click()
    await page.getByRole('dialog').locator('input').fill('Acme')
    await page.getByRole('button', { name: T('Create', '创建') }).click()
    const acme = sidebar.locator('[data-testid="sidebar-section"][data-group]').filter({ hasText: 'Acme' })
    await acme.getByText('Acme').waitFor()
    check((await acme.getByTestId('conversation-row').count()) === 0, 'a new group, empty')
    const row = sidebar.getByTestId('conversation-row').filter({ hasText: 'Create the invoice notes' }).first()
    await row.click({ button: 'right' })
    const move = page.getByRole('menuitem', { name: T('Move to group', '移到分组') })
    await move.focus()
    await page.keyboard.press('ArrowRight')
    await page.getByRole('menuitem', { name: 'Acme', exact: true }).click()
    await acme.getByText('Create the invoice notes').waitFor()
    check(true, 'moved into Acme')
    // Or dragged onto the group.
    const ungrouped = sidebar.locator('[data-testid="sidebar-section"]:not([data-group])').last()
    const dragged = ungrouped.getByTestId('conversation-row').first()
    const name = (await dragged.innerText()).split('\n')[0].trim()
    await dragged.dragTo(acme.getByRole('button', { name: 'Acme', exact: true }))
    await acme.getByText(name).waitFor()
    check((await acme.getByTestId('conversation-row').count()) === 2, `dragged “${name}” into Acme`)
    // Kept by the service (every client's), not this window: so after a reload.
    await page.reload()
    await acme.getByText('Create the invoice notes').waitFor()
    check(
      (await acme.getByTestId('conversation-row').count()) === 2,
      'kept by the service: Acme still has both after a reload',
    )
    await shot('3-by-group')
    // A second group, dragged by its heading above the first; kept by the service too.
    await sidebar.getByRole('button', { name: T('New group…', '新建分组…') }).click()
    await page.getByRole('dialog').locator('input').fill('Beta')
    await page.getByRole('button', { name: T('Create', '创建') }).click()
    const names = () =>
      sidebar
        .locator('[data-testid="sidebar-section"][data-group]')
        .evaluateAll((els) => els.map((el) => el.querySelector('button')?.getAttribute('aria-label')))
    await sidebar.getByRole('button', { name: 'Beta', exact: true }).waitFor()
    check((await names()).join() === 'Acme,Beta', 'Beta made, after Acme')
    const from = await sidebar.getByRole('button', { name: 'Beta', exact: true }).boundingBox()
    const to = await sidebar.getByRole('button', { name: 'Acme', exact: true }).boundingBox()
    await page.mouse.move(from.x + 20, from.y + from.height / 2)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + 20, from.y + ((to.y - from.y) * i) / 10)
    await page.mouse.move(from.x + 20, to.y)
    await page.mouse.up()
    await page.waitForFunction(() => {
      const els = document.querySelectorAll('[data-testid="sidebar-section"][data-group] button')
      return (
        [...els]
          .map((b) => b.getAttribute('aria-label'))
          .filter((n) => n === 'Acme' || n === 'Beta')
          .join() === 'Beta,Acme'
      )
    })
    check(true, 'Beta dragged above Acme')
    await page.reload()
    await sidebar.getByRole('button', { name: 'Beta', exact: true }).waitFor()
    check((await names()).join() === 'Beta,Acme', 'the order kept by the service after a reload')
    // One who had groups before the setting (off, never on here): it comes on by itself, once.
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('aries.settings') ?? '{}')
      localStorage.setItem('aries.settings', JSON.stringify({ ...s, customGroups: false }))
      localStorage.removeItem('aries.custom-groups-kept')
      const l = JSON.parse(localStorage.getItem('aries.layout') ?? '{}')
      localStorage.setItem('aries.layout', JSON.stringify({ ...l, organize: { ...l.organize, mode: 'project' } }))
    })
    await page.reload()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('aries.settings') ?? '{}').customGroups === true)
    check(true, 'with groups already, Custom groups comes on by itself')
    if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
    console.log(`sidebar-organize ${lang}: ok`)
  } catch (error) {
    await shot('failed').catch(() => {})
    throw error
  } finally {
    await t.close()
  }
}

for (const lang of process.argv[2] ? [process.argv[2]] : ['en', 'zh']) await pass(lang)
