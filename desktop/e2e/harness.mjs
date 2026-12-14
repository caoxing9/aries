// Runs the built app (`pnpm run build` first) against a service of its own:
// a throwaway HOME with a git project in it, `aries-service` from the
// workspace's `target/`, and Claude Code pointed at a local mock of the
// Anthropic API. Nothing of the real `~/.aries`, `~/.paseo` or account is
// touched, and no tokens are spent.
//
//   const t = await launch()
//   await t.request('project.add.request', { cwd: t.project })
//   await t.shot('home')
//   await t.close()

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMock } from './mock-anthropic.mjs'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(desktop, 'package.json'))
const { _electron } = require('playwright-core')
const electronPath = require('electron')

export async function launch({
  shots = join(desktop, 'e2e', 'shots'),
  width = 1280,
  height = 820,
  /** More environment for the app and its service (a stand-in `gh` on `PATH`). */
  env: extraEnv = {},
  /** Files to put in the throwaway HOME before the app starts, by path in it (a `.zshrc`). */
  files = {},
  /** The service program the app starts, in place of the workspace's build (a wrapper around it). */
  serviceBin,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aries-e2e-'))
  const home = join(root, 'home')
  const serviceHome = join(home, '.aries', 'service')
  const project = join(home, 'proj-a')
  mkdirSync(project, { recursive: true })
  mkdirSync(serviceHome, { recursive: true })
  mkdirSync(shots, { recursive: true })
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true })
    writeFileSync(join(home, path), text)
  }
  writeFileSync(join(project, 'README.md'), '# A\n')
  const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', 'commit', '-qm', 'init')

  const mock = await startMock()
  writeFileSync(
    join(serviceHome, 'config.json'),
    JSON.stringify({
      providers: {
        claude: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: 'sk-ant-mock' } },
      },
    }),
  )

  const built = join(desktop, '..', 'target', 'debug', 'aries-service')
  const service = serviceBin ?? built
  // English unless a test asks for Chinese (`env: { ARIES_LANG: 'zh' }`): the tests find things by their English words.
  const env = {
    ...process.env,
    ARIES_LANG: 'en',
    ...extraEnv,
    HOME: home,
    ARIES_SERVICE_HOME: serviceHome,
    ARIES_SERVICE_BIN: service,
    ARIES_E2E: '1',
  }
  delete env.ELECTRON_RUN_AS_NODE

  // Its own profile (localStorage: the layout, settings), not the one a dev run keeps.
  const app = await _electron.launch({
    executablePath: electronPath,
    // Muted: a fresh profile's alert sound is the 8-bit one, heard on the machine running the tests.
    args: [desktop, `--user-data-dir=${join(root, 'user-data')}`, '--mute-audio'],
    cwd: desktop,
    env,
  })
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await page.setViewportSize({ width, height }).catch(() => {})
  // No animations: a click never lands on a menu still sliding in.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  // Connected: the host line's mark turns from the loader to a dot.
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })

  /** A request straight to the service, as another client would make it. */
  async function request(type, body = {}, capabilities = { compaction_status: true }) {
    const pid = JSON.parse(readFileSync(join(serviceHome, 'aries.pid'), 'utf8'))
    const token = readFileSync(join(serviceHome, 'local-credential'), 'utf8').trim()
    const ws = new WebSocket(`ws://${pid.listen}/ws`)
    const requestId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${type} timed out`)), 60_000)
      ws.onopen = () => {
        ws.send(
          JSON.stringify({ type: 'hello', protocolVersion: 1, capabilities, auth: { kind: 'localCredential', token } }),
        )
        ws.send(JSON.stringify({ type: 'session', message: { ...body, type, requestId } }))
      }
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return
        const frame = JSON.parse(e.data)
        if (frame.message?.payload?.requestId !== requestId) return
        clearTimeout(timer)
        ws.close()
        if (frame.message.type === 'rpc_error') reject(new Error(frame.message.payload.error))
        else resolve(frame.message.payload)
      }
      ws.onerror = () => reject(new Error('Could not reach the service'))
    })
  }

  async function close() {
    await app.close().catch(() => {})
    try {
      execFileSync(service, ['daemon', 'stop', '--home', serviceHome], { env, stdio: 'ignore' })
    } catch {}
    mock.server.close()
  }

  return {
    app,
    page,
    home,
    project,
    serviceHome,
    errors,
    request,
    close,
    /** A screenshot into `e2e/shots/<name>.png`. */
    shot: (name) => page.screenshot({ path: join(shots, `${name}.png`) }),
  }
}
