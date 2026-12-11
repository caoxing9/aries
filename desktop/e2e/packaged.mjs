// The packaged app (`pnpm run dist` first) starts the service it carries:
// opened with a throwaway HOME and service home, nothing of the real
// `~/.aries` touched. The service is stopped afterwards.
//   node e2e/packaged.mjs [path/to/Aries.app]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(desktop, 'package.json'))
const { _electron } = require('playwright-core')

// electron-builder's folder for this Mac's architecture: x64 is plain `mac`.
const built = process.arch === 'arm64' ? 'mac-arm64' : 'mac'
const bundle = process.argv[2] ?? join(desktop, 'dist', built, 'Aries.app')
const executable = join(bundle, 'Contents', 'MacOS', 'Aries')
const service = join(bundle, 'Contents', 'Resources', 'service', 'aries-service')
if (!existsSync(executable) || !existsSync(service)) throw new Error(`no packaged app with its service at ${bundle}`)

const home = join(mkdtempSync(join(tmpdir(), 'aries-packaged-')), 'home')
const serviceHome = join(home, '.aries', 'service')
mkdirSync(serviceHome, { recursive: true })
const env = { ...process.env, HOME: home, ARIES_SERVICE_HOME: serviceHome, ARIES_E2E: '1' }
for (const key of ['ELECTRON_RUN_AS_NODE', 'ARIES_SERVICE_BIN', 'ARIES_SERVICE_DIR']) delete env[key]

const app = await _electron.launch({ executablePath: executable, args: ['--mute-audio'], env })
try {
  const page = await app.firstWindow()
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  const info = await page.evaluate(() => window.aries.appInfo())
  const diagnostics = await page.evaluate(() => window.aries.diagnostics())
  const program = /^Program (.*)$/m.exec(diagnostics)?.[1]
  console.log(`${info.name} ${info.version}, packaged: ${info.packaged}; service program: ${program}`)
  if (!info.packaged || !program?.endsWith('Aries.app/Contents/Resources/service/aries-service')) {
    throw new Error('the packaged app did not run the service it carries')
  }
  // Signed ad hoc here: it must say it cannot update, not try and fail.
  await page.waitForTimeout(1500)
  const update = await page.evaluate(() => window.aries.updates.state())
  console.log(`updates: ${JSON.stringify(update)}`)
  await page.screenshot({ path: join(desktop, 'e2e', 'shots', 'packaged-1-home.png') })
  console.log('packaged: ok')
} finally {
  await app.close().catch(() => {})
  try {
    execFileSync(service, ['daemon', 'stop', '--home', serviceHome], { env, stdio: 'ignore' })
  } catch {}
}
