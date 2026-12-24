// Settings › Computer use › Web pages through OpenSkydive, in a throwaway
// HOME with stand-ins for OpenSkydive.app and the driver: it waits for
// OpenSkydive to be on, is kept by the service, and a session started then
// has OpenSkydive's MCP server, by the service's own link. macOS only.
//   pnpm run build && node e2e/computer.mjs
import { chmodSync, existsSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

if (process.platform !== 'darwin') process.exit(0)

const check = (ok, what) => {
  if (!ok) throw new Error(`computer: ${what}`)
  console.log(`  ok  ${what}`)
}

const app = '.aries/openskydive/OpenSkydive.app/Contents/MacOS/openskydive'
const { page, project, serviceHome, home, close, shot, request } = await launch({
  env: { ARIES_CUA_DRIVER_PATH: '/usr/bin/true', ARIES_LANG: process.env.ARIES_LANG ?? 'en' },
  files: { [app]: '#!/bin/sh\nexit 1\n' },
})
chmodSync(join(home, app), 0o755)
const config = () => JSON.parse(readFileSync(join(serviceHome, 'config.json'), 'utf8')).computerUse ?? {}
const servers = () => JSON.parse(readFileSync(join(serviceHome, 'computer-plugin', '.mcp.json'), 'utf8')).mcpServers
const converse = () =>
  request('workspace.create.request', {
    source: { kind: 'directory', path: project },
    agent: { config: { provider: 'claude' }, initialPrompt: 'Hello' },
  })
const until = async (what, test) => {
  for (let i = 0; i < 100 && !test(); i++) await new Promise((r) => setTimeout(r, 100))
  check(test(), what)
}
page.setDefaultTimeout(8_000)
try {
  await request('project.add.request', { cwd: project })
  await page.keyboard.press('Meta+Comma')
  await page.locator('nav button', { hasText: /^(Computer use|操作电脑)$/ }).click()
  const toggle = (id) => page.locator(`#setting-${id}`).getByRole('switch')
  await toggle('computer-enabled').click()
  const browser = toggle('computer-browser')
  await browser.waitFor()
  check(
    (await page.locator('#setting-skydive-enabled + #setting-computer-browser').count()) === 1,
    'the choice is right under OpenSkydive’s own switch',
  )
  check(await browser.isDisabled(), 'while OpenSkydive is off, web pages cannot go through it')

  await toggle('skydive-enabled').click()
  await page.waitForFunction(() => {
    const row = document.querySelector('#setting-computer-browser')
    return row && !row.querySelector('[role="switch"]').hasAttribute('disabled')
  })
  check(!(await browser.isChecked()), 'OpenSkydive on: it can be chosen, and is not by itself')
  await converse()
  await until('a session has the driver only', () => existsSync(join(serviceHome, 'computer-plugin', '.mcp.json')))
  check(!servers().openskydive, 'and not OpenSkydive')

  await browser.click()
  await until('chosen: kept by the service', () => config().browser === 'openskydive' && config().enabled === true)
  await shot('computer-browser')
  await converse()
  await until('a session started then has OpenSkydive too', () => !!servers().openskydive && !!servers()['cua-driver'])
  const link = join(serviceHome, 'openskydive', 'openskydive')
  check(servers().openskydive.command === link && readlinkSync(link) === join(home, app), 'by the service’s own link')

  await browser.click()
  await until('turned off again: through the driver', () => config().browser === 'cua-driver')
} finally {
  await close()
}
