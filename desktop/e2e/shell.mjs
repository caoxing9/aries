// The native shell: the translucent sidebar and the controls beside the
// traffic lights, back and forward, the menu's commands, notifications and
// the Dock's badge, `aries://` links, the appearance, diagnostics, the
// update button, and the window's place kept.
//   pnpm run build && node e2e/shell.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const shots = join(dirname(fileURLToPath(import.meta.url)), 'shots')

const t = await launch()
const { app, page } = t
const check = (ok, what) => {
  if (!ok) throw new Error(`shell: ${what}`)
  console.log(`  ok  ${what}`)
}
const main = (fn, arg) => app.evaluate(fn, arg)
const send = (channel, value) =>
  main(({ BrowserWindow }, [c, v]) => BrowserWindow.getAllWindows()[0].webContents.send(c, v), [channel, value])
const notifications = () => main(() => globalThis.ariesE2E.notifications.map((n) => ({ ...n })))

/** The window as macOS draws it (material, traffic lights), when this process may record the screen. */
async function nativeShot(name) {
  const source = await main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMediaSourceId())
  const id = /^window:(\d+):/.exec(source)?.[1]
  const path = join(shots, `${name}.png`)
  try {
    execFileSync('screencapture', ['-x', '-o', `-l${id}`, path], { stdio: 'ignore', timeout: 10_000 })
    console.log(`  ..  native screenshot ${path}`)
  } catch {
    console.log('  ..  no native screenshot (screen recording not allowed here)')
  }
}

