import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const service = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'target', 'debug', 'aries-service')

function check(ok, what) {
  if (!ok) throw new Error(`delegate-remote: ${what}`)
  console.log(`  ok  ${what}`)
}

async function until(what, find, tries = 300) {
  for (let i = 0; i < tries; i++) {
    const found = await find()
    if (found) return found
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`delegate-remote: never ${what}`)
}

const mini = await launch({ files: { 'CLAUDE.md': 'ONLY-THERE\n', 'notes.txt': 'ONLY-THERE\n' } })
const t = await launch()
let miniClosed = false
try {
  const { page } = t
  const cli = (...args) =>
    execFileSync(service, args, {
      cwd: t.project,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: t.home, ARIES_SERVICE_HOME: t.serviceHome },
    })
  writeFileSync(join(t.home, 'outside.txt'), 'not for them')
  const made = await t.request('workspace.create.request', {
    source: { kind: 'directory', path: t.project },
    agent: { config: { provider: 'claude', modeId: 'default' } },
  })
  const parentAgentId = made.agent.id
  const spawn = (body) =>
    t.request('agent.worker.spawn.request', {
      parentAgentId,
      agentHost: 'mac mini',
      notifyParent: false,
      ...body,
    })
  const refused = async (body) => {
    try {
      await spawn(body)
    } catch (error) {
      return error.message
    }
    throw new Error('delegate-remote: it was not refused')
  }
  check(/paired/.test(await refused({ prompt: 'x' })), 'with none paired, naming one is an error')

  const link = await until(
    'a link to pair with',
    async () => (await mini.page.evaluate(() => window.aries.hosts.pairing(null, 'agents'))).link,
  )
  await page.evaluate((l) => window.aries.hosts.add('Mac mini', l, ''), link)
  const host = (await page.evaluate(() => window.aries.hosts.state())).lenders[0].id
  await page.evaluate((h) => window.aries.hosts.rename(h, 'Mac mini'), host)
  const listed = await until('listed online', async () => {
    const { agentHosts } = await t.request('agent.orchestration.targets.request')
    return agentHosts?.find((h) => h.name === 'Mac mini' && h.status === 'online')
  })
  check(listed.id === host && listed.providers[0].provider === 'claude', 'the paired computer is a target, online')
  check(/On Mac mini/.test(cli('delegate', '--list')), 'and `aries delegate --list` says so')

  const work = await spawn({ prompt: 'Work on my folder', isolation: 'worktree', label: 'Afar', modeId: 'default' })
  const id = work.workerId
  const agent = async (of = id) => (await t.request('fetch_agent_request', { agentId: of })).agent
  const tree = (await agent()).cwd
  check(tree !== t.project, 'its worktree is here')
  const asked = (text) =>
    until(`asked for ${text}`, async () =>
      (await agent()).pendingPermissions.find((p) => JSON.stringify(p).includes(text)),
    )
  const first = await asked('touch allowed.txt')
  check(/Mac mini/.test(first.title), 'a command that may read secrets waits for the user here')
  check(readFileSync(join(tree, 'README.md'), 'utf8') === '# A, from afar\n', 'it edited the file in the worktree')
  check(readFileSync(join(t.project, 'README.md'), 'utf8') === '# A\n', 'and not the one in the project')
  check(!existsSync(join(tree, 'allowed.txt')), 'the command has not run yet')
  await page.locator('aside').getByText('proj-a').nth(1).click()
  await page.waitForTimeout(800)
  await t.shot('delegate-remote-0-parent')
  await page.getByText('Afar').first().click()
  const card = page.getByTestId('permission-card')
  await card.getByText('touch allowed.txt').first().waitFor({ timeout: 10_000 })
  await page.getByTestId('worker-agent-of').getByText('Mac mini').waitFor({ timeout: 10_000 })
  await t.shot('delegate-remote-1-ask')
  await card.getByRole('button', { name: 'Allow', exact: true }).click()
  await asked('touch refused.txt')
  check(existsSync(join(tree, 'allowed.txt')), 'allowed, it ran in the worktree')
  await card.getByText('touch refused.txt').waitFor()
  await card.getByRole('button', { name: 'Deny', exact: true }).click()
  await until('done', async () => (await agent()).status === 'idle')
  check(!existsSync(join(tree, 'refused.txt')), 'denied, it did not')
  const read = await t.request('agent.worker.read.request', { parentAgentId, workerId: id })
  const said = JSON.stringify(read)
  check(said.includes('All done there.'), 'its answer is read here')
  check(!said.includes('not for them'), 'nothing outside the folder was read')
  await t.shot('delegate-remote-2-done')
  check((await mini.request('fetch_agents_request')).entries.length === 0, 'the other computer does not list it')

  await until('applied', async () => {
    try {
      return await t.request('agent.worker.apply.request', { workerId: id, removeWorktree: true })
    } catch (error) {
      if (/still settling/.test(error.message)) return null
      throw error
    }
  })
  check(
    readFileSync(join(t.project, 'README.md'), 'utf8') === '# A, from afar\n',
    'applied, its work is in the project',
  )
  await t.request('agent.worker.cleanup.request', { workerId: id, force: true })
  await until('given back', async () => (await page.evaluate(() => window.aries.borrow.list())).length === 0)
  const places = join(mini.serviceHome, 'borrowed')
  const kept = readdirSync(places, { withFileTypes: true })
    .filter((place) => place.isDirectory())
    .flatMap((place) => readdirSync(join(places, place.name), { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
  check(kept.length === 0, 'cleaned up, nothing is lent, nor any file of it kept over there')

  writeFileSync(join(t.project, 'README.md'), '# A\n')
  for (const name of ['copied.txt', 'allowed.txt']) rmSync(join(t.project, name), { force: true })
  const only = await spawn({ prompt: 'Work on my folder', isolation: 'readonly', label: 'Looks' })
  await page.getByText('Looks').first().click()
  for (const text of ['touch allowed.txt', 'touch refused.txt']) {
    await card.getByText(text).first().waitFor({ timeout: 30_000 })
    await card.getByRole('button', { name: 'Allow', exact: true }).click()
  }
  await until('the read-only one over', async () => (await agent(only.workerId)).status !== 'running')
  check(readFileSync(join(t.project, 'README.md'), 'utf8') === '# A\n', 'a read-only one edited nothing')
  check(
    ['copied.txt', 'allowed.txt', 'refused.txt'].every((name) => !existsSync(join(t.project, name))),
    'nor did its commands, though allowed to run',
  )
  await t.request('agent.worker.cleanup.request', { workerId: only.workerId, force: true })

  await mini.close()
  miniClosed = true
  const before = (await t.request('agent.worker.list.request', { parentAgentId })).workers.length
  const why = await refused({ prompt: 'x', isolation: 'worktree' })
  check(/'Mac mini' cannot be reached/.test(why), `closed there, it is an error: ${why}`)
  const after = (await t.request('agent.worker.list.request', { parentAgentId })).workers.length
  check(before === after, 'and nothing was started here in its place')

  const errors = t.errors.filter((e) => !/Failed to load resource|WebSocket/.test(e))
  if (errors.length) throw new Error(`Errors in the page:\n${errors.join('\n')}`)
  console.log('delegate-remote: ok')
} catch (error) {
  await t.shot('delegate-remote-failed').catch(() => {})
  throw error
} finally {
  if (!miniClosed) await mini.close()
  await t.close()
}
