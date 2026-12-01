// Phones and hosts from end to end, in the app: its bridge, with a phone
// that is the NSH app's own Rust code (`e2e/interop`, `npm run interop`
// builds it) on the LAN and through a local relay; a pairing request
// allowed on the page; another computer (a second service behind the NSH
// app's bridge) connected to and back; a new space.
//   npm run build && node e2e/hosts.mjs
// Everything in throwaway homes, on loopback: no real relay, no Bonjour.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const INTEROP = join(desktop, 'e2e', 'interop', 'target', 'debug', 'sophon-interop')
const RELAY = join(desktop, '..', 'relay', 'target', 'debug', 'sophon-relay')
const SERVICE = join(desktop, '..', 'target', 'debug', 'sophon-service')
for (const bin of [INTEROP, RELAY]) if (!existsSync(bin)) throw new Error(`Build it first (npm run interop): ${bin}`)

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
      for (const w of [...waiting]) if (line.event === w.event || line.event === 'error') (waiting.splice(waiting.indexOf(w), 1), w.resolve(line))
    } catch {}
  })
  return {
    child,
    lines,
    next: (event) =>
      lines.find((l) => l.event === event) ??
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${event}: ${JSON.stringify(lines)}`)), 60_000)
        waiting.push({ event, resolve: (l) => (clearTimeout(timer), l.event === 'error' ? reject(new Error(l.error)) : resolve(l)) })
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

/** The page scrolled to the top, or to `text`. */
const scroll = (page, text) =>
  text
    ? page.getByText(text).first().evaluate((el) => el.scrollIntoView({ block: 'start' }))
    : page.evaluate(() => document.querySelector('[data-testid=hosts-page]')?.scrollTo(0, 0))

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
  // The host line's menu, as the NSH app's: Pair a device… opens Devices & hosts.
  await page.getByTestId('host-line').click()
  await page.getByRole('menuitem', { name: 'Pair a device…' }).click()
  await page.getByText('Pair your phone').waitFor()

  // Phones away from home: through a relay (a local one).
  await page.getByPlaceholder('relay.example.com:443').fill(`127.0.0.1:${relayPort}`)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText(`Anywhere · 127.0.0.1:${relayPort}`).waitFor()
  await page.locator('[data-testid=pairing-qr] svg').waitFor()
  await scroll(page)
  await page.waitForTimeout(400)
  await t.shot('hosts-1-pair')

  // A phone on the LAN, with the QR's link: it lists this Mac's projects.
  const { link } = await page.evaluate(() => window.sophon.hosts.pairing(null))
  if (!link.includes('#offer=')) throw new Error(`the link has no relay: ${link}`)
  const lan = run(INTEROP, ['phone', link, 'lan', 'Lin’s iPhone'], { INTEROP_STAY_MS: '8000' })
  const projects = await lan.next('projects')
  if (!projects.payload.projects.some((p) => p.projectDisplayName === 'proj-a')) throw new Error(`projects: ${JSON.stringify(projects)}`)
  await page.getByText('Connected now, over the LAN').waitFor()
  // And one away from home, through the relay.
  const away = run(INTEROP, ['phone', link, 'relay', 'Studio iPad'], { INTEROP_STAY_MS: '8000' })
  await away.next('projects')
  await page.getByText('Connected now, through the relay').waitFor()
  await scroll(page, 'Devices')
  await page.waitForTimeout(300)
  await t.shot('hosts-2-connected')

  // A phone nearby asks to pair: the code on both, allowed here.
  const { port } = JSON.parse(readFileSync(join(t.home, '.sophon', 'bridge.json'), 'utf8'))
  const key = JSON.parse(readFileSync(join(t.home, '.sophon', 'bridge.json'), 'utf8')).public
  const asking = run(INTEROP, ['pair', `127.0.0.1:${port}`, key, 'Ada’s iPhone'])
  const { code } = await asking.next('code')
  await page.getByText('Pairing request').waitFor()
  await page.getByText(code).waitFor()
  await t.shot('hosts-3-pair-request')
  await page.getByRole('button', { name: 'Allow' }).click()
  const { answer } = await asking.next('answer')
  if (answer.type !== 'sophon_pair_ok') throw new Error(`not paired: ${JSON.stringify(answer)}`)
  await until(async () => (await page.getByText('Ada’s iPhone').count()) > 0)
  // The two phones gone, the one paired stays listed.
  await page.getByText('Connected now, through the relay').waitFor({ state: 'detached', timeout: 20_000 })
  await scroll(page, 'Devices')
  await page.waitForTimeout(300)
  await t.shot('hosts-4-devices')

  // Another computer: a service of its own behind the NSH app's bridge.
  mkdirSync(otherHome, { recursive: true })
  const projB = join(t.home, 'proj-b')
  mkdirSync(projB, { recursive: true })
  writeFileSync(join(projB, 'README.md'), '# B\n')
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.email=e@s', '-c', 'user.name=e', 'commit', '-qm', 'init']])
    execFileSync('git', args, { cwd: projB, stdio: 'ignore' })
  const other = spawn(SERVICE, ['daemon', 'run', '--home', otherHome], {
    env: { PATH: '/usr/bin:/bin', HOME: t.home, SOPHON_SERVICE_LISTEN: '127.0.0.1:0' },
    stdio: 'ignore',
  })
  children.push(other)
  await until(() => existsSync(join(otherHome, 'sophon.pid')) && existsSync(join(otherHome, 'local-credential')))
  const otherUrl = `ws://${JSON.parse(readFileSync(join(otherHome, 'sophon.pid'), 'utf8')).listen}/ws`
  const otherCred = readFileSync(join(otherHome, 'local-credential'), 'utf8').trim()
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(otherUrl)
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token: otherCred } }))
      ws.send(JSON.stringify({ type: 'session', message: { type: 'project.add.request', requestId: 'b', cwd: projB } }))
    }
    ws.onmessage = (e) => JSON.parse(e.data).message?.payload?.requestId === 'b' && (ws.close(), resolve())
    ws.onerror = reject
  })
  const mac = run(INTEROP, ['bridge', otherUrl, otherCred])
  const { link: macLink } = await mac.next('bridge')

  await page.getByRole('button', { name: 'Connect to a computer…' }).click()
  await page.getByPlaceholder('Name, e.g. Studio Mac').fill('Studio Mac')
  await page.getByPlaceholder('Address (192.168.1.20:6767) or a pairing link').fill(macLink)
  await page.waitForTimeout(300)
  await t.shot('hosts-5-add')
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.locator('aside').getByText('proj-b').first().waitFor({ timeout: 30_000 })
  await page.getByText('Connected to another computer').waitFor()
  await scroll(page)
  await page.waitForTimeout(500)
  await t.shot('hosts-6-other-computer')

  // Back to this Mac.
  await page.getByRole('button', { name: 'Switch' }).first().click()
  await page.locator('aside').getByText('proj-a').first().waitFor({ timeout: 30_000 })

  // A space of its own.
  await page.getByRole('button', { name: 'New space…' }).click()
  await page.locator('input').last().fill('Lin')
  await page.getByRole('button', { name: 'Create' }).click()
  await page.getByText(/port 67\d\d · Running/).waitFor({ timeout: 30_000 })
  for (const d of readdirSync(join(t.home, '.sophon', 'spaces'))) stopLater.push(join(t.home, '.sophon', 'spaces', d))
  await scroll(page, 'This Mac')
  await page.waitForTimeout(800)
  await t.shot('hosts-7-spaces')
  await page.getByRole('button', { name: 'Switch' }).first().click()
  await page.locator('aside').getByText('proj-a').first().waitFor({ timeout: 30_000 })

  const errors = t.errors.filter((e) => !/Failed to load resource/.test(e))
  if (errors.length) throw new Error(`Errors in the page:\n${errors.join('\n')}`)
  console.log('hosts: ok')
} finally {
  for (const home of stopLater) {
    try {
      execFileSync(SERVICE, ['daemon', 'stop', '--home', home], { env: { ...process.env, HOME: t.home }, stdio: 'ignore' })
    } catch {}
  }
  for (const c of children) c.kill()
  await t.close()
}