try {
  // A page screenshot does not hold the window's material (macOS draws it
  // behind the page): a flat stand-in of its colour, for the shots only.
  await page.addStyleTag({
    content:
      'html.vibrant body{background:#e9e7e4}@media (prefers-color-scheme: dark){html.vibrant body{background:#2a2928}}',
  })
  await t.request('project.add.request', { cwd: t.project })
  await page.getByText('proj-a').first().waitFor()

  // The chrome.
  check(
    await page.evaluate(() => document.documentElement.classList.contains('vibrant')),
    'the page is translucent on macOS',
  )
  const menu = await main(({ Menu }) => Menu.getApplicationMenu().items.map((i) => i.label))
  check(
    ['File', 'Edit', 'View', 'Window', 'Help'].every((l) => menu.includes(l)),
    `menu bar: ${menu.join(', ')}`,
  )
  const controls = page.getByTestId('titlebar-controls')
  const lights = await main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getWindowButtonPosition?.())
  check(!lights || (lights.x === 10 && lights.y === 14), `traffic lights at ${JSON.stringify(lights)}`)
  const box = await controls.boundingBox()
  check(
    box && box.x >= 76 && box.y < 16,
    `the sidebar toggle at the sidebar's edge, clear of the traffic lights, at ${box?.x},${box?.y}`,
  )
  await t.shot('shell-1-home')
  await nativeShot('shell-1-native')

  // A conversation that will ask for permission, then left for another view.
  await page.locator('main').getByRole('button', { name: 'Mode', exact: true }).first().click()
  await page.getByRole('menuitem', { name: /Always Ask/ }).click()
  const prompt = page.getByPlaceholder('What should the agent do?')
  await prompt.fill('Create a notes file here, then list the files.')
  await prompt.press('Enter')
  // Open, not only starting (which has a header too): one that opens after New is pressed takes its place.
  await page.getByTestId('title-menu').waitFor({ timeout: 30_000 })
  await page.getByRole('button', { name: 'New', exact: true }).first().click()
  await page.getByPlaceholder('What should the agent do?').waitFor()

  // Not the open agent: a notification that it needs you, and the badge.
  let asked
  for (let i = 0; i < 120 && !asked; i++) {
    asked = (await notifications()).find((n) => /permission/i.test(n.body ?? ''))
    if (!asked) await page.waitForTimeout(500)
  }
  check(asked, `notified: "${asked?.title}" — ${asked?.body?.replace(/\n/g, ' / ')}`)
  check((await main(({ app }) => app.getBadgeCount())) === 1, 'the Dock badge counts the agent waiting')

  // Back returns to the conversation; forward to the new workspace view (⌘[ and ⌘]: there are no buttons for them).
  await send('menu', 'navigate.back')
  await page
    .getByRole('button', { name: /^Allow$/ })
    .first()
    .waitFor({ timeout: 10_000 })
  check(true, 'Back returns to the conversation')
  await send('menu', 'navigate.forward')
  await page.getByPlaceholder('What should the agent do?').waitFor()
  check(true, 'Forward goes to the new workspace view again')
  await send('menu', 'navigate.back')
  await page
    .getByRole('button', { name: /^Allow$/ })
    .first()
    .waitFor({ timeout: 10_000 })
  check(true, 'View › Back from the menu')
  await send('menu', 'workspace.new')
  await page.getByPlaceholder('What should the agent do?').waitFor()
  check(true, 'File › New Workspace from the menu')

  // Clicking the notification brings the agent back.
  await main((_electron, id) => globalThis.ariesE2E.openFromNotification(id), asked.agentId)
  const allow = page.getByRole('button', { name: /^Allow$/ }).first()
  await allow.waitFor({ timeout: 10_000 })
  check(true, 'the notification opens its agent')
  await allow.click()

  // Away again while it finishes (Aries not the app in front): a second notification, and no badge.
  await send('menu', 'workspace.new')
  await page.evaluate(() => {
    document.hasFocus = () => false
  })
  let finished
  for (let i = 0; i < 120 && !finished; i++) {
    finished = (await notifications()).find((n) => (n.body ?? '').startsWith('Finished'))
    if (!finished) await page.waitForTimeout(500)
  }
  check(finished, `notified: "${finished?.title}" — ${finished?.body}`)
  check((await main(({ app }) => app.getBadgeCount())) === 0, 'the badge is gone')

  // A link: aries://agent/<id> opens it.
  await main(({ app }, id) => app.emit('open-url', { preventDefault() {} }, `aries://agent/${id}`), finished.agentId)
  await page.getByText('What is here').waitFor({ timeout: 10_000 })
  check(true, 'aries://agent/<id> opens the agent')

  // The sidebar hidden from the menu: the header leaves room for the traffic lights.
  await send('menu', 'sidebar.toggle')
  await page.locator('aside').waitFor({ state: 'detached' })
  // The header takes its new inset in the render after the sidebar goes.
  let inset = 0
  for (let i = 0; i < 30 && inset < 110; i++) {
    inset = await page.locator('main header').evaluate((h) => parseFloat(getComputedStyle(h).paddingLeft))
    if (inset < 110) await page.waitForTimeout(100)
  }
  check(inset >= 110, `with the sidebar hidden the header starts at ${inset}px`)
  await t.shot('shell-2-sidebar-hidden')
  await nativeShot('shell-2-native')
  // In full screen there are no traffic lights: the controls go to the edge, the header with them.
  await send('window:state', { fullScreen: true, focused: true })
  await page.waitForTimeout(100)
  const insetFull = await page.locator('main header').evaluate((h) => parseFloat(getComputedStyle(h).paddingLeft))
  check(inset - insetFull >= 60, `in full screen it starts at ${insetFull}px, ${inset - insetFull}px sooner`)
  await t.shot('shell-3-fullscreen')
  await send('window:state', { fullScreen: false, focused: true })
  await send('menu', 'sidebar.toggle')
  await page.locator('aside').waitFor()

  // Dark, then light. (Playwright emulates a light scheme unless told not to.)
  await page.emulateMedia({ colorScheme: null })
  await page.evaluate(() => window.aries.setAppearance('dark'))
  await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches)
  check(true, 'dark appearance reaches prefers-color-scheme')
  await t.shot('shell-4-dark')
  await nativeShot('shell-4-native-dark')
  await page.evaluate(() => window.aries.setAppearance('light'))
  await page.waitForFunction(() => !matchMedia('(prefers-color-scheme: dark)').matches)

  // An update ready: the sidebar's button.
  check((await page.evaluate(() => window.aries.updates.state())).status === 'unsupported', 'no updates in development')
  await send('updates:state', { status: 'ready', version: '9.9.9' })
  await page.getByTestId('update-button').and(page.locator('[title="Update to 9.9.9"]')).waitFor()
  check(true, 'an update ready shows in the sidebar')
  await t.shot('shell-5-update')

  // Diagnostics.
  const text = await page.evaluate(() => window.aries.diagnostics())
  const token = readFileSync(join(t.serviceHome, 'local-credential'), 'utf8').trim()
  check(
    /^Service \d+\.\d+\.\d+$/m.test(text) && text.includes('service.log'),
    'diagnostics name the service and its log',
  )
  check(!text.includes(token), 'diagnostics leave the credential out')

  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
} finally {
  await t.close()
}

// The window's place, kept for next time.
const prefs = join(t.home, 'Library', 'Application Support', 'dev.aries.desktop', 'shell.json')
check(existsSync(prefs) && JSON.parse(readFileSync(prefs, 'utf8')).window?.width > 0, 'the window place is kept')
console.log('shell: ok')
