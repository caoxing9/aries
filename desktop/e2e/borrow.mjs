// Another computer's agent on a folder of this one: a second Aries (a "Mac
// mini", with a home, a service and a sign-in of its own) paired with this
// one only for its agents: never one to switch to, nothing of it seen here,
// and nothing of this one's conversation listed there; its agent chosen under a new conversation's box here; it reads and
// edits this computer's project, the conversation being in that project here,
// is refused what is outside, runs a command there without asking, and one
// with the network or secrets only once allowed in the conversation, or in Bypass; nothing of the project is left over there;
// taken back in Settings, it can do no more.
//   pnpm run build && node e2e/borrow.mjs [en|zh]
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const lang = process.argv[2] === 'zh' ? 'zh' : 'en'
const words =
  lang === 'zh'
    ? {
        of: 'Mac mini 的智能体',
        here: '这台电脑',
        allow: '允许',
        deny: '拒绝',
        back: '停止访问',
        mode: '模式',
        ask: /每次询问/,
        bypass: /跳过确认/,
      }
    : {
        of: 'Agent of Mac mini',
        here: 'This computer',
        allow: 'Allow',
        deny: 'Deny',
        back: 'Stop access',
        mode: 'Mode',
        ask: /Always Ask/,
        bypass: /Bypass/,
      }

function check(ok, what) {
  if (!ok) throw new Error(`borrow: ${what}`)
  console.log(`  ok  ${what}`)
}

