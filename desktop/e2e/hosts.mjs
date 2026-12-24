// Phones and hosts from end to end, in the app: its bridge, with a phone
// that is the earlier phone app's Rust code (`e2e/interop`, `pnpm run interop`
// builds it) on the LAN and through a local relay; a pairing request
// allowed, the device renamed; another computer (a second service behind a Rust bridge) added
// from the host line's menu, connected to and back; a new space. All from
// Settings › Connections and the host line's menu.
//   pnpm run build && node e2e/hosts.mjs
// Everything in throwaway homes, on loopback: no real relay, no Bonjour.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const INTEROP = join(desktop, 'e2e', 'interop', 'target', 'debug', 'aries-interop')
const RELAY = join(desktop, '..', 'relay', 'target', 'debug', 'aries-relay')
const SERVICE = join(desktop, '..', 'target', 'debug', 'aries-service')
for (const bin of [INTEROP, RELAY]) if (!existsSync(bin)) throw new Error(`Build it first (pnpm run interop): ${bin}`)

const children = []
function run(bin, args, env = {}) {
  const child = spawn(bin, args, { env: { ...process.env, ...env } })
  children.push(child)
  const lines = []
  const waiting = []
  createInterface({ input: child.stdout }).on('line', (text) => {
    try {
      const line = JSON.parse(text)
      lines.push(line)
      for (const w of [...waiting]) {
        if (line.event === w.event || line.event === 'error') {
          waiting.splice(waiting.indexOf(w), 1)
          w.resolve(line)
        }
      }
    } catch {}
  })
  return {
    child,
    lines,
    next: (event) =>
      lines.find((l) => l.event === event) ??
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${event}: ${JSON.stringify(lines)}`)), 60_000)
        waiting.push({
          event,
          resolve: (l) => (clearTimeout(timer), l.event === 'error' ? reject(new Error(l.error)) : resolve(l)),
        })
      }),
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

/** Settings scrolled to `text` (its section's label), or to the top. */
const scroll = (page, text) =>
  text
    ? page
        .locator('main')
        .getByText(text, { exact: true })
        .first()
        .evaluate((el) => el.scrollIntoView({ block: 'start' }))
    : page.evaluate(() => document.querySelector('main .overflow-y-auto')?.scrollTo(0, 0))

const until = async (check, ms = 20_000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 100))
  }
}

const relayPort = await freePort()
const relayState = join(desktop, 'e2e', 'shots', '.relay-state')
mkdirSync(relayState, { recursive: true })
run(RELAY, [`127.0.0.1:${relayPort}`], { RELAY_STATE_DIR: relayState })

const t = await launch()
const { page } = t
const otherHome = join(t.home, 'other-mac', 'service')
const stopLater = []
try {
  await t.request('project.add.request', { cwd: t.project })
  // The host line's menu: Pair a device… opens Settings › Connections and its pairing dialog.
  const main = page.locator('main')
  const dialog = page.getByRole('dialog')
  await page.getByTestId('host-line').click()
  await page.getByRole('menuitem', { name: 'Pair a device…' }).click()
  await dialog.getByText('Pair a device').first().waitFor()
  await dialog.locator('[data-testid=pairing-qr] svg').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })

  // Phones away from home: through a relay (a local one), set in Settings › Connections.
  await main.getByPlaceholder('relay.example.com:443').fill(`127.0.0.1:${relayPort}`)
  await main.getByRole('button', { name: 'Save', exact: true }).click()
  await until(
    async () => (await page.evaluate(() => window.aries.hosts.pairing(null))).relay === `127.0.0.1:${relayPort}`,
  )
  // Pair a device's: the page's other one pairs with a computer whose Claude is used here.
  await main.getByRole('button', { name: 'Pair…', exact: true }).first().click()
  await dialog.getByText('Anywhere · relay').waitFor()
  await dialog.locator('[data-testid=pairing-qr] svg').waitFor()
  await page.waitForTimeout(400)
  await t.shot('hosts-1-pair')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })

  // A phone on the LAN, with the QR's link: it lists this Mac's projects.
  const { link } = await page.evaluate(() => window.aries.hosts.pairing(null))
  if (!link.includes('#offer=')) throw new Error(`the link has no relay: ${link}`)
  const lan = run(INTEROP, ['phone', link, 'lan', 'Lin’s iPhone'], { INTEROP_STAY_MS: '8000' })
  const projects = await lan.next('projects')
  if (!projects.payload.projects.some((p) => p.projectDisplayName === 'proj-a'))
    throw new Error(`projects: ${JSON.stringify(projects)}`)
  await main
    .getByText(/Connected now, over the LAN/)
    .first()
    .waitFor()
  // And one away from home, through the relay.
  const away = run(INTEROP, ['phone', link, 'relay', 'Studio iPad'], { INTEROP_STAY_MS: '8000' })
  await away.next('projects')
  await main
    .getByText(/Connected now, through the relay/)
    .first()
    .waitFor()
  await scroll(page, 'Devices')
  await page.waitForTimeout(300)
  await t.shot('hosts-2-connected')

  // A phone nearby asks to pair: the code on both, allowed here.
  const { port } = JSON.parse(readFileSync(join(t.home, '.aries', 'bridge.json'), 'utf8'))
  const key = JSON.parse(readFileSync(join(t.home, '.aries', 'bridge.json'), 'utf8')).public
  const asking = run(INTEROP, ['pair', `127.0.0.1:${port}`, key, 'Ada’s iPhone'])
  const { code } = await asking.next('code')
  await dialog.getByText('Pairing request').waitFor()
  await dialog.getByText(code).waitFor()
  await t.shot('hosts-3-pair-request')
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click()
  const { answer } = await asking.next('answer')
  if (answer.type !== 'aries_pair_ok') throw new Error(`not paired: ${JSON.stringify(answer)}`)
  await until(async () => (await main.getByText('Ada’s iPhone').count()) > 0)
  // Named here: the list and the bridge's file have the new name.
  await main.getByText('Devices', { exact: true }).first().waitFor()
  const paired = main.getByText('Ada’s iPhone', { exact: true })
  await paired.locator('xpath=ancestor::*[.//button][1]').getByRole('button', { name: 'Rename', exact: true }).click()
  await dialog.getByText('Rename device').waitFor()
  await t.shot('hosts-4-rename-device')
  await dialog.getByRole('textbox').fill('Kitchen phone')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await main.getByText('Kitchen phone', { exact: true }).waitFor()
  if (!readFileSync(join(t.home, '.aries', 'bridge.json'), 'utf8').includes('"Kitchen phone"'))
    throw new Error('the new name is not kept')
  // The two phones gone, the one paired stays listed.
  await main.getByText(/Connected now, through the relay/).waitFor({ state: 'detached', timeout: 20_000 })
  await scroll(page, 'Devices')
  await page.waitForTimeout(300)
  await t.shot('hosts-4-devices')

  // Another computer: a service of its own behind a Rust bridge (`aries-interop bridge`).
  mkdirSync(otherHome, { recursive: true })
  const projB = join(t.home, 'proj-b')
  mkdirSync(projB, { recursive: true })
  writeFileSync(join(projB, 'README.md'), '# B\n')
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['-c', 'user.email=e@s', '-c', 'user.name=e', 'commit', '-qm', 'init'],
  ])
    execFileSync('git', args, { cwd: projB, stdio: 'ignore' })
  const other = spawn(SERVICE, ['daemon', 'run', '--home', otherHome], {
    env: { PATH: '/usr/bin:/bin', HOME: t.home, ARIES_SERVICE_LISTEN: '127.0.0.1:0' },
    stdio: 'ignore',
  })
  children.push(other)
  await until(() => existsSync(join(otherHome, 'aries.pid')) && existsSync(join(otherHome, 'local-credential')))
  const otherUrl = `ws://${JSON.parse(readFileSync(join(otherHome, 'aries.pid'), 'utf8')).listen}/ws`
  const otherCred = readFileSync(join(otherHome, 'local-credential'), 'utf8').trim()
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(otherUrl)
    ws.onopen = () => {
      ws.send(
        JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token: otherCred } }),
      )
      ws.send(JSON.stringify({ type: 'session', message: { type: 'project.add.request', requestId: 'b', cwd: projB } }))
    }
    ws.onmessage = (e) => JSON.parse(e.data).message?.payload?.requestId === 'b' && (ws.close(), resolve())
    ws.onerror = reject
  })
  const mac = run(INTEROP, ['bridge', otherUrl, otherCred])
  const { link: macLink } = await mac.next('bridge')

  // Added from the host line's menu (Add host…).
  await page.getByTestId('host-line').click()
  await page.getByRole('menuitem', { name: 'Add host…' }).click()
  await dialog.getByPlaceholder('Name, e.g. Studio Mac').fill('Studio Mac')
  await dialog.getByPlaceholder('Address (192.168.1.20:6767) or a pairing link').fill(macLink)
  await page.waitForTimeout(300)
  await t.shot('hosts-5-add')
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.locator('aside').getByText('proj-b').first().waitFor({ timeout: 30_000 })
  // Settings › Connections names it, and offers its service's update (this Mac's comes with Aries).
  await page.keyboard.press('Meta+,')
  await main.getByRole('button', { name: 'Connections', exact: true }).click()
  await main.getByText('Studio Mac', { exact: true }).first().waitFor()
  await main.getByText('Update service', { exact: true }).waitFor()
  await scroll(page)
  await page.waitForTimeout(500)
  await t.shot('hosts-6-other-computer')

  // Back to this Mac: its first space, switched to in Spaces.
  await scroll(page, 'Spaces')
  await main.getByRole('button', { name: 'Switch', exact: true }).first().click()
  await page.locator('aside').getByText('proj-a').first().waitFor({ timeout: 30_000 })

  // The only space renamed from the host line's menu: its name heads the line from then on.
  await page.getByTestId('host-line').click()
  await page.getByRole('menuitem', { name: 'Rename this space…' }).click()
  await dialog.getByRole('textbox').fill('Desk')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByTestId('host-line').getByText('Desk', { exact: true }).waitFor({ timeout: 10_000 })

  // A space of its own: made, in use, then back to the first.
  await main.getByRole('button', { name: 'New space…', exact: true }).click()
  await dialog.getByPlaceholder('Name, e.g. Lin').fill('Lin')
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()
  await main
    .getByText(/port 67\d\d · Running/)
    .first()
    .waitFor({ timeout: 30_000 })
  // Named in its row and, once switched to, atop the page's host card.
  await main.getByText('Lin', { exact: true }).first().waitFor({ timeout: 30_000 })
  for (const d of readdirSync(join(t.home, '.aries', 'spaces'))) stopLater.push(join(t.home, '.aries', 'spaces', d))
  await scroll(page, 'Spaces')
  await page.waitForTimeout(800)
  await t.shot('hosts-7-spaces')
  // In the new space now: this Mac's projects are its first space's.
  await until(async () => (await page.locator('aside').getByText('proj-a').count()) === 0, 30_000)
  await main.getByRole('button', { name: 'Switch', exact: true }).first().click()
  await page.locator('aside').getByText('proj-a').first().waitFor({ timeout: 30_000 })

  // The space in use renamed from the host line's menu: this Mac's first space, beside Lin.
  await page.getByTestId('host-line').click()
  await page.getByRole('menuitem', { name: 'Rename this space…' }).waitFor()
  await t.shot('hosts-8-space-menu')
  await page.getByRole('menuitem', { name: 'Rename this space…' }).click()
  await dialog.getByRole('textbox').fill('Home')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByTestId('host-line').getByText('Home', { exact: true }).waitFor({ timeout: 10_000 })

  const errors = t.errors.filter((e) => !/Failed to load resource/.test(e))
  if (errors.length) throw new Error(`Errors in the page:\n${errors.join('\n')}`)
  console.log('hosts: ok')
} finally {
  for (const home of stopLater) {
    try {
      execFileSync(SERVICE, ['daemon', 'stop', '--home', home], {
        env: { ...process.env, HOME: t.home },
        stdio: 'ignore',
      })
    } catch {}
  }
  for (const c of children) c.kill()
  await t.close()
}
