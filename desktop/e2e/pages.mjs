// The app's pages, each driven in the real app against a service of its
// own: Search, the palette and shortcuts, projects (new folder, settings,
// rename), automations, plugins, settings, usage, archive and import.
//   pnpm run build && node e2e/pages.mjs
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const t = await launch()
const { page } = t
const aside = page.locator('aside')
const main = page.locator('main')
const step = (name) => console.log(`pages: ${name}`)
// The sidebar: Search is the palette (the Search page is the palette's "Search"),
// Plugins is under the foot's "…".
const nav = async (name) => {
  if (name === 'Search') {
    await t.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send('menu', 'page.search'),
    )
    return
  }
  if (name === 'Plugins') {
    await aside.getByTestId('sidebar-footer').getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Plugins' }).click()
    return
  }
  await aside.getByRole('button', { name, exact: true }).click()
}

try {
  await t.request('project.add.request', { cwd: t.project })
  await aside.getByText('proj-a').first().waitFor()

  step('a conversation to find later')
  const box = page.getByPlaceholder('What should the agent do?')
  await box.fill('List the files here, please')
  await box.press('Enter')
  await page.getByText('What is here').waitFor({ timeout: 60_000 })
  await page.waitForTimeout(500)
  await t.shot('pages-01-home')

  step('search')
  await nav('Search')
  await main.getByPlaceholder(/Search workspaces and conversations/).waitFor()
  await t.shot('pages-02-search-recent')
  await page.keyboard.type('list files')
  await main.getByRole('listbox').getByText('List the files here', { exact: false }).first().waitFor()
  await t.shot('pages-03-search-found')
  await page.keyboard.type(' zzzz')
  await main.getByText(/No results for/).waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.type('proj')
  await page.keyboard.press('Enter')
  await main.getByPlaceholder(/Search workspaces/).waitFor({ state: 'detached' })

  step('palette')
  await page.keyboard.press('Meta+k')
  const palette = page.getByRole('dialog')
  await palette.getByPlaceholder(/Search workspaces, agents and actions/).waitFor()
  await t.shot('pages-04-palette')
  await page.keyboard.type('autom')
  await t.shot('pages-05-palette-query')
  await page.keyboard.press('Enter')
  await palette.waitFor({ state: 'detached' })

  step('automations')
  await main.getByText('New automation').first().waitFor()
  await t.shot('pages-06-automations-gallery')
  await main.getByRole('button', { name: /Find bugs in recent commits/ }).click()
  await main
    .getByText('Tell the agent what to do each time this runs…')
    .or(main.getByLabel('Instructions'))
    .first()
    .waitFor()
  await t.shot('pages-07-automation-new')
  await main.getByRole('radio', { name: 'Every week' }).click()
  await main.getByText('Runs: Weekdays at 9:00').waitFor()
  await main.getByRole('button', { name: 'Fri', exact: true }).click()
  await main.getByText('Runs: Mon, Tue, Wed, Thu at 9:00').waitFor()
  await main.getByRole('button', { name: 'Create', exact: true }).click()
  await main.getByRole('switch', { name: 'Active' }).waitFor()
  const list = await t.request('schedule/list')
  if (list.schedules?.length !== 1) throw new Error(`expected one schedule, got ${JSON.stringify(list)}`)
  if (list.schedules[0].cadence?.expression !== '0 9 * * 1,2,3,4')
    throw new Error(`cadence: ${JSON.stringify(list.schedules[0].cadence)}`)
  await t.shot('pages-08-automation-created')
  await main.getByRole('switch', { name: 'Active' }).click()
  await main.getByText('Paused', { exact: true }).waitFor()
  await main.getByRole('tab', { name: 'Run history' }).click()
  await main.getByText('This automation has not run yet').waitFor()
  await t.shot('pages-09-automation-runs')

  step('plugins')
  await nav('Plugins')
  await main.getByRole('heading', { name: 'Plugins' }).waitFor()
  await main.getByText(/Add a plugin/).waitFor({ timeout: 30_000 })
  await t.shot('pages-10-plugins')
  // Integrations, a page of its own.
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Integrations')
  await page.keyboard.press('Enter')
  await main.getByText(/Add an integration/).waitFor()
  await t.shot('pages-11-integrations')
  // An integration of its own, in a folder, added by its path.
  const acme = join(t.home, 'acme')
  mkdirSync(join(acme, '.aries-plugin'), { recursive: true })
  writeFileSync(
    join(acme, '.aries-plugin', 'integration.json'),
    JSON.stringify({
      id: 'acme',
      name: 'Acme Tracker',
      description: 'Issues from the Acme tracker, and replies to them.',
      version: '1.2.0',
      interface: { brandColor: '#3b74d9' },
      params: [
        { name: 'token', label: 'API token', secret: true },
        { name: 'team', label: 'Team', hint: 'Whose issues it watches' },
        { name: 'mentions', label: 'Only mentions', type: 'switch', value: false },
      ],
      triggers: [{ id: 'issue', label: 'New issue', probe: 'true', everyMs: 300000 }],
    }),
  )
  await main.getByPlaceholder(/Settings someone sent you/).fill(acme)
  await main.getByRole('button', { name: 'Add', exact: true }).click()
  await main.getByText('Acme Tracker', { exact: true }).waitFor()
  await main.getByText('Needs settings').waitFor()
  await t.shot('pages-11b-integration-added')
  await main.getByPlaceholder('Not filled in yet').first().fill('sk-test')
  await main.getByPlaceholder('Not filled in yet').last().fill('core')
  await main.getByRole('button', { name: 'Save', exact: true }).click()
  await main.getByText('Connected', { exact: true }).waitFor()
  const acmeNow = (await t.request('plugin/list')).plugins.find((p) => p.id === 'acme')
  if (acmeNow.params.find((p) => p.name === 'team').value !== 'core')
    throw new Error(`plugin params: ${JSON.stringify(acmeNow.params)}`)
  await main.getByRole('switch', { name: 'Acme Tracker on' }).click()
  await main.getByText('Turned off').waitFor()
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Acme Tracker on"]')?.getAttribute('aria-checked') === 'false',
  )
  await page.waitForTimeout(300)
  await t.shot('pages-11c-integration-off')

  step('settings')
  await page.keyboard.press('Meta+,')
  await main.getByText('Turn finished').waitFor()
  await t.shot('pages-12-settings-general')
  await main.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Chat' }).click()
  await main.getByText('While an agent is running').waitFor()
  await main.getByRole('tab', { name: 'Interrupt' }).click()
  const sendBehavior = await page.evaluate(
    () => JSON.parse(localStorage.getItem('aries.settings') ?? '{}').sendBehavior,
  )
  if (sendBehavior !== 'interrupt') throw new Error(`sendBehavior: ${sendBehavior}`)
  await main.getByRole('tab', { name: 'Queue' }).click()
  await main.getByText('Extra system prompt').waitFor()
  await main.getByPlaceholder(/Answer in Chinese/).fill('Run the tests before you finish.')
  await main.getByRole('button', { name: 'Save prompt' }).click()
  let config
  for (let i = 0; i < 50; i++) {
    config = await t.request('get_daemon_config_request')
    if (config.config?.appendSystemPrompt === 'Run the tests before you finish.') break
    await page.waitForTimeout(100)
  }
  if (config.config?.appendSystemPrompt !== 'Run the tests before you finish.')
    throw new Error(`config: ${JSON.stringify(config.config)}`)
  if (!config.config?.providers?.claude?.env?.ANTHROPIC_BASE_URL) throw new Error('the patch lost the providers')
  await main.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Appearance' }).click()
  // The window's own colours, not Playwright's stand-in for them.
  await page.emulateMedia({ colorScheme: null })
  const theme = main.getByRole('tablist', { name: 'Theme' })
  await theme.getByRole('tab', { name: 'Dark' }).click()
  await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches)
  await page.waitForTimeout(300)
  await t.shot('pages-13-settings-appearance-dark')
  await theme.getByRole('tab', { name: 'Light' }).click()
  await page.waitForFunction(() => !matchMedia('(prefers-color-scheme: dark)').matches)
  await theme.getByRole('tab', { name: 'System' }).click()
  await main.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Providers' }).click()
  await main.getByText('Coding agents', { exact: true }).waitFor()
  await main.locator('button[aria-expanded]', { hasText: 'Claude' }).first().click()
  await main.getByText('Account', { exact: true }).waitFor()
  await page.waitForTimeout(1500)
  await t.shot('pages-14-settings-providers')
  await main.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Worktrees' }).click()
  await main.getByText('Cleanup rules').waitFor()
  await t.shot('pages-15-settings-worktrees')

  step('usage')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('usage')
  await page.keyboard.press('Enter')
  await main.getByRole('heading', { name: 'Usage' }).waitFor()
  await main.getByText("This computer's sessions").waitFor()
  await main
    .getByText(/No session logs found|Est\. cost/)
    .first()
    .waitFor({ timeout: 30_000 })
  await main.getByText('Plan limits').waitFor()
  await t.shot('pages-16-usage')

  step('history')
  const agents = await t.request('fetch_agents_request', { page: { limit: 50 } })
  const agentId = agents.entries.map((e) => e.agent ?? e).find((a) => a.title)?.id
  await t.request('archive_agent_request', { agentId })
  await page.getByTestId('sidebar-footer').getByRole('button', { name: 'Archive' }).click()
  await main.getByTestId('history-row').first().waitFor()
  await t.shot('pages-17-archive')
  // Opened as it is, still archived, on the Archive page.
  await main.getByRole('option').first().click()
  const viewing = main.getByTestId('archive-viewing')
  await viewing.waitFor()
  const looked = await t.request('fetch_agent_request', { agentId })
  if (!looked.agent.archivedAt) throw new Error('opening it restored it')
  await t.shot('pages-17b-archive-open')
  // A message brings it back, and it opens where it lives.
  const reply = viewing.getByRole('textbox').last()
  await reply.fill('One more thing')
  await reply.press('Enter')
  await viewing.waitFor({ state: 'detached', timeout: 20_000 })
  const restored = await t.request('fetch_agent_request', { agentId })
  if (restored.agent.archivedAt) throw new Error('the conversation was not restored')

  step('import')
  // Two sessions Claude Code kept in another folder, not in Aries yet.
  const old = join(t.home, 'old-proj')
  const kept = join(t.home, '.claude', 'projects', '-old-proj')
  mkdirSync(old, { recursive: true })
  mkdirSync(kept, { recursive: true })
  for (const [id, said] of [
    ['11111111-1111-4111-8111-111111111111', 'Refactor the config parser'],
    ['22222222-2222-4222-8222-222222222222', 'Why does the build fail on CI?'],
  ]) {
    const line = (type, message, n) =>
      JSON.stringify({
        type,
        sessionId: id,
        cwd: old,
        uuid: `${id.slice(0, 8)}-${n}`,
        timestamp: new Date().toISOString(),
        message,
      })
    writeFileSync(
      join(kept, `${id}.jsonl`),
      `${line('user', { role: 'user', content: said }, 1)}\n${line('assistant', { role: 'assistant', model: 'claude-mock', content: [{ type: 'text', text: 'On it.' }] }, 2)}\n`,
    )
  }
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Import sessions')
  await page.keyboard.press('Enter')
  await main.getByText('Refactor the config parser').waitFor({ timeout: 30_000 })
  await t.shot('pages-18-import-sessions')
  // Many at once: a folder's tick takes every session in it; a press on a row, that one.
  const bar = main.getByTestId('import-bar')
  const folder = main.getByTestId('import-folder').filter({ hasText: 'old-proj' })
  await folder.getByRole('checkbox').first().click()
  await bar.getByText('2 sessions selected').waitFor()
  await t.shot('pages-18b-import-folder-ticked')
  await folder.getByText('Why does the build fail on CI?').click()
  await bar.getByText('1 session selected').waitFor()
  await bar.getByRole('button', { name: 'Clear' }).click()
  await bar.getByText('1 session selected').waitFor({ state: 'detached' })
  // Folded away, a folder is its row; a search shows what it finds all the same.
  await folder.getByRole('button', { expanded: true }).click()
  await folder.getByText('Refactor the config parser').waitFor({ state: 'detached' })
  await t.shot('pages-18c-import-folder-folded')
  await main.getByPlaceholder('Search sessions by what was said').fill('config parser')
  await folder.getByText('Refactor the config parser').waitFor({ timeout: 30_000 })
  await main.getByPlaceholder('Search sessions by what was said').fill('')
  await folder.getByRole('button', { expanded: false }).click()
  await folder.getByText('Why does the build fail on CI?').waitFor()
  await main.getByRole('radio', { name: 'Projects' }).click()
  await main.getByText(/1 folder ·/).waitFor({ timeout: 60_000 })
  // Nothing is ticked that was not ticked by hand.
  if (await main.getByRole('checkbox', { checked: true }).count()) throw new Error('a project is ticked to begin with')
  if (!(await main.getByRole('button', { name: 'Import', exact: true }).isDisabled()))
    throw new Error('Import is on with no project ticked')
  await t.shot('pages-19-import-projects')
  await main.getByRole('radio', { name: 'Sessions' }).click()
  const session = main
    .getByText('Refactor the config parser')
    .locator('xpath=ancestor::div[contains(@class,"group")][1]')
  await session.hover()
  await session.getByRole('button', { name: 'Import' }).click()
  await page.getByText('On it.').waitFor({ timeout: 30_000 })
  await t.shot('pages-19b-imported')
  // The other, ticked and imported from the bar; Back goes to where the page was opened from.
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Import sessions')
  await page.keyboard.press('Enter')
  const rest = main.getByTestId('import-folder').filter({ hasText: 'old-proj' })
  await rest.getByText('Why does the build fail on CI?').click()
  await bar.getByRole('button', { name: 'Import 1 session' }).click()
  await rest.waitFor({ state: 'detached', timeout: 60_000 })
  await main.getByRole('button', { name: 'Back' }).click()
  await page.getByText('On it.').first().waitFor()
  await aside.getByText('old-proj').first().waitFor()

  step('delete an archived conversation')
  const all = await t.request('fetch_agents_request', { page: { limit: 50 } })
  const old2 = all.entries.map((e) => e.agent ?? e).find((a) => a.title === 'Why does the build fail on CI?')
  await t.request('archive_agent_request', { agentId: old2.id })
  await page.getByTestId('sidebar-footer').getByRole('button', { name: 'Archive' }).click()
  const archived = main.getByTestId('history-row').filter({ hasText: 'Why does the build fail on CI?' })
  await archived.hover()
  await archived.getByRole('checkbox').click()
  await main.getByTestId('history-bar').getByText('1 conversation selected').waitFor()
  await t.shot('pages-19c-archived')
  await main.getByTestId('history-bar').getByRole('button', { name: 'Delete permanently' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete permanently' }).click()
  await archived.waitFor({ state: 'detached' })
  // Claude Code's own session of it stays: one to import again.
  const again = await t.request('fetch_recent_provider_sessions_request', { limit: 50 })
  if (!again.entries.some((e) => e.providerHandleId === '22222222-2222-4222-8222-222222222222'))
    throw new Error('the deleted conversation is not importable')

  step('projects')
  // From the new conversation page (⌘N): the project chip's New project folder….
  await page.keyboard.press('Meta+n')
  await page.getByTestId('new-workspace').waitFor()
  await page.getByTestId('project-picker').click()
  await page.getByRole('menuitem', { name: 'New project folder…' }).click()
  await page.getByRole('dialog').getByRole('radio', { name: 'New folder' }).waitFor()
  await page.getByRole('dialog').getByPlaceholder('Folder name').fill('notes-app')
  await t.shot('pages-20-add-project')
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  await aside.getByText('notes-app').first().waitFor()
  const row = aside
    .getByText('proj-a', { exact: true })
    .first()
    .locator('xpath=ancestor::div[contains(@class,"group")][1]')
  await row.hover()
  await row.getByRole('button', { name: 'Project actions' }).click()
  await t.shot('pages-21-project-menu')
  await page.getByRole('menuitem', { name: 'Project settings' }).click()
  const settings = page.getByRole('dialog')
  await settings.locator('textarea').waitFor()
  await settings.locator('textarea').fill('{ "scripts": ')
  await settings.getByRole('button', { name: 'Save' }).click()
  await settings.getByText(/Not valid JSON/).waitFor()
  await settings.locator('textarea').fill('{\n  "setup": ["npm install"]\n}')
  await t.shot('pages-22-project-settings')
  await settings.getByRole('button', { name: 'Save' }).click()
  await settings.waitFor({ state: 'detached' })
  const root = (await t.request('project.list.request')).projects.find((p) =>
    p.projectRootPath.endsWith('/proj-a'),
  ).projectRootPath
  const read = await t.request('read_project_config_request', { repoRoot: root })
  if (read.config?.setup?.[0] !== 'npm install') throw new Error(`project config: ${JSON.stringify(read)}`)
  await row.hover()
  await row.getByRole('button', { name: 'Project actions' }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await page.getByRole('dialog').locator('input').fill('Project A')
  await page.keyboard.press('Enter')
  await aside.getByText('Project A').first().waitFor()

  step('shortcuts')
  await page.keyboard.press('Meta+b')
  await aside.waitFor({ state: 'detached' })
  await page.keyboard.press('Meta+b')
  await aside.waitFor()
  await page.keyboard.press('Meta+n')
  await page.getByPlaceholder('What should the agent do?').waitFor()
  await page.keyboard.press('Meta+1')
  await page.getByPlaceholder('What should the agent do?').waitFor({ state: 'detached' })
  await t.shot('pages-23-meta-1')

  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('pages: ok')
} catch (error) {
  await t.shot('pages-failed').catch(() => {})
  throw error
} finally {
  await t.close()
}