// What is that computer's own, none of which the agent may be told.
const mini = await launch({
  env: { ARIES_LANG: lang },
  files: {
    '.claude/CLAUDE.md': 'ONLY-THERE\n',
    '.claude/skills/there/SKILL.md': '---\nname: there\ndescription: ONLY-THERE\n---\nONLY-THERE\n',
    'CLAUDE.md': 'ONLY-THERE\n',
    'notes.txt': 'ONLY-THERE\n',
  },
})
const t = await launch({ env: { ARIES_LANG: lang } })
try {
  const { page } = t
  writeFileSync(join(t.home, 'outside.txt'), 'not for them')
  await t.request('project.add.request', { cwd: t.project })

  let link = null
  for (let i = 0; !link && i < 50; i++) {
    link = (await mini.page.evaluate(() => window.aries.hosts.pairing(null, 'agents'))).link
    if (!link) await page.waitForTimeout(200)
  }
  await page.evaluate((l) => window.aries.hosts.add('Mac mini', l, ''), link)
  const paired = await page.evaluate(() => window.aries.hosts.state())
  check(paired.current === null && paired.hosts.length === 0, 'paired for its agents, it is not one to switch to')
  check(paired.lenders[0].trusted === false, 'nor trusted fully, by a link alone')
  const id = paired.lenders[0].id
  await page.evaluate((h) => window.aries.hosts.rename(h, 'Mac mini'), id)
  await page.evaluate((h) => window.aries.hosts.switchTo(h), id)
  check((await page.evaluate(() => window.aries.hosts.state())).current === null, 'nor switched to when told')

  // Its agent, for this folder.
  await page.keyboard.press('Meta+t')
  await page.getByTestId('new-workspace').waitFor()
  await page.getByTestId('project-picker').getByText('proj-a').waitFor()
  await page.getByTestId('agents-of').click()
  await page.waitForTimeout(300)
  await t.shot(`borrow-${lang}-1-choose`)
  await page.getByRole('menuitem', { name: 'Mac mini' }).click()
  await page.getByTestId('agents-of').getByText(words.of).waitFor()
  check(true, 'the other computer’s agent is chosen under the box')
  // Not auto mode: it asks a classifier the mock cannot answer.
  await page.locator('main').getByRole('button', { name: words.mode, exact: true }).first().click()
  await page.getByRole('menuitem', { name: words.ask }).click()
  const box = page.getByTestId('new-workspace').locator('.cm-content')
  await box.click()
  await page.keyboard.type(`Work on my folder, see @${join(mini.home, 'notes.txt')} for more`)
  await page.keyboard.press('Enter')

  // The conversation is this computer's: in its project, nothing switched to.
  const ask = page.getByTestId('permission-card')
  await ask.waitFor({ timeout: 60_000 })
  check(
    (await page.evaluate(() => window.aries.hosts.state())).current === null,
    'this computer is still the one in use',
  )
  await page.locator('aside').getByText('Work on my folder').first().waitFor()
  check((await page.getByTestId('computer-section').count()) === 0, 'the conversation is in the project here')
  await page.getByTestId('agent-of').getByText(words.of).waitFor()
  check(readFileSync(join(t.project, 'README.md'), 'utf8') === '# A, from afar\n', 'it read and edited the file here')
  check(
    readFileSync(join(t.project, 'copied.txt'), 'utf8') === '# A, from afar\n',
    'a command kept to the folder ran here without asking',
  )
  await ask.getByText('touch allowed.txt').waitFor()
  check(!existsSync(join(t.project, 'allowed.txt')), 'one that may read secrets waits for this computer’s user')
  check((await page.getByTestId('borrow-ask').count()) === 0, 'asked in the conversation, not over it')
  await page.keyboard.press('Shift+Meta+d')
  await page.getByText('README.md').first().waitFor()
  await page.waitForTimeout(800)
  await t.shot(`borrow-${lang}-2-ask`)
  await ask.getByRole('button', { name: words.allow, exact: true }).click()
  await ask.getByText('touch refused.txt').waitFor({ timeout: 30_000 })
  check(existsSync(join(t.project, 'allowed.txt')), 'allowed, it ran here, in the folder')
  await ask.getByRole('button', { name: words.deny, exact: true }).click()

  await page.locator('main').getByText('All done there.').first().waitFor({ timeout: 60_000 })
  await page.locator('main').getByText('Local tools: none.').first().waitFor()
  await page.locator('main').getByText('Told of that computer: nothing.').first().waitFor()
  check(true, 'the agent has nothing of the computer it runs on, nor a file there named in the message')
  // The whole reply in: what came of the last step is its last line.
  await page
    .locator('main')
    .getByText(/The user did not allow it/)
    .first()
    .waitFor({ timeout: 30_000 })
  check(!existsSync(join(t.project, 'refused.txt')), 'refused, it did not run')
  const said = await page.locator('main').innerText()
  check(!said.includes('not for them'), 'what is outside the folder was read neither by a tool nor by a command')
  check(said.includes("Only the project's own files"), 'and it was told so')
  await page.waitForTimeout(500)
  await t.shot(`borrow-${lang}-3-done`)

  // Set to skip asking, here: the same again runs with no question.
  await page.locator('main').getByRole('button', { name: words.mode, exact: true }).first().click()
  await page.getByRole('menuitem', { name: words.bypass }).click()
  await page.locator('main .cm-content').first().click()
  await page.keyboard.type('Work on my folder again')
  await page.keyboard.press('Enter')
  for (let i = 0; !existsSync(join(t.project, 'refused.txt')) && i < 300; i++) {
    if (await ask.count()) throw new Error('borrow: asked, though set to skip that')
    await page.waitForTimeout(100)
  }
  check(existsSync(join(t.project, 'refused.txt')), 'set to skip asking, its commands run unasked')

  // Trusted fully, a new conversation of its agent starts in Bypass; this computer's own does not.
  const modeOf = page.getByTestId('new-workspace').getByRole('button', { name: words.mode, exact: true })
  const whose = async (name) => {
    await page.getByTestId('agents-of').click()
    await page.getByRole('menuitem', { name }).click()
    await page.waitForTimeout(300)
    return (await modeOf.first().innerText()).trim()
  }
  await page.keyboard.press('Meta+t')
  await page.getByTestId('new-workspace').waitFor()
  check(!words.bypass.test(await whose('Mac mini')), 'not trusted fully, its agent does not start in Bypass')
  await page.evaluate((h) => window.aries.hosts.trust(h, true), id)
  await page.waitForTimeout(300)
  check(words.bypass.test(await whose('Mac mini')), 'trusted fully, it does')
  await t.shot(`borrow-${lang}-3b-trusted`)
  check(!words.bypass.test(await whose(words.here)), 'and this computer’s own agent does not')
  await page.evaluate((h) => window.aries.hosts.trust(h, false), id)

  // Over there: not listed, by the app nor by its service.
  check((await mini.page.getByText('Work on my folder').count()) === 0, 'the other computer does not list it')
  const theirs = await mini.request('fetch_agents_request')
  check(theirs.entries.length === 0, 'nor does its service, to its own')

  // What the connection from here may ask of that computer.
  const asked = await page.evaluate(
    async ({ host, home }) => {
      const { endpoint } = await window.aries.hosts.endpoint(host)
      const ws = new WebSocket(endpoint.url)
      const say = (m) => ws.send(JSON.stringify(m))
      const said = []
      ws.onmessage = (e) => said.push(JSON.parse(e.data))
      await new Promise((r) => (ws.onopen = r))
      say({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token: endpoint.token } })
      const out = {}
      for (const [type, body] of Object.entries({
        fetch_agents_request: {},
        get_daemon_config_request: {},
        file_explorer_request: { cwd: home, path: '.', mode: 'list' },
        create_terminal_request: { cwd: home },
        'project.add.request': { cwd: home },
      })) {
        say({ type: 'session', message: { type, requestId: type, ...body } })
        for (let i = 0; !out[type] && i < 100; i++) {
          await new Promise((r) => setTimeout(r, 50))
          out[type] = said.find((m) => m.message?.payload?.requestId === type)?.message
        }
      }
      ws.close()
      return out
    },
    { host: id, home: mini.home },
  )
  check(asked.fetch_agents_request.payload.entries.length === 1, 'it is told of its own conversation')
  for (const type of [
    'get_daemon_config_request',
    'file_explorer_request',
    'create_terminal_request',
    'project.add.request',
  ])
    check(asked[type]?.type === 'rpc_error', `it is refused ${type}`)

  const places = join(mini.serviceHome, 'borrowed')
  const [place] = readdirSync(places)
  check(readdirSync(join(places, place, 'proj-a')).length === 0, 'nothing of the project is kept over there')

  // Taken back.
  await page.keyboard.press('Meta+,')
  await page
    .getByText(lang === 'zh' ? '连接' : 'Connections', { exact: true })
    .first()
    .click()
  await page.getByText('Mac mini', { exact: true }).first().scrollIntoViewIfNeeded()
  const back = page.getByRole('button', { name: words.back })
  await back.scrollIntoViewIfNeeded()
  await t.shot(`borrow-${lang}-4-settings`)
  await back.click()
  await back.waitFor({ state: 'detached' })
  check((await page.evaluate(() => window.aries.borrow.list())).length === 0, 'taken back in Settings')

  // The two kinds of pairing, chosen on either side.
  const kind = page.getByRole('button', { name: lang === 'zh' ? '配对…' : 'Pair…' }).last()
  await kind.scrollIntoViewIfNeeded()
  await kind.click()
  await page.getByText(lang === 'zh' ? '远程操作' : 'Remote control').waitFor()
  await page.getByText(lang === 'zh' ? /配对后默认完全信任/ : /It is trusted fully/).waitFor()
  await page.waitForTimeout(400)
  await t.shot(`borrow-${lang}-5-add`)
  await page.keyboard.press('Escape')
  await mini.page.keyboard.press('Meta+,')
  await mini.page
    .getByText(lang === 'zh' ? '连接' : 'Connections', { exact: true })
    .first()
    .click()
  await mini.page
    .getByRole('button', { name: lang === 'zh' ? '配对…' : 'Pair…' })
    .first()
    .click()
  await mini.page
    .getByRole('tab', { name: lang === 'zh' ? '只用这台 Mac 的 Claude' : 'Only Claude on this Mac' })
    .click()
  await mini.page.getByRole('button', { name: lang === 'zh' ? '复制链接' : 'Copy link' }).waitFor()
  await mini.page.waitForTimeout(400)
  await mini.shot(`borrow-${lang}-6-invite`)
  await mini.page.keyboard.press('Escape')
  await mini.page
    .getByText(lang === 'zh' ? /只用这里的 Claude Code/ : /only Claude Code here/)
    .first()
    .scrollIntoViewIfNeeded()
  await mini.shot(`borrow-${lang}-7-device`)

  const errors = t.errors.filter((e) => !/Failed to load resource|WebSocket/.test(e))
  if (errors.length) throw new Error(`Errors in the page:\n${errors.join('\n')}`)
  console.log(`borrow (${lang}): ok`)
} catch (error) {
  await t.shot(`borrow-${lang}-failed`).catch(() => {})
  throw error
} finally {
  await mini.close()
  await t.close()
}
