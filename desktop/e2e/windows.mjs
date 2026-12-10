// A conversation in a window of its own: opened from its row's menu, with a
// ⌘-click on the row and from its title's menu; the window it came from stays
// as it was. The two have the conversation's draft, its queue, the settings
// and the sidebar's arrangement in common, not where they are; what is done
// once for the app (notifications, the queue's sending) is done once.
//   pnpm run build && node e2e/windows.mjs [en|zh]
import { launch } from './harness.mjs'
import { seedFrame } from './seed-frame.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`windows: ${what}`)
  console.log(`  ok  ${what}`)
}

async function pass(lang) {
  const t = await launch({ env: { ARIES_LANG: lang } })
  const { app, page } = t
  const T = (en, zh) => (lang === 'zh' ? zh : en)
  const OPEN = T('Open conversation in new window', '在新窗口中打开对话')
  const shot = (p, name) => p.screenshot({ path: `e2e/shots/windows-${lang}-${name}.png` })
  const main = (fn, arg) => app.evaluate(fn, arg)

  /** The window `open` opens, its conversation on screen. */
  const opened = async (open) => {
    const [other] = await Promise.all([app.waitForEvent('window'), open()])
    other.on('pageerror', (e) => t.errors.push(e.message))
    other.on('console', (m) => m.type() === 'error' && t.errors.push(m.text()))
    await other.emulateMedia({ reducedMotion: 'reduce' })
    await other.getByTestId('title-text').waitFor({ timeout: 30_000 })
    return other
  }
  const title = (p) => p.getByTestId('title-text').innerText()
  const composer = (p) => p.getByTestId('composer')
  const typed = (p) => composer(p).evaluate((el) => el.cmTile?.view?.state.doc.toString() ?? el.innerText)
  const until = async (what, fn, timeout = 30_000) => {
    const end = Date.now() + timeout
    let last
    while (Date.now() < end) {
      last = await fn()
      if (last) return check(true, what)
      await page.waitForTimeout(150)
    }
    check(false, `${what} (${JSON.stringify(last)})`)
  }
  /** The menu bar's item `id`, chosen with `p`'s window in front. */
  const menu = async (p, id) => {
    const window = await app.browserWindow(p)
    await window.evaluate((w, id) => {
      const { BrowserWindow, Menu } = process.mainModule.require('electron')
      const focused = BrowserWindow.getFocusedWindow
      BrowserWindow.getFocusedWindow = () => w
      Menu.getApplicationMenu().getMenuItemById(id).click()
      BrowserWindow.getFocusedWindow = focused
    }, id)
  }

  try {
    const { agents } = await seedFrame(t.request, t.home)
    const FIRST = 'Read the readme and explain the project'
    const OTHER = 'Read the readme of the billing service'
    const row = (p, name) => p.getByTestId('sidebar').locator('[data-testid$="-row"]').filter({ hasText: name }).first()
    await row(page, FIRST).waitFor()

    // Something typed in the conversation, then another one open in the main window.
    await row(page, FIRST).getByRole('button').first().click()
    await until('the conversation open in the main window', async () => (await title(page)) === FIRST)
    await composer(page).fill('A thought half')
    await row(page, OTHER).getByRole('button').first().click()
    await until('another conversation open there', async () => (await title(page)) === OTHER)
    const mainLayout = await page.evaluate(() => localStorage.getItem('aries.layout'))
    const lastOpen = await page.evaluate(() => localStorage.getItem('aries.lastOpen'))

    // Its row's menu: the item before Archive.
    await row(page, FIRST).hover()
    await row(page, FIRST)
      .getByRole('button', { name: T('More', '更多') })
      .click()
    await page.getByRole('menuitem', { name: OPEN }).waitFor()
    await shot(page, '1-row-menu')
    const own = await opened(() => page.getByRole('menuitem', { name: OPEN }).click())
    check((await title(own)) === FIRST, 'the row’s menu opens its conversation in a new window')
    check((await title(page)) === OTHER, 'the window it came from stays as it was')
    check((await own.getByTestId('sidebar').count()) === 0, 'the new window’s sidebar is put away')
    await until('its composer has the keyboard', () =>
      composer(own).evaluate((el) => el.contains(document.activeElement)),
    )
    await until('and what was typed', async () => (await typed(own)) === 'A thought half')
    await until('the window is named after it', async () => (await own.title()) === FIRST)
    check((await page.title()) === 'Aries', 'the main window is Aries')
    await shot(own, '2-window')
    await own.getByTestId('title-menu').click()
    await own.getByTestId('where-menu').waitFor()
    await shot(own, '3-title-menu')
    await own.keyboard.press('Escape')

    // Typed on there: the main window has it too.
    await composer(own).click()
    await own.keyboard.press('Meta+ArrowDown')
    await own.keyboard.type(' finished in the other window', { delay: 5 })
    await row(page, FIRST).getByRole('button').first().click()
    await until(
      'what is typed there is in the main window',
      async () => (await typed(page)) === 'A thought half finished in the other window',
    )
    check((await typed(own)) === 'A thought half finished in the other window', 'and nothing typed was lost')

    // Sent from the new window while the main one is on another conversation: its composer is empty too.
    await row(page, OTHER).getByRole('button').first().click()
    await until('the main window elsewhere', async () => (await title(page)) === OTHER)
    const told = () =>
      main((_e, id) => globalThis.ariesE2E.notifications.filter((n) => n.agentId === id).length, agents.first)
    const toldBefore = await told()
    await composer(own).fill('Tell me a long story.')
    await composer(own).press('Enter')
    await own.locator('[data-prompt]').filter({ hasText: 'Tell me a long story.' }).waitFor()
    await row(page, FIRST).getByRole('button').first().click()
    await page.locator('[data-prompt]').filter({ hasText: 'Tell me a long story.' }).waitFor()
    check((await typed(page)).trim() === '', 'a message sent there leaves the main window’s composer empty')
    await row(page, OTHER).getByRole('button').first().click()
    const status = async (id) => (await t.request('fetch_agent_request', { agentId: id })).agent.status
    await until('the turn ended', async () => (await status(agents.first)) === 'idle', 90_000)

    // In front of someone there: no notification, though the main window is elsewhere.
    await page.waitForTimeout(800)
    check((await told()) === toldBefore, 'a turn that ends in front of someone in that window is not notified')

    // A ⌘-click on a row, and the title's menu by its letter.
    const second = await opened(() =>
      row(page, OTHER)
        .getByRole('button')
        .first()
        .click({ modifiers: ['Meta'] }),
    )
    check((await title(second)) === OTHER, 'a ⌘-click opens a row’s conversation in a new window')
    await second.close()
    const third = await opened(async () => {
      await page.getByTestId('title-menu').click()
      await page.getByTestId('where-menu').waitFor()
      await page.keyboard.press('w')
    })
    check((await title(third)) === OTHER, 'W in the title’s menu too')
    await third.close()
    check(
      (await title(page)) === OTHER && app.windows().length === 2,
      'closed, they are gone, the main window as it was',
    )

    // The menu bar's commands: the window in front.
    await menu(own, 'sidebar.toggle')
    await own.getByTestId('sidebar').waitFor()
    check(await page.getByTestId('sidebar').isVisible(), 'the menu bar’s commands go to the window in front')

    // How the sidebar is arranged and the settings, both windows'; where each is, its own.
    const organize = own
      .getByTestId('sidebar')
      .getByRole('button', { name: T('Organize sidebar', '整理侧边栏') })
      .first()
    await organize.click()
    const entry = own.getByRole('menuitem', { name: T('Organize sidebar', '整理侧边栏') })
    await entry.focus()
    await own.keyboard.press('ArrowRight')
    await own.getByRole('menuitem', { name: T('In one list', '单一列表'), exact: true }).click()
    await page.locator('[data-organize="list"]').waitFor()
    check(true, 'the sidebar arranged in one window is arranged in the other')
    await menu(own, 'settings.open')
    const numbers = (p) => p.locator('main').getByRole('switch', { name: T('Number shortcuts', '数字快捷键') })
    await numbers(own).click()
    await page.keyboard.press('Meta+,')
    await until(
      'a setting changed in one is in the other',
      async () => (await numbers(page).getAttribute('aria-checked')) === 'false',
    )
    await page.keyboard.press('Meta+[')
    await until('the main window back', async () => (await title(page)) === OTHER)
    await menu(own, 'navigate.back')
    await until('the new window back', async () => (await title(own)) === FIRST)
    const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('aries.layout')))
    const before = JSON.parse(mainLayout ?? '{}')
    check(
      kept.sidebarHidden === (before.sidebarHidden ?? false) && kept.explorerOpen === (before.explorerOpen ?? true),
      'the new window’s panels are not kept for the next launch',
    )
    check(
      (await page.evaluate(() => localStorage.getItem('aries.lastOpen'))) === lastOpen,
      'nor the conversation it shows',
    )

    // A message queued there, and the window closed: the main one sends it, once.
    await t.request('set_agent_mode_request', { agentId: agents.first, modeId: 'bypassPermissions' })
    await composer(own).fill('List the files slowly.')
    await composer(own).press('Enter')
    await own.getByRole('button', { name: T('Stop', '停止'), exact: true }).waitFor({ timeout: 30_000 })
    await composer(own).fill('Then say what is there.')
    await own.getByRole('button', { name: T('Send as', '发送方式') }).click()
    await own.getByRole('menuitem', { name: T(/^Queue/, /^排队/) }).click()
    await own.getByTestId('queue').waitFor()
    await shot(own, '4-queued')
    await composer(own).fill('Not sent yet')
    await page.waitForTimeout(300)
    await own.close()
    await row(page, FIRST).getByRole('button').first().click()
    await page.getByTestId('queue').waitFor()
    check((await typed(page)) === 'Not sent yet', 'closing the window loses neither its queue nor its draft')
    await row(page, OTHER).getByRole('button').first().click()
    const prompts = async () => {
      const p = await t.request('fetch_agent_timeline_request', {
        agentId: agents.first,
        direction: 'tail',
        limit: 200,
        projection: 'projected',
      })
      return JSON.stringify(p).split('Then say what is there.').length - 1
    }
    await until('the queued message is sent once the turn ends', async () => (await prompts()) > 0, 90_000)
    await until('its turn ended', async () => (await status(agents.first)) === 'idle', 90_000)
    await row(page, FIRST).getByRole('button').first().click()
    const bubbles = page.locator('[data-prompt]').filter({ hasText: 'Then say what is there.' })
    await bubbles.first().waitFor()
    check((await bubbles.count()) === 1, 'and sent once')
    await until('with that window gone, its turns are notified again', async () => (await told()) > toldBefore)

    if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
    console.log(`windows ${lang}: ok`)
  } catch (error) {
    for (const [i, p] of app.windows().entries()) await shot(p, `failed-${i}`).catch(() => {})
    throw error
  } finally {
    await t.close()
  }
}

for (const lang of process.argv[2] ? [process.argv[2]] : ['en', 'zh']) await pass(lang)
