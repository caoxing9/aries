// Settings › Environment: what Claude and Codex were given in their own
// settings brought over, by name, so every agent has it; a secret's value
// never comes to the page, a name an agent's sign-in owns is not offered,
// and one brought over already is not ticked again.
//   pnpm run build && node e2e/environment-import.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`environment-import: ${what}`)
  console.log(`  ok  ${what}`)
}

const { page, serviceHome, errors, close, shot } = await launch({
  files: {
    '.claude/settings.json': JSON.stringify({
      env: { SIGNOZ_URL: 'https://signoz.example', SIGNOZ_API_KEY: 'IMPORTED-SECRET', ANTHROPIC_MODEL: 'x' },
    }),
    '.codex/config.toml': '[shell_environment_policy]\nset = { DEPLOY_REGION = "eu" }\n',
  },
})
try {
  await page.keyboard.press('Meta+Comma')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Environment' }).click()
  await page.getByText('No secrets yet').waitFor()
  const offer = page.getByRole('button', { name: 'Import from Claude (2)' })
  await offer.waitFor()
  check(true, 'the empty page offers what Claude was given, less what a sign-in owns')
  await shot('environment-import-offer')
  await offer.click()

  const dialog = page.getByRole('dialog')
  await dialog.getByText('~/.claude/settings.json').waitFor()
  check(
    await dialog.getByRole('checkbox', { name: 'ANTHROPIC_MODEL' }).isDisabled(),
    'a sign-in’s name cannot be ticked',
  )
  check(await dialog.getByRole('checkbox', { name: 'SIGNOZ_URL' }).isChecked(), 'one not set here is ticked')
  check((await dialog.getByRole('tab').count()) === 2, 'Claude and Codex are each a tab')
  check(!(await page.content()).includes('IMPORTED-SECRET'), 'no value comes to the page')
  await shot('environment-import-dialog')
  await dialog.getByRole('button', { name: 'Import 2' }).click()
  await dialog.waitFor({ state: 'detached' })

  const row = (name) => page.locator('[data-slot="settings-row"]', { hasText: name })
  await row('SIGNOZ_API_KEY').waitFor()
  check(await row('SIGNOZ_API_KEY').getByText('••••••••').isVisible(), 'the key is brought over as a secret')
  await page.getByRole('tab', { name: /^Variables/ }).click()
  await row('SIGNOZ_URL').getByText('https://signoz.example').waitFor()
  check(true, 'the address is brought over as a variable, shown as it is')
  const stored = JSON.parse(readFileSync(join(serviceHome, 'env.json'), 'utf8'))
  check(
    stored.vars.some((v) => v.name === 'SIGNOZ_API_KEY' && v.value === 'IMPORTED-SECRET' && v.secret),
    'the service keeps the secret’s value',
  )
  check(!(await page.content()).includes('IMPORTED-SECRET'), 'the secret’s value still never comes to the page')

  await page.locator('#setting-env-vars').getByRole('button', { name: 'Import from an agent' }).click()
  await dialog.getByText('~/.claude/settings.json').waitFor()
  check(
    !(await dialog.getByRole('checkbox', { name: 'SIGNOZ_URL' }).isChecked()),
    'one brought over is not ticked again',
  )
  check((await dialog.getByText('Already set').count()) === 2, 'and is said to be set')
  await dialog.getByRole('tab', { name: 'Codex' }).click()
  await dialog.getByText('~/.codex/config.toml').waitFor()
  await dialog.getByRole('button', { name: 'Import 1' }).click()
  await dialog.waitFor({ state: 'detached' })
  await row('DEPLOY_REGION').getByText('eu').waitFor()
  check(true, 'what Codex was given comes over too')
  await shot('environment-import-done')
  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await close()
}
