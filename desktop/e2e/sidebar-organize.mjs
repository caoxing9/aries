// Organizing the sidebar, as Claude's: by project, in one list, by agent;
// sorted.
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

    // No sections of one's own (Claude has none): the organize menu has no New section.
    await sidebar
      .getByRole('button', { name: T('Organize sidebar', '整理侧边栏') })
      .first()
      .click()
    await page.getByRole('menuitem', { name: T('Sort by', '排序方式') }).waitFor()
    check(
      (await page.getByRole('menuitem', { name: T('New section', '新建分组') }).count()) === 0,
      'no New section in the organize menu',
    )
    await page.keyboard.press('Escape')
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
