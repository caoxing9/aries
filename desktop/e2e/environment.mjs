// Settings › Environment: a variable, a secret and a 1Password reference
// set from the page, each kept under its own tab, as GitHub does; a reference checked against a stand-in
// `op`; the secret never comes back to the page or any client, and keeps
// its value when renamed.
//   pnpm run build && node e2e/environment.mjs
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`environment: ${what}`)
  console.log(`  ok  ${what}`)
}

// The service's own folder leads its PATH: a stand-in `op` there is found
// before any real one, so no real 1Password is ever asked.
const bin = mkdtempSync(join(tmpdir(), 'aries-e2e-bin-'))
const built = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'target', 'debug', 'aries-service')
// Updating the CLI runs a stand-in that makes the stand-in \`op\` newer:
// 2.41.1 knows no Environments, 2.43.0 does.
writeFileSync(
  join(bin, 'aries-service'),
  `#!/bin/sh\nexec env ARIES_OP_UPDATE='${join(bin, 'op-update')}' '${built}' "$@"\n`,
)
writeFileSync(join(bin, 'version'), '2.41.1')
writeFileSync(join(bin, 'op-update'), `#!/bin/sh\necho 2.43.0 > '${join(bin, 'version')}'\n`)
// Two accounts; the second has a "Teable Ops" item whose fields are named
// as variables, beside a login. Values are said only to `read` and `inject`.
writeFileSync(
  join(bin, 'op'),
  `#!/bin/sh
for a; do last=$a; done
v=$(cat "$(dirname "$0")/version")
case "$*" in
*--version*) echo "$v"; exit 0 ;;
*" environment "*) [ "$v" = 2.41.1 ] && { echo '[ERROR] 2026/12/08 10:00:00 unknown command "environment" for "op"' >&2; exit 1; } ;;
esac
case "$*" in
*"environment list --help"*) exit 0 ;;
*"environment list --format=json"*) echo '[{"id":"env1","name":"Staging","content_version":2}]'; exit 0 ;;
*"environment secret list env1 --format=json --reveal"*) echo '[{"name":"STAGING_API_KEY","value":"ENV-SECRET-1","concealed":true},{"name":"log level","value":"plain-debug-value","concealed":false}]'; exit 0 ;;
*"environment secret list env1 --format=json"*) echo '[{"name":"STAGING_API_KEY","value":"","concealed":true},{"name":"log level","value":"plain-debug-value","concealed":false}]'; exit 0 ;;
esac
ops() { echo '{"id":"ops1","title":"Teable Ops","vault":{"id":"v2","name":"Ops"},"fields":[{"id":"f0","type":"STRING","label":"username","value":"bot","reference":"op://Ops/Teable Ops/username"},{"id":"f1","type":"CONCEALED","label":"SIGNOZ_API_KEY","value":"PICKED-SECRET-1","reference":"op://Ops/Teable Ops/SIGNOZ_API_KEY"},{"id":"f2","type":"CONCEALED","label":"POSTHOG_PERSONAL_API_KEY","value":"PICKED-SECRET-2","reference":"op://Ops/Teable Ops/POSTHOG_PERSONAL_API_KEY"}]}'; }
github() { echo '{"id":"login1","title":"GitHub","vault":{"id":"v1","name":"Private"},"fields":[{"id":"username","type":"STRING","label":"username","value":"me","reference":"op://Private/GitHub/username"},{"id":"password","type":"CONCEALED","label":"password","value":"PICKED-SECRET-3","reference":"op://Private/GitHub/password"}]}'; }
case "$2 $3" in
"account list") echo '[{"url":"my.1password.com","email":"me@example.com","user_uuid":"U1","account_uuid":"A1"},{"url":"team.1password.com","email":"me@team.example","user_uuid":"U2","account_uuid":"A2"}]'; exit 0 ;;
"item list") echo '[{"id":"login1","title":"GitHub","category":"LOGIN","vault":{"id":"v1","name":"Private"}},{"id":"ops1","title":"Teable Ops","category":"API_CREDENTIAL","tags":["aries"],"vault":{"id":"v2","name":"Ops"}}]'; exit 0 ;;
"item get")
  # Several at once on stdin (\`op item get -\`), one after another; else the one named.
  if [ "$4" = "-" ]; then input=$(cat); else input="$*"; fi
  case "$input" in *login1*) github ;; esac
  case "$input" in *ops1*) ops ;; esac
  exit 0 ;;
esac
case "$last" in
  op://Vault/Item/field) printf 'resolved-value' ;;
  *) echo "[ERROR] 2026/12/08 \\"$last\\" isn't an item in the vault" >&2; exit 1 ;;
esac
`,
)
chmodSync(join(bin, 'aries-service'), 0o755)
chmodSync(join(bin, 'op'), 0o755)
chmodSync(join(bin, 'op-update'), 0o755)

