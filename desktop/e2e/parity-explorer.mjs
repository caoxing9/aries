// The explorer's Changes and Files pages, the diff and file tabs, line
// comments, ⌘P, the terminal panel and git's sheets; in English, then in
// Chinese.
//   pnpm run build && node e2e/parity-explorer.mjs
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { launch } from './harness.mjs'

const APP = `// The app's entry.
import { serve } from './server'

const port = 3000
const host = 'localhost'

export function start() {
  const server = serve({ port, host })
  console.log('listening on', port)
  return server
}

export function stop(server) {
  server.close()
}

/** How long a request may take. */
export const TIMEOUT = 30_000
`
const CHANGED = APP.replace(
  "const port = 3000\nconst host = 'localhost'",
  "const port = Number(process.env.PORT ?? 3000)\nconst host = '127.0.0.1'",
)
  .replace("  console.log('listening on', port)\n", '  console.info(`listening on http://${host}:${port}`)\n')
  .replace('export const TIMEOUT = 30_000', 'export const TIMEOUT = 10_000\nexport const RETRIES = 3')

async function run(lang) {
  const zh = lang === 'zh'
  const L = (en, cn) => (zh ? cn : en)
  // What opens an editor (`open` on macOS, the editor's command elsewhere): a stand-in that notes what it was given.
  const bin = mkdtempSync(join(tmpdir(), 'aries-e2e-bin-'))
  for (const name of ['open', 'code']) {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > '${bin}/opened'\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const t = await launch({ env: { ARIES_LANG: lang, PATH: `${bin}${delimiter}${process.env.PATH}` } })
  const { page } = t
  const step = (name) => console.log(`parity-explorer (${lang}): ${name}`)
  const shot = async (name) => {
    await page.waitForTimeout(250)
    await t.shot(`parity-explorer-${lang}-${name}`)
  }
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', ...args], {
      cwd: t.project,
      stdio: 'pipe',
    }).toString()
  const write = (path, text) => {
    mkdirSync(join(t.project, path, '..'), { recursive: true })
    writeFileSync(join(t.project, path), text)
  }
  try {
    write('src/app.ts', APP)
    write('docs/guide.md', 'guide\n')
    git('add', '.')
    git('commit', '-qm', 'Add the app')
    await t.request('project.add.request', { cwd: t.project })
    await t.request('workspace.create.request', {
      idempotencyKey: `k-${lang}`,
      source: { kind: 'directory', path: t.project },
      agent: { config: { provider: 'claude', cwd: t.project }, initialPrompt: 'Read the readme.' },
    })
    write('src/app.ts', CHANGED)
    write('notes.md', '# Notes\n\n- The port comes from `PORT` now.\n- Requests time out sooner.\n')

    step('the workspace')
    // The conversation's row in the sidebar, or else its workspace's.
    const convo = page.locator('aside').getByText('Read the readme.').first()
    await page.waitForTimeout(1500)
    if (await convo.isVisible()) await convo.click()
    else await page.locator('aside').getByText('proj-a').last().click()
    await page.getByText('What is here').first().waitFor({ timeout: 60_000 })
    await shot('01-workspace')

    step('the Changes page')
    await page.keyboard.press('Meta+Shift+d')
    const changes = page.locator('[data-panel-page="changes"]')
    await changes.locator('section[data-file="src/app.ts"] [data-anchor="new:4"]').waitFor({ timeout: 30_000 })
    await changes.getByText(L('2 files', '2 个文件')).waitFor()
    await page.waitForTimeout(600)
    await shot('03-changes')

    step('all changes in a tab, split')
    await changes.getByRole('button', { name: L('Open in a tab', '在标签页中打开') }).click()
    const pane = page.locator('[data-pane="diff"]')
    await pane.locator('section[data-file="src/app.ts"] .grid-cols-2').first().waitFor()
    await page.getByRole('tab', { name: L('All changes', '全部更改') }).waitFor()
    await shot('04-diff-tab')

    step('a line comment')
    const row = pane.locator('section[data-file="src/app.ts"] [data-anchor="new:19"]')
    await row.hover()
    await row.getByRole('button', { name: L('Comment on these lines', '评论这些行') }).click()
    await pane.getByPlaceholder(L('Leave a comment for the agent', '给 Agent 留言')).waitFor()
    await shot('06b-comment-draft')
    await pane.getByPlaceholder(L('Leave a comment for the agent', '给 Agent 留言')).fill('Why three?')
    await pane.getByPlaceholder(L('Leave a comment for the agent', '给 Agent 留言')).press('Enter')
    await pane.getByText('Why three?').waitFor()
    await page.getByPlaceholder(L('Send 1 line comment, with a note…', /1/)).waitFor()

    step('unified')
    await pane.getByRole('radio', { name: L('Unified', '单栏') }).click()
    await shot('06c-unified')

    step('the review goes to the agent')
    await page.getByLabel(L('Review note', '评审备注')).fill('Otherwise fine.')
    await page.getByLabel(L('Review note', '评审备注')).press('Enter')
    await page
      .getByText(zh ? /评审已发送|已发送/ : /Review sent to/)
      .first()
      .waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: L('Close diff', '关闭差异') }).click()
    await pane.waitFor({ state: 'detached' })

    step('the Files page and a file tab')
    await page.keyboard.press('Meta+Shift+f')
    const tree = page.locator('[data-panel-page="files"]')
    await tree.locator('[data-path="src"]').click()
    await tree.locator('[data-path="src/app.ts"]').waitFor()
    await shot('08-files-src')
    await tree.locator('[data-path="src/app.ts"]').click()
    await page.locator('[data-pane="file"] .cm-content').waitFor({ timeout: 15_000 })
    await shot('09-file-tab')

    step('the tree menu')
    await tree.locator('[data-path="README.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: L('Rename…', '重命名…') }).waitFor()
    await shot('10-tree-menu')
    await page.keyboard.press('Escape')

    step("a file and a folder shown in the system's file manager")
    const REVEAL = {
      darwin: L('Show in Finder', '在访达中显示'),
      win32: L('Show in File Explorer', '在文件资源管理器中显示'),
    }
    const reveal = page.getByRole('menuitem', {
      name: REVEAL[process.platform] ?? L('Show in file manager', '在文件管理器中显示'),
      exact: true,
    })
    // What would open there, kept instead.
    await t.app.evaluate(({ shell }) => {
      globalThis.revealed = []
      shell.showItemInFolder = (path) => void globalThis.revealed.push(path)
    })
    for (const path of ['src/app.ts', 'src']) {
      await tree.locator(`[data-path="${path}"]`).click({ button: 'right' })
      await reveal.click()
      await reveal.waitFor({ state: 'detached' })
    }
    const revealed = await t.app.evaluate(() => globalThis.revealed)
    const meant = ['src/app.ts', 'src'].map((path) => realpathSync(join(t.project, path)))
    if (JSON.stringify(revealed) !== JSON.stringify(meant)) throw new Error(`revealed ${JSON.stringify(revealed)}`)

    step('not offered for the files of another computer')
    const onHost = async (current) => {
      await t.app.evaluate(({ ipcMain, BrowserWindow }, current) => {
        globalThis.hostsState ??= ipcMain._invokeHandlers.get('hosts:state')
        ipcMain.removeHandler('hosts:state')
        ipcMain.handle('hosts:state', async (event) => ({ ...(await globalThis.hostsState(event)), current }))
        BrowserWindow.getAllWindows()[0].webContents.send('hosts:event', { type: 'hosts' })
      }, current)
      await page.waitForTimeout(300)
      await tree.locator('[data-path="README.md"]').click({ button: 'right' })
      await page.getByRole('menuitem', { name: L('Download…', '下载…') }).waitFor()
      const offered = await reveal.count()
      await page.keyboard.press('Escape')
      if (offered !== (current ? 0 : 1)) throw new Error(`offered ${offered} times with the host ${current}`)
    }
    await onHost('another-computer')
    await onHost(null)

    step("the conversation's folder opened from its Summary")
    const here = realpathSync(t.project)
    await t.app.evaluate(({ shell }) => {
      globalThis.openedPaths = []
      shell.openPath = async (path) => (globalThis.openedPaths.push(path), '')
    })
    const OPEN = { darwin: L('Open in Finder', '在访达中打开') }
    const open = OPEN[process.platform] ?? L('Open in file manager', '在文件管理器中打开')
    await page.getByTestId('session-inspector-trigger').click()
    const summary = page.getByTestId('session-inspector')
    await summary.getByRole('button', { name: open, exact: true }).click()
    await summary.getByRole('button', { name: L('Choose editor', '选择编辑器') }).click()
    await page.getByRole('menuitem', { name: open, exact: true }).waitFor()
    await shot('10b-summary-open')
    await page.getByRole('menuitem', { name: L('Open in VS Code', '在 VS Code 中打开') }).click()
    for (let i = 0; i < 50 && !existsSync(join(bin, 'opened')); i++) await page.waitForTimeout(100)
    const paths = await t.app.evaluate(() => globalThis.openedPaths)
    if (JSON.stringify(paths) !== JSON.stringify([here])) throw new Error(`opened ${JSON.stringify(paths)}`)
    const given = readFileSync(join(bin, 'opened'), 'utf8').trim().split('\n')
    if (given.at(-1) !== here) throw new Error(`the editor was given ${JSON.stringify(given)}`)
    await page.getByTestId('session-inspector-trigger').click()
    await summary.waitFor({ state: 'detached' })

    step('the terminal')
    await page.keyboard.press('Control+`')
    await page.locator('[data-panel="terminal"] .xterm-rows').waitFor({ timeout: 15_000 })
    await page.waitForTimeout(1500)
    await shot('11b-terminal')
    await page.keyboard.press('Control+`')

    step('⌘W closes the file tab')
    await page.locator('[data-pane="file"] .cm-content').click()
    await page.keyboard.press('Meta+w')
    await page.locator('[data-pane="file"]').waitFor({ state: 'detached' })

    step('⌘P')
    await page.keyboard.press('Meta+p')
    await page.getByPlaceholder(L('Find a changed file…', '搜索改动的文件…')).waitFor()
    await page.getByRole('option', { name: /app\.ts/ }).waitFor()
    await shot('12-changed-files')
    await page.keyboard.type('notes')
    await page.keyboard.press('Enter')
    await page.locator('[data-pane="diff"] section[data-file="notes.md"]').waitFor()
    await shot('12b-file-diff')

    step('git sheets')
    // Through the palette, its words whichever language it shows them in.
    const command = async (en, cn) => {
      await page.keyboard.press('Meta+k')
      await page.keyboard.type('git')
      await page
        .getByRole('option', { name: new RegExp(`^(${en}|${cn})`) })
        .first()
        .click()
    }
    await command('Commit all changes', '提交全部更改')
    await page
      .getByPlaceholder(L('Commit message (leave empty to generate one)', '提交信息（留空则自动生成）'))
      .waitFor()
    await shot('14-commit-modal')
    await page.keyboard.press('Escape')
    await command('Switch branch', '切换分支')
    await page.getByRole('button', { name: /main/ }).first().waitFor()
    await shot('15-switch-branch')
    await page.keyboard.press('Escape')

    if (t.errors.length) throw new Error(`page errors: ${t.errors.join('\n')}`)
  } finally {
    await t.close()
    rmSync(bin, { recursive: true, force: true })
  }
}

await run('en')
await run('zh')
console.log('parity-explorer: ok')
