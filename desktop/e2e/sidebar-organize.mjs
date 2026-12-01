// Organizing the sidebar, as Claude's: by project, in one list, by agent;
// sorted; a section of one's own, a conversation moved into it and out.
//   npm run build && node e2e/sidebar-organize.mjs [en|zh]
import { launch } from './harness.mjs'
import { seedFrame } from './seed-frame.mjs'

function check(ok, what) {
  if (!ok) throw new Error(`sidebar-organize: ${what}`)
  console.log(`  ok  ${what}`)
}

async function pass(lang) {
  const t = await launch({ env: { SOPHON_LANG: lang } })
  const { page } = t
  const T = (en, zh) => (lang === 'zh' ? zh : en)
  const shot = (name) => t.shot(`organize-${lang}-${name}`)
  const sidebar = page.getByTestId('sidebar')
  const organize = async (...path) => {
    await sidebar.getByRole('button', { name: T('Organize sidebar', '整理侧边栏') }).click()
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
    check((await page.getByTestId('project-list').getAttribute('data-organize')) === 'project', 'by project at first, as the NSH app')

    // In one list: every conversation its own row, none grouped under a workspace.
    await organize(T('Organize sidebar', '整理侧边栏'), T('In one list', '单一列表'))
    await page.locator('[data-organize="list"]').waitFor()
    await sidebar.getByText(T('Recents', '最近')).first().waitFor()
    const rows = await sidebar.getByTestId('conversation-row').count()
    check(rows >= 4 && (await sidebar.getByTestId('workspace-row').count()) === 0, `in one list: ${rows} conversations, each on its own`)
    await shot('1-list')

    // By agent: a group per agent.
    await organize(T('Organize sidebar', '整理侧边栏'), T('By agent', '按 Agent'))
    await page.locator('[data-organize="agent"]').waitFor()
    await sidebar.getByRole('button', { name: 'Claude', exact: true }).waitFor()
    check(true, 'by agent: a Claude group')
    await shot('2-by-agent')

    // Sorted by creation.
    await organize(T('Sort by', '排序方式'), T('Date created', '创建时间'))
    const sort = await page.evaluate(() => JSON.parse(localStorage.getItem('sophon.layout') ?? '{}').organize?.sort)
    check(sort === 'created', 'sorted by date created, and kept')

    // A section, and a conversation moved into it.
    await organize(T('Organize sidebar', '整理侧边栏'), T('In one list', '单一列表'))
    await organize(T('New section', '新建分组'))
    await page.getByRole('dialog').locator('input').fill('Later')
    await page.getByRole('dialog').getByRole('button', { name: T('Create', '创建') }).click()
    const section = sidebar.locator('[data-section="Later"]')
    await section.waitFor()
    check((await section.getByTestId('conversation-row').count()) === 0, 'a new section, empty')
    const row = sidebar.getByTestId('conversation-row').filter({ hasText: 'List the files of the login flow' }).first()
    await row.getByRole('button', { name: T('More', '更多') }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('menuitem', { name: T('Move to section', '移到分组') }).focus()
    await page.keyboard.press('ArrowRight')
    await page.getByRole('menuitem', { name: 'Later', exact: true }).click()
    await section.getByText('List the files of the login flow').waitFor()
    check(true, 'moved into the section')
    // Kept by the service: the label every client sees.
    const agents = await t.request('fetch_agents_request', { page: { limit: 50 } })
    const moved = agents.entries.map((e) => e.agent ?? e).find((a) => a.title?.startsWith('List the files of the login flow'))
    check(moved?.labels?.['sophon.section'] === 'Later', 'the section is a label on the conversation, in the service')
    await shot('3-section')

    // By project too, the section stays on top, and the conversation is not in its project twice.
    await organize(T('Organize sidebar', '整理侧边栏'), T('By project', '按项目'))
    await page.locator('[data-organize="project"]').waitFor()
    check((await sidebar.getByText('List the files of the login flow').count()) === 1, 'by project, it is in its section only')
    await shot('4-project-with-section')

    // Out again.
    const inSection = section.getByTestId('conversation-row').first()
    await inSection.getByRole('button', { name: T('More', '更多') }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('menuitem', { name: T('Move to section', '移到分组') }).focus()
    await page.keyboard.press('ArrowRight')
    await page.getByRole('menuitem', { name: T('Remove from section', '移出分组') }).click()
    await section.getByText(T('Move a conversation here from its … menu', '在对话的 … 菜单里把它移到这里')).waitFor()
    check(true, 'taken out of the section')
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
