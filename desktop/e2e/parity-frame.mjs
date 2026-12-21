// The frame, in English and in Chinese: the sidebar
// (host line and its menu, the pinned, projects and their rows with every
// mark, the foot and its "…"), Home opening the new conversation, a
// workspace's header beside the explorer and its launcher, the explorer's
// tabs and "+", a project's new conversation and its draft row, archiving
// with Undo, the sidebar folded and back, the report-an-issue form, ⌘Q's
// hint, ⌘1–9, the language applied app-wide, the Mac kept awake.
//   pnpm run build && node e2e/parity-frame.mjs
import { launch } from './harness.mjs'
import { seedFrame } from './seed-frame.mjs'

// A row's actions show under the pointer and while the keyboard is on the row.
// The test reaches them by the keyboard: the window's real pointer (wherever
// the Mac's cursor is) moves the page's hover too, and can take a synthetic
// hover away mid-step.
const reveal = async (button) => {
  await button.focus()
  await button.page().waitForTimeout(150)
}

const check = (ok, what) => {
  if (!ok) throw new Error(`parity-frame: ${what}`)
  console.log(`  ok  ${what}`)
}

async function pass(lang) {
  const zh = lang === 'zh'
  const T = (en, cn) => (zh ? cn : en)
  const t = await launch({ env: { ARIES_LANG: lang } })
  const { page, app } = t
  const shot = (name) => t.shot(`parity-frame-${lang}-${name}`)
  const sidebar = page.getByTestId('sidebar')
  try {
    // A flat stand-in for the window's material (macOS draws it behind the page).
    await page.addStyleTag({
      content:
        'html.vibrant body{background:#f3f1ea}@media (prefers-color-scheme: dark){html.vibrant body{background:#1f1e1d}}',
    })
    const seeded = await seedFrame(t.request, t.home)

    // Home: the new conversation opens by itself once the lists are known.
    await page
      .getByTestId('new-workspace')
      .waitFor()
      .catch(async (error) => {
        const where = await page.evaluate(() => document.querySelector('main')?.innerText.slice(0, 200))
        throw new Error(
          `the new workspace screen did not open; the main surface shows: ${JSON.stringify(where)}\n${error.message}`,
        )
      })
    await sidebar.getByText('Create the invoice notes').waitFor()
    await page.waitForTimeout(600)
    await shot('01-start')
    check(await page.getByTestId('start-projects').isVisible(), 'the new workspace screen opened by itself')
    check((await sidebar.getByText(T('Pinned', '已置顶')).count()) === 1, 'the pinned section')
    check(
      (await sidebar.getByTestId('conversation-row').count()) === 2,
      "proj-a's folder shows its two conversations as rows",
    )
    check(
      await sidebar.locator('[data-status="needs-you"]').first().isVisible(),
      'the conversation waiting for a permission has its hand',
    )
    check(
      (await sidebar.getByText('notes', { exact: true }).count()) === 1,
      'a project with nothing in it shows its row alone',
    )
    for (const label of [
      T('Settings', '设置'),
      T('Usage', '用量'),
      T('Archive', '归档'),
      T('More', '更多'),
      T('New', '新建'),
    ]) {
      check(
        (await sidebar.getByRole('button', { name: label, exact: true }).count()) >= 1,
        `the sidebar has "${label}"`,
      )
    }

    // The foot's "…".
    await page
      .getByTestId('sidebar-footer')
      .getByRole('button', { name: T('More', '更多') })
      .click()
    await page.getByRole('menuitem', { name: T('Feedback', '反馈') }).waitFor()
    await shot('02-more-menu')
    await page.keyboard.press('Escape')

    // The host line's menu.
    await page.getByTestId('host-line').click()
    await page.getByRole('menuitem', { name: T('Add host…', '添加主机…') }).waitFor()
    await shot('03-host-menu')
    await page.keyboard.press('Escape')

    // A project's menu.
    const projectRow = page.locator('[data-project-row]').first()
    await projectRow.hover()
    const actions = projectRow.getByRole('button', { name: T('Project actions', '项目操作') })
    await reveal(actions)
    await actions.press('Enter')
    await page.getByRole('menuitem', { name: T('Remove from Aries', '从 Aries 中移除') }).waitFor()
    await shot('04-project-menu')
    await page.keyboard.press('Escape')

    // A workspace: its header beside the explorer's launcher.
    await sidebar.getByText('Read the readme of the billing service').click()
    await page.getByTestId('workspace-header').waitFor()
    await page.getByTestId('explorer-launcher').waitFor()
    await page.waitForTimeout(800)
    await shot('05-workspace')
    check(
      (await page.getByTestId('workspace-header').innerText()).includes('Read the readme of the billing service'),
      'the header names the open conversation, as its row does',
    )
    check(
      await page
        .getByTestId('explorer-launcher')
        .getByRole('button', { name: T('Changes', '更改') })
        .isVisible(),
      'the launcher lists Changes',
    )

    // A row under the pointer: its pin, archive and "…" in place of its mark.
    const row = sidebar.getByTestId('workspace-row').filter({ hasText: 'List the files of the login flow' })
    await row.hover()
    const more = row.getByRole('button', { name: T('More', '更多') })
    await reveal(more)
    await shot('06-row-hover')
    const shown = await more.evaluate(
      (b) => b.parentElement.getBoundingClientRect().width > 40 && getComputedStyle(b.parentElement).opacity === '1',
    )
    check(shown, 'a row shows its pin, archive and "…" (under the pointer, or with the keyboard on it)')
    await more.press('Enter')
    await page.getByRole('menuitem', { name: T('Archive workspace', '归档对话') }).waitFor()
    await shot('07-row-menu')
    const fromMore = await page.getByRole('menuitem').allInnerTexts()
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'detached' })

    // A right-click on a row: the same menu, at the pointer; the row is not opened by it.
    const openBefore = await sidebar.locator('[data-selected]').innerText()
    const at = await row.boundingBox()
    await row.click({ button: 'right', position: { x: 60, y: 16 } })
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await shot('07b-row-right-click')
    check(
      JSON.stringify(await page.getByRole('menuitem').allInnerTexts()) === JSON.stringify(fromMore),
      'a right-click on a row opens the menu its "…" does',
    )
    const where = await menu.boundingBox()
    check(Math.abs(where.x - (at.x + 60)) < 12 && where.y >= at.y, 'the right-click menu opens at the pointer')
    check(
      (await sidebar.locator('[data-selected]').innerText()) === openBefore,
      'a right-click leaves the open row open',
    )
    await page.getByRole('menuitem', { name: T('Rename', '重命名') }).click()
    await page.getByRole('dialog').getByRole('textbox').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    // A double-click on a row's title: a field in its place; Return keeps the name, Escape leaves it.
    const titled = (name) => sidebar.getByTestId('workspace-row').filter({ hasText: name })
    const field = sidebar.getByTestId('row-title-field')
    await titled('List the files of the login flow').getByText('List the files of the login flow').dblclick()
    await field.waitFor()
    check(
      (await field.evaluate((f) => f.value.slice(f.selectionStart, f.selectionEnd))) ===
        'List the files of the login flow',
      'a double-click on a row opens its title, all of it chosen, to be typed over',
    )
    await field.fill('Renamed from the sidebar')
    await shot('07c-row-rename')
    await field.press('Enter')
    await titled('Renamed from the sidebar').waitFor()
    await titled('Renamed from the sidebar').getByText('Renamed from the sidebar').dblclick()
    await field.fill('Left as it was')
    await field.press('Escape')
    await field.waitFor({ state: 'detached' })
    check((await titled('Left as it was').count()) === 0, 'Escape leaves the title as it was')
    // Its name back, for the steps that look for it.
    await titled('Renamed from the sidebar').getByText('Renamed from the sidebar').dblclick()
    await field.fill('List the files of the login flow')
    await field.press('Enter')
    await titled('List the files of the login flow').waitFor()
    // A conversation's own row (its workspace has several) has it too.
    await sidebar.getByTestId('conversation-row').first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: T('Archive', '归档'), exact: true }).waitFor()
    // What both rows have, in the same places; a workspace's own items between; the archive last in both.
    const ofConversation = await page.getByRole('menuitem').allInnerTexts()
    const shared = ofConversation.slice(0, -1)
    check(
      JSON.stringify(fromMore.slice(0, shared.length)) === JSON.stringify(shared) &&
        ofConversation.at(-1) === T('Archive', '归档') &&
        fromMore.at(-1) === T('Archive workspace', '归档对话'),
      `a conversation's row and a workspace's have their items in the same order: ${ofConversation.join(' · ')} / ${fromMore.join(' · ')}`.replace(
        /\n/g,
        ' ',
      ),
    )
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'detached' })

    // A project's +: a new conversation in it, its draft row first in its list.
    const billing = page.locator('[data-project-row]').filter({ hasText: 'billing-api' })
    await billing.hover()
    const plus = billing.getByRole('button', { name: T('New workspace in project', '在此项目中新对话') })
    await reveal(plus)
    await plus.press('Enter')
    // As Claude's: the new conversation page, that project chosen.
    await page.getByTestId('new-workspace').waitFor()
    await page.getByTestId('draft-row').waitFor()
    check(
      (await page.getByTestId('project-picker').innerText()).includes('billing-api'),
      "the project's + opens a new conversation with the project chosen",
    )
    await shot('08-project-chat')
    // The sidebar's New (no + over the projects since that strip went): the new conversation page too, no dialog.
    await sidebar.getByRole('button', { name: T('New', '新建'), exact: true }).click()
    await page.getByTestId('new-workspace').getByText(T('New conversation', '新对话'), { exact: true }).waitFor()
    check(
      (await page.getByRole('dialog').count()) === 0,
      "the sidebar's New opens the new conversation page, not a dialog",
    )

    await sidebar.getByRole('button', { name: T('New', '新建'), exact: true }).click()
    await page.getByTestId('new-workspace').waitFor()
    await shot('09-new-workspace')
    // A worktree: no branch to pick or name to type (the service names the branch, as Claude does).
    const worktree = page.getByTestId('new-workspace').getByRole('checkbox', { name: 'Worktree' })
    await worktree.click()
    // As Claude's, no branch to pick: the worktree starts from the project's.
    check(
      (await page
        .getByTestId('new-workspace-where')
        .getByRole('button', { name: T('Start from', '起始分支') })
        .count()) === 0,
      'no branch to start from to pick',
    )
    check(
      (await page.getByPlaceholder(T('New branch (optional)', '新分支（可选）')).count()) === 0,
      'a new worktree asks for no branch name',
    )
    const picker = await page.getByTestId('project-picker').boundingBox()
    const box = await worktree.boundingBox()
    check(
      Math.abs(picker.y + picker.height / 2 - (box.y + box.height / 2)) < 8,
      'the computer, the folder and Worktree on one row under the composer',
    )
    await shot('09b-new-worktree')
    await worktree.click()

    // ⌘B folds the sidebar; the toggle stays beside the traffic lights.
    await page.keyboard.press('Meta+b')
    await sidebar.waitFor({ state: 'detached' })
    await shot('10-sidebar-hidden')
    await page.keyboard.press('Meta+b')
    await sidebar.waitFor()

    // The explorer put away and back; a panel opened as a tab.
    await sidebar.getByTestId('conversation-row').first().click()
    await page
      .getByTestId('explorer')
      .getByRole('button', { name: T('Toggle explorer', '切换资源面板') })
      .click()
    await page.getByTestId('explorer').waitFor({ state: 'detached' })
    await shot('11-explorer-closed')
    await page
      .getByTestId('workspace-header')
      .getByRole('button', { name: T('Toggle explorer', '切换资源面板') })
      .click()
    await page
      .getByTestId('explorer')
      .getByRole('button', { name: T('Open a panel', '打开面板') })
      .click()
    await page.getByRole('menuitem').first().waitFor()
    await shot('12-panel-menu')
    await page.keyboard.press('Escape')
    await page
      .getByTestId('explorer-launcher')
      .getByRole('button', { name: T('Changes', '更改') })
      .click()
    await page.locator('[data-panel="changes"]').waitFor()
    await page.waitForTimeout(500)
    await shot('13-explorer-tabs')
    await page
      .getByTestId('explorer')
      .getByRole('button', { name: T('Close', '关闭') })
      .first()
      .click()
    await page.getByTestId('explorer').waitFor({ state: 'detached' })

    await sidebar.getByText('Create the invoice notes').click()
    await page.waitForTimeout(800)
    await shot('14-needs-you')

    // Report an issue (never submitted here).
    await page
      .getByTestId('sidebar-footer')
      .getByRole('button', { name: T('More', '更多') })
      .click()
    await page.getByRole('menuitem', { name: T('Feedback', '反馈') }).click()
    await page.getByTestId('report-issue').waitFor()
    await shot('15-feedback')
    await page.keyboard.press('Escape')

    // Archiving a workspace: asked first, then a notice with Undo.
    const tree = sidebar.getByTestId('workspace-row').filter({ hasText: 'List the files of the login flow' })
    await tree.hover()
    const archive = tree.getByRole('button', { name: T('Archive', '归档'), exact: true })
    await reveal(archive)
    await archive.press('Enter')
    await page
      .getByRole('dialog')
      .getByRole('button', { name: T('Archive', '归档'), exact: true })
      .click()
    await page.getByTestId('notice').waitFor()
    await tree.waitFor({ state: 'detached' })
    await shot('16-archived-notice')
    await page
      .getByTestId('notice')
      .getByRole('button', { name: T('Undo', '撤销') })
      .click()
    await tree.waitFor({ timeout: 20_000 })
    check(true, 'archiving says so with Undo, and Undo brings it back')

    // ⌘ held: the rows' numbers; ⌘2 opens the second.
    await page.keyboard.down('Meta')
    await page.waitForTimeout(200)
    await shot('17-number-badges')
    await page.keyboard.up('Meta')
    await page.keyboard.press('Meta+1')
    await page.waitForTimeout(300)
    check(
      (await sidebar.locator('[data-selected]').first().innerText()).includes('Read the readme of the billing service'),
      '⌘1 opens the first row',
    )

    // A prompt link: a draft in the open workspace, never sent.
    await app.evaluate(({ app }) =>
      app.emit('open-url', { preventDefault() {} }, 'aries://prompt?text=Summarize%20the%20README&workspace=nope'),
    )
    await page
      .getByText(T('Opened a prompt link as a draft. Review it, then send', '已把提示词链接打开为草稿，请检查后再发送'))
      .waitFor()
    // The draft's text comes into the editor a moment after the notice.
    let drafted = ''
    for (let i = 0; i < 30 && drafted !== 'Summarize the README'; i++) {
      drafted = (
        await page
          .getByRole('textbox', { name: T('Message', '消息') })
          .first()
          .innerText()
      ).trim()
      if (drafted !== 'Summarize the README') await page.waitForTimeout(100)
    }
    check(drafted === 'Summarize the README', 'a prompt link opens as a draft, not sent')
    await shot('19-prompt-link')

    // ⌘Q asks twice: the first press shows the hint.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu', 'app.quit'))
    await page.getByText(T('Press ⌘Q again to quit Aries', '再按一次 ⌘Q 退出 Aries')).waitFor()
    await shot('18-quit-hint')

    if (lang === 'en') {
      // Awake while an agent runs (one waits for a permission now), as the setting says; asleep once none does.
      const awake = () => app.evaluate(() => globalThis.ariesAwake?.() ?? null)
      const until = async (want) => {
        let now
        for (let i = 0; i < 60; i++) {
          now = await awake()
          if (want(now)) return now
          await page.waitForTimeout(250)
        }
        return now
      }
      const held = await until((v) => !!v)
      check(held && held.display === false, 'the Mac is held awake (idle sleep, the display free) while an agent runs')
      await t.request('cancel_agent_request', { agentId: seeded.agents.asks })
      check((await until((v) => v === null)) === null, 'nothing holds the Mac awake once no agent runs')
    }

    if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
    console.log(`parity-frame ${lang}: ok`)
  } catch (error) {
    await shot('failed').catch(() => {})
    throw error
  } finally {
    await t.close()
  }
}

// `node e2e/parity-frame.mjs zh`: one language only.
for (const lang of process.argv[2] ? [process.argv[2]] : ['en', 'zh']) await pass(lang)
