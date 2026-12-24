// Two computers at once: a second Aries (a "Mac mini", with a home, a
// service and a bridge of its own) paired with this one; both computers'
// conversations in the sidebar, by project and in one list; one of the
// other's pressed opens there, this Mac's staying listed; and back; the
// other one gone, it says so and its conversations stay.
//   pnpm run build && node e2e/computers.mjs [en|zh]
import { launch } from './harness.mjs'

const lang = process.argv[2] === 'zh' ? 'zh' : 'en'

function check(ok, what) {
  if (!ok) throw new Error(`computers: ${what}`)
  console.log(`  ok  ${what}`)
}

/** A conversation started in the app's project. */
const converse = (t, prompt) =>
  t.request('workspace.create.request', {
    idempotencyKey: crypto.randomUUID(),
    source: { kind: 'directory', path: t.project },
    agent: {
      config: { provider: 'claude', cwd: t.project },
      labels: {},
      initialPrompt: prompt,
      clientMessageId: crypto.randomUUID(),
    },
  })

const mini = await launch({ env: { ARIES_LANG: lang } })
let miniOpen = true
const t = await launch({ env: { ARIES_LANG: lang } })
try {
  const { page } = t
  const sidebar = page.getByTestId('sidebar')
  await converse(t, 'Plan the garden')
  await converse(mini, 'Water the roses')
  await sidebar.getByText('Plan the garden').waitFor()
  check((await page.getByTestId('computer-section').count()) === 0, 'with one computer, the sidebar is as it was')

  // Paired, as Add host… does; then back on this Mac.
  let link = null
  for (let i = 0; !link && i < 50; i++) {
    link = (await mini.page.evaluate(() => window.aries.hosts.pairing(null))).link
    if (!link) await page.waitForTimeout(200)
  }
  await page.evaluate((l) => window.aries.hosts.add('Mac mini', l, ''), link)
  const paired = await page.evaluate(() => window.aries.hosts.state())
  const id = paired.hosts[0].id
  await page.evaluate((h) => window.aries.hosts.rename(h, 'Mac mini'), id)
  const here = page.locator('[data-computer="mac"]')
  const there = page.locator(`[data-computer="${id}"]`)
  await there.getByText('Water the roses').waitFor({ timeout: 30_000 })
  await here.getByText('Plan the garden').waitFor()
  check(true, 'paired: both computers’ conversations are listed')

  await here.getByText('Plan the garden').click()
  await page.getByTestId('host-line').getByText('Mac mini').waitFor({ state: 'detached' })
  await there.getByTestId('other-row').getByText('Water the roses').waitFor()
  await page.locator('main').getByText('Plan the garden').first().waitFor()
  check(true, 'this Mac’s pressed: it opens, the other’s stay listed')
  await page.waitForTimeout(800)
  await t.shot(`computers-${lang}-1-this-mac`)

  // One started over there appears here by itself.
  await converse(mini, 'Prune the hedge')
  await there.getByText('Prune the hedge').waitFor()
  check(true, 'a conversation started on the other is listed as it starts')

  await there.getByText('Water the roses').click()
  await page.getByTestId('host-line').getByText('Mac mini').waitFor()
  await page.locator('main').getByText('Water the roses').first().waitFor()
  await here.getByTestId('other-row').getByText('Plan the garden').waitFor()
  check(true, 'the other’s pressed: it opens there, this Mac’s stay listed')
  const order = await page
    .getByTestId('computer-section')
    .evaluateAll((all) => all.map((el) => el.getAttribute('data-computer')))
  check(order[0] === 'mac' && order[1] === id, 'the computers keep their places')
  await page.waitForTimeout(800)
  await t.shot(`computers-${lang}-2-other`)

  // In one list, both.
  await page.evaluate(() => {
    const l = JSON.parse(localStorage.getItem('aries.layout') ?? '{}')
    localStorage.setItem(
      'aries.layout',
      JSON.stringify({ ...l, organize: { mode: 'list', sort: 'updated', agent: 'all' } }),
    )
  })
  await page.reload()
  const list = page.getByTestId('conversation-list')
  await list.getByText('Plan the garden').waitFor({ timeout: 30_000 })
  await list.getByText('Water the roses').waitFor()
  check((await list.getByText('Mac mini').count()) === 2, 'in one list: both, the other’s named')
  await page.waitForTimeout(800)
  await t.shot(`computers-${lang}-3-list`)
  await list.getByText('Plan the garden').click()
  await page.getByTestId('host-line').getByText('Mac mini').waitFor({ state: 'detached' })
  await page.locator('main').getByText('Plan the garden').first().waitFor()
  check(true, 'in one list: pressed, it opens on its computer')

  await page.evaluate(() => {
    const l = JSON.parse(localStorage.getItem('aries.layout') ?? '{}')
    localStorage.setItem(
      'aries.layout',
      JSON.stringify({ ...l, organize: { mode: 'project', sort: 'updated', agent: 'all' } }),
    )
  })
  await page.reload()
  await there.getByText('Water the roses').waitFor({ timeout: 30_000 })
  await mini.close()
  miniOpen = false
  await there.getByTestId('computer-offline').waitFor({ timeout: 40_000 })
  check((await there.getByText('Water the roses').count()) === 1, 'the other gone: it says so, its list stays')
  await t.shot(`computers-${lang}-4-offline`)

  const errors = t.errors.filter((e) => !/Failed to load resource|WebSocket/.test(e))
  if (errors.length) throw new Error(`Errors in the page:\n${errors.join('\n')}`)
  console.log(`computers (${lang}): ok`)
} finally {
  if (miniOpen) await mini.close()
  await t.close()
}
