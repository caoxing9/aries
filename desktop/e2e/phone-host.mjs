// A computer for the phone app to try against: the Mac app on a throwaway
// home (its own service, Claude Code pointed at the local mock), a project
// with a conversation in it, and its pairing link written to `$LINK_FILE`
// (default /tmp/aries-phone-host.link). Stays up until stopped.
//   pnpm run build && node e2e/phone-host.mjs
import { writeFileSync } from 'node:fs'
import { launch } from './harness.mjs'

const file = process.env.LINK_FILE ?? '/tmp/aries-phone-host.link'
const t = await launch({ env: { ARIES_LANG: process.env.ARIES_LANG ?? 'en' } })
const { page } = t
const stop = async () => {
  await t.close()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

await t.request('project.add.request', { cwd: t.project })
await page.getByText('proj-a').first().waitFor()
if (process.env.SEED !== '0') {
  // A conversation that has run: something to open on the phone.
  const box = page.getByRole('textbox').first()
  await box.click()
  await page.keyboard.type('What is in this folder?')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(6000)
}
const { link } = await page.evaluate(() => window.aries.hosts.pairing(null))
writeFileSync(file, link)
console.log(`pairing link in ${file}\n${link}`)
await new Promise(() => {})