const { page, serviceHome, errors, request, close, shot } = await launch({ serviceBin: join(bin, 'aries-service') })
try {
  await page.keyboard.press('Meta+Comma')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Environment' }).click()
  await page.getByText('No secrets yet').waitFor()
  const vars = page.locator('#setting-env-vars')
  const row = (name) => page.locator('[data-slot="settings-row"]', { hasText: name })
  const tab = (name) => page.getByRole('tab', { name: new RegExp(`^${name}`) })
  await shot('environment-empty')

  const add = async (name, value) => {
    const secret = (await tab('Secrets').getAttribute('aria-selected')) === 'true'
    await vars.getByRole('button', { name: secret ? 'New secret' : 'New variable' }).click()
    await page.getByLabel('Name', { exact: true }).fill(name)
    await page.getByLabel('Value', { exact: true }).fill(value)
    await vars.getByRole('button', { name: 'Save', exact: true }).click()
    await page.locator('[data-slot="settings-row"]', { hasText: name }).waitFor()
  }
  await tab('Variables').click()
  await page.getByText('No variables yet').waitFor()
  check((await vars.getByRole('button', { name: 'Pick…' }).count()) === 0, 'a variable has no 1Password')
  await add('PLAIN_URL', 'https://example.com')
  check(await row('PLAIN_URL').getByText('https://example.com').isVisible(), 'a variable is shown as it is')
  await vars.getByRole('button', { name: 'New variable' }).click()
  await page.getByLabel('Name', { exact: true }).fill('REF_AS_VARIABLE')
  await page.getByLabel('Value', { exact: true }).fill('op://Vault/Item/field')
  await vars.getByText('add it under Secrets').waitFor()
  check(true, 'a 1Password reference is not taken as a variable')
  await vars.getByRole('button', { name: 'Cancel' }).click()

  await tab('Secrets').click()
  check((await row('PLAIN_URL').count()) === 0, 'a variable is not under Secrets')
  check((await page.getByLabel('Value', { exact: true }).count()) === 0, 'switching tabs leaves no form open')
  await vars.getByRole('button', { name: 'New secret' }).click()
  check(
    (await page.getByLabel('Value', { exact: true }).getAttribute('type')) === 'password',
    'a secret is typed unseen',
  )
  await vars.getByRole('button', { name: 'Cancel' }).click()
  await add('API_TOKEN', 's3cr3t-value')
  await add('SIGNOZ_API_KEY', 'op://Vault/Item/field')
  await add('BROKEN_REF', 'op://Vault/Missing/field')

  await row('SIGNOZ_API_KEY').getByRole('button', { name: 'Check' }).click()
  await row('SIGNOZ_API_KEY').getByText('Read from 1Password').waitFor()
  check(true, 'a reference op can read is said to be read')
  await row('BROKEN_REF').getByRole('button', { name: 'Check' }).click()
  await row('BROKEN_REF')
    .getByText(/isn't an item/)
    .waitFor()
  check(true, "a reference op cannot read says op's reason")
  check(
    (await tab('Secrets').innerText()).includes('3') && (await tab('Variables').innerText()).includes('1'),
    'each tab counts its own',
  )
  await shot('environment-filled')

  const text = await page.locator('body').innerText()
  check(!text.includes('s3cr3t-value') && !text.includes('resolved-value'), 'no secret value is on the page')
  const listed = JSON.stringify(await request('env/list'))
  check(!listed.includes('s3cr3t-value') && !listed.includes('resolved-value'), 'no secret value reaches a client')
  const config = JSON.stringify(await request('get_daemon_config_request'))
  check(!config.includes('s3cr3t-value'), 'nor is it in the config clients read')

  // Renamed, left blank: the secret keeps its value.
  await row('API_TOKEN').getByRole('button', { name: 'Edit' }).click()
  await page.getByLabel('Name', { exact: true }).fill('API_TOKEN_2')
  await vars.getByRole('button', { name: 'Save', exact: true }).click()
  await row('API_TOKEN_2').waitFor()
  const kept = JSON.parse(readFileSync(join(serviceHome, 'env.json'), 'utf8'))
  check(
    kept.vars.some((v) => v.name === 'API_TOKEN_2' && v.value === 's3cr3t-value'),
    'a renamed secret keeps its value',
  )

  // A name the system or a sign-in owns is refused with why.
  await vars.getByRole('button', { name: 'New secret' }).click()
  await page.getByLabel('Name', { exact: true }).fill('ANTHROPIC_API_KEY')
  await page.getByLabel('Value', { exact: true }).fill('x')
  await vars.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText(/decides which account/).waitFor()
  check(true, "a provider's sign-in variable is refused")
  await shot('environment-refused')
  await vars.getByRole('button', { name: 'Cancel' }).click()

  // Added from 1Password: the account asked for (op has two), items found
  // by search (a tag finds one too) and ticked together, their fields
  // asked of op at once, those named as variables ticked and added together.
  await vars.getByRole('button', { name: 'Add from 1Password' }).click()
  const picker = page.getByRole('dialog')
  await picker.getByText('Which 1Password account are the secrets in?').waitFor()
  await shot('environment-picker-accounts')
  await picker.getByRole('button', { name: /me@team\.example/ }).click()
  const search = picker.getByPlaceholder('Search by name, vault or tag')
  await search.fill('aries')
  check((await picker.getByRole('checkbox', { name: 'GitHub' }).count()) === 0, 'items are found by search')
  await picker.getByRole('checkbox', { name: 'Teable Ops' }).click()
  await search.fill('')
  await picker.getByRole('checkbox', { name: 'GitHub' }).click()
  await shot('environment-picker-items')
  await picker.getByRole('button', { name: 'Next: 2 items' }).click()
  await picker.getByRole('button', { name: 'Add 3 secrets' }).waitFor()
  check(
    (await picker.getByRole('checkbox', { name: 'Teable Ops › username' }).getAttribute('data-state')) === 'unchecked',
    'only the fields named as variables start ticked',
  )
  check(
    (await picker.getByRole('checkbox', { name: 'GitHub › password' }).getAttribute('data-state')) === 'checked',
    'an item with none named so has its secret ticked',
  )
  await shot('environment-picker-fields')
  check(!(await picker.innerText()).includes('PICKED-SECRET'), 'the picker never shows a value')
  await picker.getByRole('checkbox', { name: 'GitHub › password' }).click()
  await picker.getByRole('button', { name: 'Add 2 secrets' }).click()
  await picker.waitFor({ state: 'detached' })
  await row('POSTHOG_PERSONAL_API_KEY').waitFor()
  check(
    await row('SIGNOZ_API_KEY').getByText('op://Ops/Teable Ops/SIGNOZ_API_KEY').isVisible(),
    'an imported field replaces the variable of its name',
  )
  check(
    await page.locator('#setting-env-1password-account').getByText('me@team.example').isVisible(),
    'the account chosen there is the one shown',
  )
  const stored = () => JSON.parse(readFileSync(join(serviceHome, 'env.json'), 'utf8')).vars
  check(
    stored().find((v) => v.name === 'POSTHOG_PERSONAL_API_KEY')?.account === 'A2',
    'an imported secret keeps the account it came from',
  )
  check(await row('POSTHOG_PERSONAL_API_KEY').getByText('me@team.example ·').isVisible(), 'and says which it is')

  // An Environment: the CLI here too old for them, updated with a click,
  // then the Environment opened and its secrets added together.
  await page.locator('#setting-env-1password-cli').getByText('Version 2.41.1').waitFor()
  check(true, "the CLI's version is shown")
  await vars.getByRole('button', { name: 'Add from 1Password' }).click()
  await picker.getByRole('tab', { name: 'Environments' }).click()
  await picker.getByText('this Mac has 2.41.1').waitFor()
  await shot('environment-picker-old-cli')
  await picker.getByRole('button', { name: 'Update the 1Password CLI' }).click()
  await picker.getByRole('button', { name: /Staging/ }).click()
  await picker.getByRole('button', { name: 'Add 2 secrets' }).waitFor()
  check(
    (await picker.getByLabel('Name for log level').inputValue()) === 'LOG_LEVEL',
    "an Environment's secret is named as a variable",
  )
  const shown = await picker.innerText()
  check(!shown.includes('ENV-SECRET') && !shown.includes('plain-debug-value'), 'nor shows its values')
  await shot('environment-picker-environment')
  await picker.getByRole('button', { name: 'Add 2 secrets' }).click()
  await picker.waitFor({ state: 'detached' })
  await row('STAGING_API_KEY').getByText('Environment Staging › STAGING_API_KEY').waitFor()
  check(
    stored().find((v) => v.name === 'LOG_LEVEL')?.value === 'op-env://env1/log level',
    "an Environment's secret is kept by its name there",
  )
  await row('STAGING_API_KEY').getByRole('button', { name: 'Check' }).click()
  await row('STAGING_API_KEY').getByText('Read from 1Password').waitFor()
  check(true, "an Environment's secret is read from it")
  await page.locator('#setting-env-1password-cli').getByText('Version 2.43.0').waitFor()
  check(true, 'the CLI shown updated')

  // Picked for one variable: the form gets the reference and a name.
  await vars.getByRole('button', { name: 'New secret' }).click()
  await vars.getByRole('button', { name: 'Pick…' }).click()
  await picker.getByRole('button', { name: /GitHub/ }).click()
  await picker.getByRole('button', { name: /password/ }).click()
  check(
    (await page.getByLabel('Value', { exact: true }).inputValue()) === 'op://Private/GitHub/password',
    'a picked field fills in its reference',
  )
  check((await page.getByLabel('Name', { exact: true }).inputValue()) === 'GITHUB_PASSWORD', 'and a name')
  await vars.getByRole('button', { name: 'Save', exact: true }).click()
  await row('GITHUB_PASSWORD').waitFor()
  check(stored().find((v) => v.name === 'GITHUB_PASSWORD')?.account === 'A2', 'a picked secret keeps its account')

  // Another default: a secret picked before is still read from its own.
  await page.getByRole('button', { name: 'Default 1Password account' }).click()
  await page.getByRole('menuitem', { name: /me@example\.com/ }).click()
  await page.locator('#setting-env-1password-account').getByText('me@example.com').waitFor()
  check(
    await row('POSTHOG_PERSONAL_API_KEY').getByText('me@team.example ·').isVisible(),
    'the default changing does not move a picked secret',
  )
  check(
    !('account' in stored().find((v) => v.name === 'BROKEN_REF')),
    'one typed by hand has no account of its own: it follows the default',
  )
  const everything = JSON.stringify(await request('env/list')) + (await page.locator('body').innerText())
  check(
    !everything.includes('PICKED-SECRET') && !everything.includes('ENV-SECRET'),
    'no value picked from 1Password reaches a client',
  )
  await shot('environment-picked')

  // A long list: it scrolls in its card, adding stays in reach, and a search
  // finds by name or shown value, in both tabs, never by a secret's value.
  for (let n = 1; n <= 12; n++) await request('env/set', { name: `MANY_${n}_KEY`, value: `hidden-${n}`, secret: true })
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'General' }).click()
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Environment' }).click()
  await row('MANY_12_KEY').waitFor()
  const scroller = vars.locator('.scroll-thin')
  const size = await scroller.evaluate((el) => ({ shown: el.clientHeight, all: el.scrollHeight }))
  check(size.shown <= 480 && size.all > size.shown, `a long list scrolls in its card (${size.shown} of ${size.all})`)
  const find = page.getByPlaceholder('Search secrets and variables')
  await shot('environment-long')
  await find.fill('many_1')
  check((await vars.locator('[data-slot="settings-row"]').count()) === 4, 'a search finds by name')
  await shot('environment-search')
  await find.fill('example.com')
  check((await tab('Variables').innerText()).includes('1'), 'each tab counts what it has of a search')
  await vars.getByText('Nothing matches').waitFor()
  await tab('Variables').click()
  check(await row('PLAIN_URL').isVisible(), 'a variable is found by its value')
  await tab('Secrets').click()
  await find.fill('hidden-3')
  await vars.getByText('Nothing matches').waitFor()
  check(true, "a secret's value is not searched")
  await add('ADDED_LAST', 'x')
  check((await find.inputValue()) === '', 'adding clears the search')
  const inView = await row('ADDED_LAST').evaluate((el) => {
    const card = el.parentElement.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return box.top >= card.top - 1 && box.bottom <= card.bottom + 1
  })
  check(inView, 'and the list scrolls to the one added')

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`)
} finally {
  await close()
}
