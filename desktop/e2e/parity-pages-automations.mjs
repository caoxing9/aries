// The automations page, screen by screen, in English and in Chinese: the ones to begin from, the editor new and from a
// template (each way it repeats, a command and its try), the trigger list,
// one made (its settings, its runs, paused), one started by an
// integration's trigger with what it asks, one a plugin brings, and the one
// that comes with Aries on the GitHub integration's new issues.
//   pnpm run build && node e2e/parity-pages-automations.mjs
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const repo = join(fileURLToPath(import.meta.url), '..', '..', '..')

for (const lang of ['en', 'zh']) {
  const zh = lang === 'zh'
  const w = (en, cn) => (zh ? cn : en)
  const t = await launch({ env: { ARIES_LANG: lang } })
  const { page } = t
  const main = page.locator('main')
  const step = (name) => console.log(`automations ${lang}: ${name}`)
  let n = 0
  const shot = async (name) => {
    await page.waitForTimeout(250)
    await t.shot(`parity-automations-${lang}-${String(n++).padStart(2, '0')}-${name}`)
  }
  try {
    await t.request('project.add.request', { cwd: t.project })
    await page.locator('aside').getByText('proj-a').first().waitFor()

    step('gallery')
    await page
      .locator('aside')
      .getByRole('button', { name: /^(Automations|自动化)$/ })
      .click()
    await main
      .getByText(
        w(
          'Begin from one of these, or from nothing. All of it can be changed',
          '从下面选一个开始，或者从头写。之后都可以改',
        ),
      )
      .waitFor()
    await main.getByText(w('No automations yet', '还没有自动化')).waitFor()
    await shot('gallery')
    for (const [en, cn] of [
      ['Code review', '代码审查'],
      ['Upkeep', '维护'],
      ['From plugins', '来自插件'],
    ]) {
      await main.getByRole('radio', { name: w(en, cn) }).click()
      await shot(`gallery-${en.replace(/ /g, '-')}`)
    }
    await main.getByRole('radio', { name: w('All', '全部') }).click()

    step('from scratch')
    await main.getByRole('button', { name: w('Start from scratch', '从头开始') }).click()
    await main.getByRole('button', { name: w('On time', '按时间') }).waitFor()
    await shot('new-scratch')
    await main.getByRole('button', { name: w('Cancel', '取消'), exact: true }).click()

    step('from a template')
    await main.getByRole('button', { name: w('Find bugs in recent commits', '找出最近提交里的 bug') }).click()
    await main.getByText(w('Runs: Weekdays at 9:00', '运行时间：工作日 9:00')).waitFor()
    await shot('new-template')
    for (const [en, cn] of [
      ['Every so often', '每隔一段时间'],
      ['Every day', '每天'],
      ['Custom', '自定义'],
      ['Every week', '每周'],
    ]) {
      await main.getByRole('radio', { name: w(en, cn) }).click()
      await shot(`repeat-${en.replace(/ /g, '-')}`)
    }
    await main.getByRole('button', { name: w('Fri', '五'), exact: true }).click()
    await main.getByText(w('Runs: Mon, Tue, Wed, Thu at 9:00', '运行时间：每周一、二、三、四 9:00')).waitFor()

    step('a command and its try')
    await main.getByRole('radio', { name: w('Run a command', '运行命令') }).click()
    await main.getByLabel(w('Run a command', '运行命令')).fill('echo hello from the try')
    await main.getByRole('button', { name: w('Try it', '试运行') }).click()
    await main.getByText('hello from the try', { exact: true }).waitFor({ timeout: 30_000 })
    await shot('command-tried')
    await main.getByRole('radio', { name: w('Start a conversation', '开对话') }).click()

    step('the trigger list')
    await main
      .getByRole('button', { name: w('Change', '修改') })
      .first()
      .click()
    await shot('trigger-choose')
    await main.getByRole('button', { name: w('On time', '按时间') }).click()

    step('the instructions as they read')
    const editor = main.locator('.cm-content')
    await editor.click()
    await page.keyboard.press('Meta+ArrowDown')
    await page.keyboard.type('\n\n## Steps\n\n- Read `git log`\nReport **only** real bugs')
    await shot('instructions')

    step('create')
    await main.getByRole('button', { name: w('Create', '创建'), exact: true }).click()
    await main.getByRole('switch', { name: w('Active', '进行中') }).waitFor()
    const list = await t.request('schedule/list')
    if (list.schedules?.length !== 1) throw new Error(`expected one schedule, got ${JSON.stringify(list)}`)
    if (list.schedules[0].cadence?.expression !== '0 9 * * 1,2,3,4')
      throw new Error(`cadence: ${JSON.stringify(list.schedules[0].cadence)}`)
    if (!list.schedules[0].prompt.includes('## Steps\n\n- Read `git log`'))
      throw new Error(`prompt: ${JSON.stringify(list.schedules[0].prompt)}`)
    await shot('edit')

    step('run now and its history')
    await main.getByRole('button', { name: w('Run now', '立即运行') }).click()
    await main.getByRole('tab', { name: w('Run history', '运行记录') }).click()
    await main
      .getByRole('button', { name: w('Open conversation', '打开对话') })
      .first()
      .waitFor({ timeout: 60_000 })
    await page.waitForTimeout(1500)
    await shot('history')
    await main.getByRole('tab', { name: w('Settings', '设置') }).click()

    step('paused')
    await main.getByRole('switch', { name: w('Active', '进行中') }).click()
    await main.getByText(w('Paused', '已暂停'), { exact: true }).waitFor()
    await shot('paused')

    step('an integration with a trigger, and a plugin bringing an automation')
    await t
      .request('plugin/add', { source: join(repo, 'plugins', 'github') })
      .catch((e) => console.log(`github: ${e.message}`))
    await t
      .request('plugin/add', { source: join(repo, 'plugins', 'github-pr-watch') })
      .catch((e) => console.log(`pr-watch: ${e.message}`))
    await main
      .getByRole('button', { name: w('New automation', '新建自动化') })
      .first()
      .click()
    await page
      .locator('aside')
      .getByRole('button', { name: /^(Automations|自动化)$/ })
      .click()
    await main.getByRole('radio', { name: w('From plugins', '来自插件') }).click()
    await shot('gallery-plugins-installed')
    const fromPlugin = main
      .locator('button[aria-label]')
      .filter({ has: page.locator('svg.lucide-zap') })
      .first()
    if (await fromPlugin.count()) {
      await fromPlugin.click()
      await page.waitForTimeout(500)
      await shot('new-from-plugin')
    }
    await main
      .getByRole('button', { name: w('Cancel', '取消'), exact: true })
      .click()
      .catch(() => {})
    await main.getByRole('radio', { name: w('All', '全部') }).click()

    step('one that comes with Aries, started by the integration: new issues')
    await main.getByRole('button', { name: w('Answer and fix new issues', '处理新 issue') }).click()
    await main.getByText(w('Every 5 minutes', '每 5 分钟'), { exact: true }).waitFor()
    const perDay = await main.getByLabel(w('Runs a day', '每天运行次数')).inputValue()
    if (perDay !== '20') throw new Error(`new issues: ${perDay} runs a day, not 20`)
    await shot('new-issues')
    await main.getByRole('button', { name: w('Cancel', '取消'), exact: true }).click()
    await main.getByRole('radio', { name: w('All', '全部') }).click()
    await main.getByRole('button', { name: w('Start from scratch', '从头开始') }).click()
    await shot('trigger-list-with-integration')
    const event = main
      .locator('button')
      .filter({ has: page.locator('svg.lucide-zap') })
      .first()
    if (await event.count()) {
      await event.click()
      await page.waitForTimeout(400)
      await shot('event-trigger')
      const choose = main.getByRole('button', { name: w('Choose…', '选择…') })
      if (await choose.count()) {
        await choose.first().click()
        await page.getByRole('dialog').waitFor()
        await page.waitForTimeout(1500)
        await shot('choices')
        await page.keyboard.press('Escape')
      }
    }
    if (t.errors.length) console.log(`page errors: ${t.errors.join(' | ')}`)
  } catch (error) {
    await shot('failure')
    console.error(error)
    process.exitCode = 1
  } finally {
    await t.close()
  }
}
