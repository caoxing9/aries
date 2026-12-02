// An app updated with a newer service than the one still running: once all
// is still, it stops the running one and connects to the one it carries.
// The carried one is a wrapper that says it is 9.9.9 and runs the build.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const built = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'target', 'debug', 'aries-service')
const dir = mkdtempSync(join(tmpdir(), 'aries-upgrade-'))
const wrapper = join(dir, 'aries-service')
writeFileSync(
  wrapper,
  `#!/bin/sh\n[ "$1" = --version ] && { echo "aries-service 9.9.9"; exit 0; }\nexec "${built}" "$@"\n`,
)
chmodSync(wrapper, 0o755)

const t = await launch({ serviceBin: wrapper })
const { page } = t
try {
  const before = JSON.parse(readFileSync(join(t.serviceHome, 'aries.pid'), 'utf8')).pid
  await page.getByText(/Updating the service to 9\.9\.9/).waitFor({ timeout: 60_000 })
  console.log('upgrade: the app said it updates the service')
  // Connected again, to a service started afresh.
  let after = before
  for (let i = 0; i < 60 && after === before; i++) {
    await page.waitForTimeout(500)
    try {
      after = JSON.parse(readFileSync(join(t.serviceHome, 'aries.pid'), 'utf8')).pid
    } catch {}
  }
  if (after === before) throw new Error('the service was not started again')
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  console.log(`upgrade: service ${before} replaced by ${after}, connected again`)
  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('upgrade: ok')
} finally {
  await t.close()
}
